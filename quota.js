/**
 * Quota UI synchronisation: maps raw API utilisation data to DOM progress bars
 * and drives countdown timers for the 5h and 7d reset windows.
 *
 * - CTS_Quota.syncQuotaUI(readings) -> void: shows and stores {5h, 7d} readings chosen by usage-core.js
 * - CTS_Quota.recall(org) -> void: shows that account's last numbers if their windows are still open
 * - CTS_Quota.startCountdownTick() -> void: starts the 1 s interval that updates reset countdowns and speed pill
 */

(function () {
  'use strict';

  let _lastSnapKey = '';
  // "Now" on Anthropic's clock (see network.js noteServerClock).
  const nowSec = () => Math.floor((Date.now() + (window.CTS.clockSkewMs || 0)) / 1000);

  // ─── Stale indicator ─────────────────────────────────────────────────────
  // When the numbers on screen are last-known (offline, flaky link, or a cached
  // snapshot not yet confirmed), mark them with a trailing "~" and dim them,
  // instead of showing them as if they were live. Pure CSS off one attribute.

  const STALE_CSS = `
    [data-ct-stale="1"] .ct-tq-pct::after,
    [data-ct-stale="1"] .ct-bar-pct::after,
    [data-ct-stale="1"] [id^="ct-p-"][id$="-pct"]::after { content: "\\00a0~"; opacity: .7; }
    .ct-progress-fill[data-ct-empty], .ct-tq-fill[data-ct-empty] { width: 0% !important; transition: none !important; }
    [data-ct-stale="1"] .ct-tq-fill,
    [data-ct-stale="1"] .ct-progress-fill,
    [data-ct-stale="1"] [id^="ct-p-"][id$="-fill"] { opacity: .6; }
    html[data-ct-unavail] [data-ct-stale="1"] .ct-tq-pct::after,
    html[data-ct-unavail] [data-ct-stale="1"] .ct-bar-pct::after,
    html[data-ct-unavail] [data-ct-stale="1"] [id^="ct-p-"][id$="-pct"]::after { content: none; }
    html[data-ct-unavail] #ct-quota .ct-quota-footer { display: none; }
    .ct-unavail-note { font-family: var(--ct-mono); font-size: 10px; font-weight: 700; line-height: 1.4; color: var(--ct-muted);
                       white-space: normal; padding: 6px 8px; border: 1px dashed var(--ct-border); border-radius: 8px; cursor: help; }
  `;

  function ensureStaleCSS() {
    if (document.getElementById('ct-stale-style')) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const st = document.createElement('style');
    st.id = 'ct-stale-style';
    st.textContent = STALE_CSS;
    parent.appendChild(st);
  }

  function isStaleNow() {
    return !!window.CTS._stale || (!!window.CTS.cacheReady && !window.CTS.dataReady);
  }

  function applyStaleAttrs() {
    const on = isStaleNow();
    ['ct-quota', 'ct-toolbar-quota', 'ct-row'].forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      const has = el.getAttribute('data-ct-stale') === '1';
      if (on && !has) el.setAttribute('data-ct-stale', '1');
      else if (!on && has) el.removeAttribute('data-ct-stale');
    });
  }

  function setStale(stale, reason) {
    const c = window.CTS;
    if (!!c._stale === !!stale && c._staleReason === (reason || null)) return;
    c._stale = !!stale;
    c._staleReason = stale ? (reason || null) : null;
    ensureStaleCSS();
    applyStaleAttrs();
  }

  // ─── "Claude isn't sharing usage" display ─────────────────────────────────
  // When network.js has concluded this account gets no usage numbers
  // (CTS.quotaMode === 'none'), every bar shows a dash instead of a fake 0%,
  // the sidebar box says why in one short line, and hovering explains more.
  // Re-applied every tick, so re-injected widgets pick it up too.
  let _msgs = null;
  const tr = (k, fb) => {
    if (!_msgs) { try { _msgs = JSON.parse(document.documentElement.dataset.ctsi18n || '{}'); } catch (_) { _msgs = {}; } }
    const v = _msgs[k];
    return v && v !== k ? v : fb;
  };
  const UNAVAIL_PCT = ['ct-bar-pct-5h', 'ct-bar-pct-7d', 'ct-tq-pct-5h', 'ct-tq-pct-7d', 'ct-p-5h-pct', 'ct-p-7d-pct'];
  const UNAVAIL_FILL = ['ct-fill-5h', 'ct-fill-7d', 'ct-tq-fill-5h', 'ct-tq-fill-7d', 'ct-p-5h-fill', 'ct-p-7d-fill'];

  function applyUnavailable() {
    const on = window.CTS.quotaMode === 'none';
    const root = document.documentElement;
    if (on !== root.hasAttribute('data-ct-unavail')) {
      if (on) root.setAttribute('data-ct-unavail', ''); else root.removeAttribute('data-ct-unavail');
      if (!on) {
        // Back to live numbers: repaint from state right away.
        ['5h', '7d'].forEach(w => window.ClaudeTrackerUI && window.ClaudeTrackerUI.updateQuotaBars(w, w === '5h' ? window.CTS.current5hUtil : window.CTS.current7dUtil, window.CTS.targetTimestamps[w]));
      }
    }
    const box = document.getElementById('ct-quota');
    let note = box && box.querySelector('.ct-unavail-note');
    // /usage answered with nothing and no reply has told us yet (Free plan): say what brings the numbers.
    const waiting = !on && !!window.CTS._blank && !window.CTS.known['5h'] && !window.CTS.known['7d'];
    if (waiting && box) {
      const text = tr('vm_waiting', 'Claude sends your usage with each reply. It shows here after your next message.');
      if (!note) { note = document.createElement('div'); note.className = 'ct-unavail-note'; box.appendChild(note); }
      if (note.textContent !== text) { note.textContent = text; note.removeAttribute('data-ct-tip'); }
      return;
    }
    if (!on) { if (note) note.remove(); return; }
    if (note && !note.hasAttribute('data-ct-tip')) { note.remove(); note = null; }
    const tip = tr('vm_unavailTip', 'Claude is not sending usage numbers for this account right now, so TokenLens cannot show your limits. Everything else still works, and the numbers come back on their own if Claude starts sending them again.');
    UNAVAIL_PCT.forEach(id => { const el = document.getElementById(id); if (el && el.textContent !== '\u2014') el.textContent = '\u2014'; });
    UNAVAIL_FILL.forEach(id => { const el = document.getElementById(id); if (el && el.style.width !== '0%') el.style.width = '0%'; });
    ['ct-tr5h', 'ct-tr7d', 'ct-tq-tr-5h', 'ct-tq-tr-7d', 'ct-p-5h-t', 'ct-p-7d-t'].forEach(id => { const el = document.getElementById(id); if (el && el.textContent) el.textContent = ''; });
    if (box && !note) {
      note = document.createElement('div');
      note.className = 'ct-unavail-note';
      note.textContent = tr('vm_unavailShort', 'Claude isn\u2019t sharing usage numbers for this account');
      note.setAttribute('data-ct-tip', tip.replace(/\n/g, ' '));
      box.appendChild(note);
    }
    document.querySelectorAll('#ct-toolbar-quota .ct-tq-block, #ct-row .ct-rq').forEach(b => { if (b.getAttribute('data-ct-tip') !== tip) b.setAttribute('data-ct-tip', tip); });
  }

  // ─── Quota Sync ───────────────────────────────────────────────────────────

  // readings: {'5h'|'7d': {util: 0..1, reset}}, already chosen by usage-core.js.
  // A window that is missing here keeps the number it has.
  function syncQuotaUI(readings) {
    if (!readings) return;
    const c = window.CTS;
    c.dataReady = true;
    ['5h', '7d'].forEach(win => {
      const d = readings[win];
      if (!d || typeof d.util !== 'number') return;
      const pct = Math.round(d.util * 100);
      c.known[win] = true;
      c.targetTimestamps[win] = d.reset || null;
      c[win === '5h' ? 'current5hUtil' : 'current7dUtil'] = pct;
      // Synchronous copy, so the next page load paints before chrome.storage answers (state.js).
      try {
        sessionStorage.setItem('cts_' + win + '_util', String(pct));
        localStorage.setItem('cts_global_' + win + '_util', String(pct));
        if (d.reset) { sessionStorage.setItem('cts_ts_' + win, String(d.reset)); localStorage.setItem('cts_global_ts_' + win, String(d.reset)); }
        else { sessionStorage.removeItem('cts_ts_' + win); localStorage.removeItem('cts_global_ts_' + win); }
      } catch (_) {}
    });
    c._blank = false;

    // Persist so a new chat or tab restores the bars at once. Tagged with the
    // org, so another account never sees it. Skipped when nothing changed.
    const snap = {
      cts_5h_util: c.known['5h'] ? c.current5hUtil : null,
      cts_7d_util: c.known['7d'] ? c.current7dUtil : null,
      cts_ts_5h:   c.targetTimestamps['5h'],
      cts_ts_7d:   c.targetTimestamps['7d'],
      cts_org_id:  c.orgId || null,
    };
    const snapKey = JSON.stringify(snap);
    if (snapKey !== _lastSnapKey) {
      _lastSnapKey = snapKey;
      window.CTS_StorageSet(snap);
      remember(snap);
    }

    c.cacheReady = false;
    setStale(false);
    applyUnavailable();
    window.ClaudeTrackerUI.markReady();
  }

  // The last numbers of the few accounts used in this browser, so switching
  // back to one does not start from nothing (on Free, only a reply brings them).
  const ORGS_KEY = 'cts_by_org';
  const readOrgs = () => { try { return JSON.parse(localStorage.getItem(ORGS_KEY)) || {}; } catch (_) { return {}; } };
  function remember(snap) {
    if (!snap.cts_org_id) return;
    const all = readOrgs();
    delete all[snap.cts_org_id];
    all[snap.cts_org_id] = [snap.cts_5h_util, snap.cts_ts_5h, snap.cts_7d_util, snap.cts_ts_7d];
    Object.keys(all).slice(0, -5).forEach(k => delete all[k]);
    try { localStorage.setItem(ORGS_KEY, JSON.stringify(all)); } catch (_) {}
  }
  function recall(org) {
    const r = readOrgs()[org];
    if (!Array.isArray(r)) return;
    const pick = (pct, ts) => (typeof pct === 'number' && ts > nowSec() ? { util: pct / 100, reset: ts } : null);
    const got = { '5h': pick(r[0], r[1]), '7d': pick(r[2], r[3]) };
    if (got['5h'] || got['7d']) syncQuotaUI(got);
  }

  // Forget the last persisted snapshot so the next reading is always written
  // (used after an account switch, when storage was just zeroed).
  function resetSnapshot() { _lastSnapKey = ''; }

  // ─── Countdown Tick ───────────────────────────────────────────────────────

  let _tickStarted = false;

  function startCountdownTick() {
    if (_tickStarted) return;
    _tickStarted = true;
    ensureStaleCSS();
    setInterval(() => {
      // Reset-window rollover detection must keep running in the background;
      // everything cosmetic only runs while the tab is actually visible, which
      // keeps the 1s timer nearly free on low-RAM / low-CPU machines.
      _tickResetTimers();
      if (document.hidden) return;
      _tickPeak();
      _tickCache();
      _tickStreamingAttr();
      _tickUIHealthCheck();
      applyStaleAttrs();
      applyUnavailable();
      if (window.CTS_Content) { window.CTS_Content.updateInlineStats(); window.CTS_Content.keepClear(); }
    }, 1000);
  }

  function _tickPeak() {
    const { inPeak, msUntil } = window.CTS_Shared.getPeakStatus();
    const badge = document.getElementById('ct-peak');
    const label = document.getElementById('ct-peak-t');
    if (!badge || !label) return;

    const wantCls = inPeak ? 'peak' : 'offpeak';
    if (badge.className !== wantCls) badge.className = wantCls;
    let _txt;
    if (inPeak) {
      const s   = Math.max(0, Math.floor(msUntil / 1000));
      const h   = Math.floor(s / 3600);
      const m   = Math.floor((s % 3600) / 60);
      const sec = s % 60;
      _txt = 'peak · ' + (h > 0 ? h + 'h ' + m + 'm' : m + 'm ' + sec + 's');
    } else {
      _txt = 'off-peak';
    }
    if (label.textContent !== _txt) label.textContent = _txt;

    // The tooltip only changes when peak status flips (or the minute rolls
    // over) — rebuilding + re-setting it every second was pure waste.
    const tipKey = (inPeak ? 'p' : 'o') + Math.floor(Date.now() / 60000);
    if (badge.getAttribute('data-ct-tipkey') === tipKey) return;
    badge.setAttribute('data-ct-tipkey', tipKey);

    try {
      const isDst = (() => {
        const now = new Date(); const y = now.getUTCFullYear();
        const dstS = new Date(Date.UTC(y, 2,  1 + ((7 - new Date(Date.UTC(y, 2,  1)).getUTCDay()) % 7) + 7, 10));
        const dstE = new Date(Date.UTC(y, 10, 1 + ((7 - new Date(Date.UTC(y, 10, 1)).getUTCDay()) % 7), 9));
        return now >= dstS && now < dstE;
      })();
      const ptOffsetH   = isDst ? -7 : -8;
      const localOffsetH = -new Date().getTimezoneOffset() / 60;
      const diffH       = localOffsetH - ptOffsetH;
      const peakStartH  = (5  + diffH + 24) % 24;
      const peakEndH    = (11 + diffH + 24) % 24;
      const fmtH = h => { const ampm = h < 12 ? 'AM' : 'PM'; const h12 = h % 12 || 12; return h12 + ':00 ' + ampm; };
      const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const tip = (inPeak ? 'PEAK HOURS (now active)' : 'OFF-PEAK (now active)') +
      '\n\nPeak: Mon–Fri  ' + fmtH(peakStartH) + ' – ' + fmtH(peakEndH) +
      (tzName ? ' (' + tzName + ')' : '') +
      '\n\nDuring peak hours, Claude may respond\nmore slowly due to higher server load.\nUsage limits reset faster off-peak.';
      badge.setAttribute('data-ct-tip', tip);
    } catch (_) {}
  }

  function _tickCache() {
    const badge = document.getElementById('ct-cache');
    const label = document.getElementById('ct-cache-t');
    if (!badge || !label) return;

    // Same signal used for the per-message "cached" chip: Anthropic's
    // prompt cache checkpoint lasts 1 hour from a conversation's first
    // reply. window.CTS.cachedUntilTs is that expiry timestamp, set in
    // content.js's applyAnalysis(). Not a real API flag — inferred from
    // "this conversation has replied before, and it's within the hour."
    const untilTs = window.CTS.cachedUntilTs;
    const isCached = !!(untilTs && untilTs > Date.now());

    const wantCls = isCached ? 'cached' : 'uncached';
    if (badge.className !== wantCls) badge.className = wantCls;
    let _txt;
    if (isCached) {
      const s   = Math.max(0, Math.floor((untilTs - Date.now()) / 1000));
      const m   = Math.floor(s / 60);
      const sec = s % 60;
      _txt = 'cached · ' + (m > 0 ? m + 'm ' + sec + 's' : sec + 's');
    } else {
      _txt = 'not cached';
    }
    if (label.textContent !== _txt) label.textContent = _txt;
    if (badge.getAttribute('data-ct-cachekey') === wantCls) return; // tooltip text is static per state
    badge.setAttribute('data-ct-cachekey', wantCls);

    const tip = (isCached ? 'CACHED (now active)' : 'NOT CACHED') +
    '\n\nHow this is worked out:\nAnthropic caches a conversation\'s prompt for\n1 hour after its first reply. If it has already\nreplied once and that hour has not passed,\nthis is marked cached.\n\nThis is inferred, not read from a real\ncache-hit flag — Claude.ai does not expose one.\nWhen cached, replies are typically\nfaster and cheaper to generate.';
    badge.setAttribute('data-ct-tip', tip);
  }

  function _tickResetTimers() {
    ['5h', '7d'].forEach(win => {
      const target    = window.CTS.targetTimestamps[win];
      const displayEl = document.getElementById('ct-tr' + win);
      const toolbarEl = document.getElementById('ct-tq-tr-' + win);
      if (!target) return;

      const diff = target - nowSec();

      if (diff <= 0) {
        // Has a live reading been confirmed since this window rolled over? If
        // so and the API still offers no new reset time, the new window simply
        // hasn't started yet (it starts with the next message) — show a dash
        // rather than claiming to be "refreshing…" forever.
        const settled = (window.CTS._lastUsageOkAt || 0) + (window.CTS.clockSkewMs || 0) > target * 1000;
        if (displayEl) displayEl.textContent = settled ? '\u2014' : 'refreshing…';
        if (toolbarEl) toolbarEl.textContent  = '';

        // Handle each rollover exactly ONCE (keyed by the timestamp that
        // passed), instead of re-zeroing the bar, rewriting storage and
        // re-fetching every couple of seconds until a new resets_at appears.
        // Failures are retried by network.js's own persistent backoff.
        if (window.CTS.activeResetTriggers[win] !== target) {
          window.CTS.activeResetTriggers[win] = target;

          // The window has actually rolled over, so drop the bar to 0% right
          // away rather than leaving the stale pre-reset number on screen
          // until the (possibly slow or failing) fetch resolves.
          const key = win === '5h' ? '5h' : '7d';
          window.CTS[win === '5h' ? 'current5hUtil' : 'current7dUtil'] = 0;
          window.CTS.known[win] = true;
          try {
            sessionStorage.setItem('cts_' + key + '_util', '0');
            localStorage.setItem('cts_global_' + key + '_util', '0');
            sessionStorage.removeItem('cts_ts_' + key);
            localStorage.removeItem('cts_global_ts_' + key);
          } catch (_) {}
          window.ClaudeTrackerUI.updateQuotaBars(win, 0, null);
          // isLimitHit tracks the 5h window only: a 7d rollover must not
          // un-flag it, and a 5h rollover must.
          if (win === '5h') window.CTS.isLimitHit = false;
          // targetTimestamps[win] is deliberately left as the just-passed
          // value (the "!target" guard above would otherwise stop this
          // block from ever running again); network.js overwrites it with
          // the fresh resets_at as soon as the API supplies one.
          window.CTS_StorageSet({
            cts_5h_util: window.CTS.current5hUtil,
            cts_7d_util: window.CTS.current7dUtil,
          });
          _lastSnapKey = '';
          if (window.CTS_Network) window.CTS_Network.triggerUsageFetch({ force: true });
        }
        return;
      }

      const d   = Math.floor(diff / 86400);
      const h   = Math.floor((diff % 86400) / 3600);
      const m   = Math.floor((diff % 3600) / 60);
      const s   = diff % 60;
      const txt = win === '5h'
      ? (h > 0 ? h + 'h ' + m + 'm ' + s + 's' : m + 'm ' + s + 's')
      : (d > 0 ? d + 'd ' + h + 'h' : h > 0 ? h + 'h ' + m + 'm' : m + 'm ' + s + 's');

      if (displayEl && displayEl.textContent !== txt) displayEl.textContent = txt;
      if (toolbarEl && toolbarEl.textContent !== txt) toolbarEl.textContent = txt;
    });
  }

  function _tickStreamingAttr() {
    const v = window.CTS.isStreaming ? '1' : '0';
    if (document.body.getAttribute('data-cts') !== v) document.body.setAttribute('data-cts', v);
  }

  function _tickUIHealthCheck() {
    // Keep the reopen icon mounted (claude.ai re-renders its top bar).
    if (window.ClaudeTrackerUI && window.ClaudeTrackerUI.syncLauncher) window.ClaudeTrackerUI.syncLauncher();
    // See matching comment in content.js's mutationObserver: ct-quota's
    // absence only signals a real problem when a sidebar exists to put it
    // in. Checking unconditionally caused the incognito freeze; checking
    // never (the first fix) silently broke the legitimate retry needed when
    // an SPA transition brings a sidebar back without a full page reload.
    //
    // This used to duplicate that detection with its own `nav`-only
    // selectors, which pre-dated Anthropic's Aug 2026 sidebar redesign
    // (content.js's getSidebarRoot() comment: the redesign dropped <nav>
    // entirely in favour of `[data-testid="sidebar"]`/`aside.dframe-sidebar`).
    // The two detectors had drifted apart: on the new markup this one could
    // find no sidebar at all and simply never re-trigger tryInjectUI(),
    // silently disabling this health check's half of the self-healing path.
    // Reuse content.js's own detector instead so there's exactly one
    // definition of "what counts as the sidebar" for both call sites.
    const sidebarPresent = !!(window.CTS_Content && window.CTS_Content.getSidebarRoot
      ? window.CTS_Content.getSidebarRoot()
      : document.querySelector('nav'));
    const sidebarMissingQuota = sidebarPresent && !document.getElementById('ct-quota');

    if (!document.getElementById('ct-toolbar-quota') || window.CTS_RowMissing() || sidebarMissingQuota) {
      window.CTS.UIInjected = false;
      if (window.CTS_Content) window.CTS_Content.tryInjectUI();
    }
  }

  // ─── Exports ─────────────────────────────────────────────────────────────

  window.CTS_Quota = {
    syncQuotaUI,
    applyUnavailable,
    startCountdownTick,
    setStale,
    resetSnapshot,
    recall,
    nowSec,
  };

})();
