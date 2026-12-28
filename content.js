/**
 * Extension entry point: DOM observation, UI injection orchestration, and
 * post-response analysis pipeline.
 *
 * - CTS_Content.tryInjectUI() -> void: injects all UI components if the composer is present and not yet injected
 * - CTS_Content.applyAnalysis(result, convoId) -> void: processes conversation analysis output, updates context bar, chips
 * - CTS_Content.updateInlineStats() -> void: refreshes the 5h / 7d usage pills in the composer row
 * - CTS_Content.injectSidebarDates() -> void: stamps each sidebar chat-list row with its creation date
 * - startControlTicks() -> void: alias that delegates to CTS_Quota.startCountdownTick
 */

(function () {
  'use strict';

  // ─── Model Detection ──────────────────────────────────────────────────────

  function detectModelFromDOM() {
    const selectors = [
      '[data-testid*="model"] button',
      'button[aria-label*="model" i]',
      'button[aria-label*="claude" i]',
      '[class*="model-selector"] button',
      'button[class*="model"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const txt = (el.textContent || el.getAttribute('aria-label') || '').toLowerCase();
      if (!txt) continue;
      const meta = window.CTS_Shared.getModelMeta(txt);
      if (meta) return meta;
    }
    return null;
  }

  // ─── Inline Stats ─────────────────────────────────────────────────────────
  // The composer row shows only figures that come straight from claude.ai's
  // own usage endpoint (the same data as its Settings > Usage page):
  //   5h / 7d  — percent of the limit used, and when that window resets.
  // Nothing here is estimated. Token counts, context-window %, cost, and
  // speed are NOT available to a browser extension (claude.ai doesn't expose
  // them), so they are deliberately not shown.

  // Localised strings, stamped onto <html> by bridge.js (same source ui.js reads).
  let _msgs = null;
  function tr(key) {
    if (!_msgs) {
      try { _msgs = JSON.parse(document.documentElement.dataset.ctsi18n || '{}'); } catch (_) { _msgs = {}; }
    }
    return _msgs[key] || key;
  }

  function formatSpan(secs) {
    if (secs <= 0) return '';
    const d = Math.floor(secs / 86400), h = Math.floor((secs % 86400) / 3600), m = Math.floor((secs % 3600) / 60);
    return d > 0 ? d + 'd ' + h + 'h' : h > 0 ? h + 'h ' + m + 'm' : Math.max(1, m) + 'm';
  }

  function paintQuotaPill(win, util, ts) {
    const box  = document.getElementById('ct-p-' + win);
    const fill = document.getElementById('ct-p-' + win + '-fill');
    const pctEl = document.getElementById('ct-p-' + win + '-pct');
    const reset = document.getElementById('ct-p-' + win + '-t');
    if (!box || !fill || !pctEl || !reset) return;
    if (window.CTS.quotaMode === 'none') return;   // quota.js shows dashes and explains
    if (!window.CTS.known[win]) {
      fill.style.width = '0%'; pctEl.textContent = '\u2014'; reset.textContent = '';
      box.classList.remove('danger');
      box.setAttribute('data-ct-tip', tr(win === '5h' ? 'quota5hLabel' : 'quota7dLabel'));
      return;
    }
    const now = Math.floor((Date.now() + (window.CTS.clockSkewMs || 0)) / 1000);
    const expired = ts != null && ts <= now;
    const pct = expired ? 0 : Math.max(0, Math.min(100, Math.round(util || 0)));

    fill.style.width = pct + '%';
    fill.setAttribute('data-ct-level', pct >= 90 ? 'crit' : pct >= 75 ? 'warn' : 'ok');
    pctEl.textContent = pct + '%';
    reset.textContent = !expired && ts ? tr('quotaResetsIn') + ' ' + formatSpan(ts - now) : '';
    box.classList.toggle('danger', pct >= 85);

    const title = tr(win === '5h' ? 'quota5hLabel' : 'quota7dLabel');
    box.setAttribute('data-ct-tip', title + ': ' + pct + '%' + (!expired && ts
      ? '\n' + tr('quotaResetsIn') + ' ' + formatSpan(ts - now) + ' (' +
          new Date(ts * 1000).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) + ')'
      : ''));
  }

  function updateInlineStats() {
    const onChatPage = /\/chat\/[a-f0-9\-]{36}/i.test(window.location.pathname);

    // Show the row only on a chat, and only once we have real numbers: a live
    // reading, or an unexpired snapshot from a previous load (shown dimmed
    // and marked "~" until confirmed). Never from default zeros. Waiting
    // for a live reading alone meant that on a weak connection the limit
    // simply never appeared.
    const haveNumbers = window.CTS.known['5h'] || window.CTS.known['7d'];
    const rowEl = document.getElementById('ct-row');
    if (rowEl) rowEl.classList.toggle('ct-has-data', onChatPage && haveNumbers);
    if (!haveNumbers) return;

    paintQuotaPill('5h', window.CTS.current5hUtil, window.CTS.targetTimestamps['5h']);
    paintQuotaPill('7d', window.CTS.current7dUtil, window.CTS.targetTimestamps['7d']);
  }

  // ─── Apply Analysis ───────────────────────────────────────────────────────

  function applyAnalysis(result, convoId) {
    if (!result) return;
    const { totalTokens, lastInputTokens, lastOutputTokens, assistantCount } = result;
    if (window.CTS_Hooks) window.CTS_Hooks.emit('analysis', result, convoId || null);

    // Prompt cache tracking
    const activeCid = convoId || window.CTS_Network.getConvoId();
    if (activeCid) {
      if (!window.CTS.convoCacheMap[activeCid]) {
        window.CTS.convoCacheMap[activeCid] = {
          baselineCount: assistantCount,
          lastSeenCount: assistantCount,
          cachedUntil:   null,
        };
        // Bounded so a tab left open across many conversations doesn't
        // accumulate one entry per convoId forever. UUID keys preserve
        // insertion order, so the oldest entry is always first here.
        const keys = Object.keys(window.CTS.convoCacheMap);
        if (keys.length > 30) delete window.CTS.convoCacheMap[keys[0]];
      }
      const cState = window.CTS.convoCacheMap[activeCid];
      if (assistantCount > cState.lastSeenCount) {
        cState.lastSeenCount = assistantCount;
        if (assistantCount - cState.baselineCount >= 1) {
          cState.cachedUntil = Date.now() + (60 * 60 * 1000);
        }
      }
      if (activeCid === window.CTS_Network.getConvoId()) {
        window.CTS.cachedUntilTs = (cState.cachedUntil && cState.cachedUntil > Date.now())
        ? cState.cachedUntil
        : null;
      }
    }

    // Per-response chips
    // Anthropic's Aug 2026 DOM update dropped the assistant-message testid;
    // assistant turns are now [data-testid="transcript-row"] rows that
    // contain an action bar (copy/retry/thumbs), which user rows never have.
    const allRows = document.querySelectorAll('[data-testid="transcript-row"]');
    const assistantRows = Array.from(allRows).filter(
      row => row.querySelector('[data-testid^="action-bar-"]')
    );
    if (assistantRows.length > 0) {
      const payload = {
        latMs:      window.CTS.lastLatencyMs,
        tps:        window.CTS.lastSpeedTps,
        outputTok:  lastOutputTokens,
        quotaPct:   window.CTS.lastMsgQuotaDelta,
        stopReason: window.CTS.stopReasonHistory[0],
      };
      window.ClaudeTrackerUI.renderChips(
        assistantRows[assistantRows.length - 1],
        payload,
        !!(window.CTS.cachedUntilTs && window.CTS.cachedUntilTs > Date.now())
      );
    }

    updateInlineStats();
  }

  // ─── Sidebar Root ─────────────────────────────────────────────────────────
  // Anthropic's sidebar redesign (Aug 2026) dropped the <nav> element
  // entirely — the sidebar is now `<aside class="dframe-sidebar">` wrapping
  // a `div[data-testid="sidebar"]` body. data-testid is a test hook, so it's
  // the most likely selector to survive the next visual refactor; the old
  // `nav`-based selectors are kept as trailing fallbacks in case any layout
  // (e.g. a different surface/breakpoint) still uses the old markup.
  function getSidebarRoot() {
    return document.querySelector('[data-testid="sidebar"]')
    || document.querySelector('aside.dframe-sidebar')
    || document.querySelector('nav.flex-col')
    || document.querySelector('[class*="sidebar"] nav')
    || document.querySelector('nav');
  }

  // ─── Keep the usage box clear ────────────────────────────────────────────
  // The box is the first thing in the sidebar, where claude.ai (and other
  // extensions) also float small controls: one of them used to sit on top of
  // "5-Hour Limit". Whatever small foreign thing covers the top of the box
  // for two looks in a row, the box moves down until it is clear, and moves
  // back up once that thing is gone.
  const MAX_PUSH = 72;
  let _push = 0, _wanted = 0, _clearTick = 0;

  function coversBox(el, box, area) {
    if (!el || el.nodeType !== 1 || el === box || box.contains(el) || el.contains(box)) return null;
    if (el.closest('[id^="ct-"], [id^="cts-"], [class^="cts-"], [role="tooltip"], [role="dialog"], [role="menu"], [data-radix-popper-content-wrapper]')) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.height > 56 || r.width > area.width * 0.9) return null;
    if (r.right <= area.left + 1 || r.left >= area.right - 1 || r.bottom <= area.top + 1 || r.top >= area.top + 40) return null;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    return r;
  }

  function keepClear() {
    if (++_clearTick % 2) return;
    const box = document.getElementById('ct-quota');
    const side = box && box.parentElement;
    if (!side || box.classList.contains('sidebar-hidden')) return;
    const now = box.getBoundingClientRect();
    if (!now.width || side.scrollTop > 0) return;
    // The push is padding inside the box, so its own top edge never moves.
    const area = { left: now.left, right: now.right, width: now.width, top: now.top };
    const found = new Set(side.querySelectorAll('button, a, kbd, [role="button"]'));
    if (side.parentElement && side.parentElement !== document.body) side.parentElement.querySelectorAll('button, a, kbd, [role="button"]').forEach(el => found.add(el));
    [document.body, document.documentElement].forEach(p => Array.from(p.children).forEach(el => found.add(el)));
    for (let y = area.top + 4; y < area.top + 40; y += 10) {
      for (let x = area.left + 6; x < area.right; x += 22) document.elementsFromPoint(x, y).forEach(el => found.add(el));
    }
    let bottom = 0;
    // What sits below the box in the normal flow never counts: it moves with it.
    found.forEach(el => {
      if (box.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING && side.contains(el) && el.getBoundingClientRect().top >= now.bottom - 1) return;
      const r = coversBox(el, box, area);
      if (r) bottom = Math.max(bottom, r.bottom);
    });
    const want = bottom ? Math.min(MAX_PUSH, Math.ceil(bottom - area.top + 6)) : 0;
    if (want !== _wanted) { _wanted = want; return; }      // seen once: wait for the next look
    if (want === _push && box.style.paddingTop === (want ? want + 4 + 'px' : '')) return;
    _push = want;
    box.style.paddingTop = want ? want + 4 + 'px' : '';
  }

  // ─── Sidebar Observer ─────────────────────────────────────────────────────

  let _sidebarObserver = null;

  function setupSidebarObserver() {
    if (_sidebarObserver) { _sidebarObserver.disconnect(); _sidebarObserver = null; }
    const nav = getSidebarRoot();
    if (!nav) return;

    function checkCollapsed() {
      const quota = document.getElementById('ct-quota');
      const collapsed = nav.getBoundingClientRect().width < 230;
      if (quota) quota.classList.toggle('sidebar-hidden', collapsed);
    }

    _sidebarObserver = new MutationObserver(checkCollapsed);
    _sidebarObserver.observe(nav, { attributes: true, attributeFilter: ['class', 'style'] });
    if (nav.parentElement) {
      _sidebarObserver.observe(nav.parentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    }
    checkCollapsed();

    if (window.ResizeObserver) {
      const ro = new ResizeObserver(checkCollapsed);
      ro.observe(nav);
    }
  }

  // ─── Sidebar Chat Dates ───────────────────────────────────────────────────
  // Stamps a small "created on" badge onto each chat row in the sidebar list.
  // Dates come from window.CTS.convoDateMap (uuid -> created_at), populated by
  // CTS_Network.fetchConversationList(). Rows are matched by the /chat/<uuid>
  // href every sidebar list item links to, so this doesn't depend on any
  // particular internal class name — just the one thing guaranteed to be
  // stable: where the link points.

  function findChatRows() {
    const sidebar = getSidebarRoot();
    if (!sidebar) return [];
    return Array.from(sidebar.querySelectorAll('a[href^="/chat/"]'));
  }

  // Heuristic title-node finder: walks the link's subtree for the deepest
  // element that has its own text and no element children — i.e. the actual
  // label, whatever the site happens to call its class. Picking this out
  // specifically (instead of truncating the whole row) means we only ever
  // touch the one node that actually needs to give up space for the badge.
  function findTitleEl(a) {
    let best = null;
    const stack = [a];
    while (stack.length) {
      const el = stack.pop();
      if (el.classList && el.classList.contains('ct-chat-date')) continue;
      const text = (el.textContent || '').trim();
      if (el.children.length === 0 && text) {
        if (!best || text.length > best.textContent.trim().length) best = el;
      }
      for (const child of el.children) stack.push(child);
    }
    return best;
  }

  // Must match the .ct-chat-date `right` value in ui.js — the gap that
  // clears Claude's own row-actions button on hover.
  const DATE_RIGHT_OFFSET = 34;
  const DATE_TITLE_GAP = 6; // breathing room between title text and date
  const DATE_LINK_INSET = 4; // min gap between the date column and a link's clipped end

  // v5.9: Anthropic's latest sidebar update wraps the title in extra
  // flex/clipping containers, so the old approach (padding-right on the
  // title leaf) no longer constrained anything — the title kept running
  // underneath the date badge. Instead of relying on how the row happens to
  // be laid out, we now measure where the badge actually starts and clamp
  // the title's max-width to end just before it. A max-width on the title
  // itself works no matter what the parents are doing (flex, grid, masks,
  // overflow), and it is re-measured on every pass so sidebar resizes,
  // renames, and label changes are all handled.
  function styleTitleEl(titleEl) {
    if (titleEl.dataset.ctTitle) return;
    titleEl.dataset.ctTitle = '1';
    titleEl.style.display = 'block';
    titleEl.style.overflow = 'hidden';
    titleEl.style.textOverflow = 'ellipsis';
    titleEl.style.whiteSpace = 'nowrap';
    titleEl.style.boxSizing = 'border-box';
    titleEl.style.minWidth = '0';
    titleEl.style.flexShrink = '1';
  }

  // Switched off in Settings: take every badge out and give each title back
  // the inline styles it had before we clamped it.
  let _datesCleared = false;
  function clearSidebarDates() {
    if (_datesCleared) return;
    _datesCleared = true;
    document.querySelectorAll('.ct-chat-date').forEach(b => {
      const a = b.parentElement;
      if (a && a.style.maskImage === 'none') { a.style.maskImage = ''; a.style.webkitMaskImage = ''; }
      b.remove();
    });
    document.querySelectorAll('[data-ct-title]').forEach(t => {
      ['display', 'overflow', 'textOverflow', 'whiteSpace', 'boxSizing', 'minWidth', 'flexShrink', 'maxWidth'].forEach(k => { t.style[k] = ''; });
      delete t.dataset.ctTitle;
    });
  }

  const datesOn = () => !window.CTS_Features || !window.CTS_Features.ui || window.CTS_Features.ui('dates');
  // A settings change applies at once: dates on -> stamp now, off -> clean up now.
  if (window.CTS_Features && window.CTS_Features.onChange) window.CTS_Features.onChange(() => { try { injectSidebarDates(); } catch (_) {} });

  function injectSidebarDates() {
    if (!datesOn()) { clearSidebarDates(); return; }
    _datesCleared = false;
    const map = window.CTS.convoDateMap;
    if (!map || !Object.keys(map).length) return;

    const pending = [];

    // Phase 1 (writes): make sure every row has a badge + styled title.
    findChatRows().forEach(a => {
      const m = a.getAttribute('href').match(/\/chat\/([a-f0-9-]{36})/i);
      if (!m) return;
      const iso = map[m[1]];
      if (!iso) return;

      const aStyle = getComputedStyle(a);
      if (aStyle.position === 'static') a.style.position = 'relative';
      // Late-2026 sidebar: Claude fades long titles out with a mask on the
      // link, which also faded/blurred our badge sitting inside it. Titles
      // are ellipsis-clamped before the badge (below), so the fade is moot.
      if ((aStyle.maskImage && aStyle.maskImage !== 'none') || (aStyle.webkitMaskImage && aStyle.webkitMaskImage !== 'none')) {
        a.style.maskImage = 'none'; a.style.webkitMaskImage = 'none';
      }

      let badge = a.querySelector(':scope > .ct-chat-date');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'ct-chat-date';
        // Claude's late-2026 sidebar styles every `a > span` (meant for the
        // title): a fade mask that hid the badge's right 24px, and
        // display:block that broke its vertical centring. Inline !important
        // beats their stylesheet rule.
        badge.style.setProperty('display', 'flex', 'important');
        badge.style.setProperty('justify-content', 'flex-start', 'important');
        badge.style.setProperty('font-variant-numeric', 'tabular-nums', 'important');
        badge.style.setProperty('mask-image', 'none', 'important');
        badge.style.setProperty('-webkit-mask-image', 'none', 'important');
        a.appendChild(badge);
      }

      const label = window.CTS_Shared.formatChatDate(iso);
      if (badge.textContent !== label) badge.textContent = label;
      const full = new Date(iso).toLocaleString();
      if (badge.title !== full) badge.title = full;

      const titleEl = findTitleEl(a);
      if (titleEl) styleTitleEl(titleEl);
      pending.push({ a, badge, titleEl });
    });

    // Phase 2 (reads, then writes): clamp each title to end before its badge.
    // Also measure the title's line so the badge is centred on it, not on the
    // link's whole box (which Claude's newer rows pad/offset differently, which
    // pushed the badge up and half out of the row).
    // All badges share one column so the dates line up exactly, whatever
    // each row's link width or label width. The newer sidebar ends each link
    // before the row's own icons, by a different amount per row, and clips
    // overflow, so the column's right edge is the nearer of
    // DATE_RIGHT_OFFSET from the row's end and DATE_LINK_INSET inside the
    // narrowest link. Every badge gets the widest label's width with its text
    // left-aligned (tabular digits), so left and right edges both line up.
    const textWidth = el => {
      const rg = document.createRange();
      rg.selectNodeContents(el);
      return rg.getBoundingClientRect().width;
    };
    const geo = pending.map(({ a, badge, titleEl }) => {
      if (!titleEl) return null;
      const b = badge.getBoundingClientRect();
      const t = titleEl.getBoundingClientRect();
      if (!b.width || !t.width) return null; // hidden / collapsed row
      const r = a.getBoundingClientRect();
      const row = a.parentElement ? a.parentElement.getBoundingClientRect() : r;
      return { r, row, t, lw: textWidth(badge) };
    });
    const live = geo.filter(Boolean);
    if (!live.length) return;
    const colRight = Math.floor(Math.min(...live.map(g => Math.min(g.row.right - DATE_RIGHT_OFFSET, g.r.right - DATE_LINK_INSET))));
    const colW = Math.ceil(Math.max(...live.map(g => g.lw)));
    const colLeft = colRight - colW;
    pending.forEach(({ a, badge, titleEl }, i) => {
      const g = geo[i];
      if (!titleEl || !g) return;
      const right = Math.round(g.r.right - colRight) + 'px', width = colW + 'px';
      if (badge.style.right !== right) badge.style.right = right;
      if (badge.style.width !== width) badge.style.width = width;
      const w = Math.floor(colLeft - g.t.left - DATE_TITLE_GAP);
      if (w > 24) titleEl.style.maxWidth = w + 'px';
      const h = Math.round(g.t.height);
      if (h > 0) {
        const top = Math.round(g.t.top - g.r.top - a.clientTop) + 'px', hp = h + 'px';
        if (badge.style.top !== top) badge.style.top = top;
        if (badge.style.height !== hp) { badge.style.height = hp; badge.style.bottom = 'auto'; }
      }
    });
  }

  // Coalesced and rate-limited: at most one pass every DATES_MIN_GAP_MS.
  // It used to run on every animation frame that had any DOM mutation,
  // anywhere on the page, which while a reply streamed meant re-reading
  // getComputedStyle + getBoundingClientRect for every chat row ~60x a second.
  const DATES_MIN_GAP_MS = 700;
  let _sidebarDatesQueued = false;
  let _datesLastRun = 0;
  let _datesResizeObs = null;
  function scheduleSidebarDates() {
    if (_sidebarDatesQueued) return;
    _sidebarDatesQueued = true;
    const wait = Math.max(0, DATES_MIN_GAP_MS - (Date.now() - _datesLastRun));
    setTimeout(() => requestAnimationFrame(() => {
      _sidebarDatesQueued = false;
      _datesLastRun = Date.now();
      injectSidebarDates();
      // Re-clamp titles whenever the sidebar itself changes width.
      if (!_datesResizeObs && window.ResizeObserver) {
        const root = getSidebarRoot();
        if (root) {
          _datesResizeObs = new ResizeObserver(() => scheduleSidebarDates());
          _datesResizeObs.observe(root);
        }
      }
    }), wait);
  }

  // ─── Composer stats row (guarded insertion) ───────────────────────────────
  // The row is inserted as a SIBLING right before the composer card, and is
  // width:100% / display:block. That is only safe when the card's parent lays
  // children out in a normal block or column flow. If the parent is a flex
  // ROW (or a grid) the 100%-wide row takes the whole line and squeezes the
  // composer to about half width: the "half the page is blank and only the
  // word 'context' shows" report. So: check the parent first, and after
  // inserting, verify the card did not move; either failure means "skip the
  // row", never "break the page".
  function insertComposerRow(composer) {
    const block = ms => { window.CTS.rowBlockedUntil = Date.now() + ms; };

    const sendBtn =
      composer.parentElement?.closest('form')?.querySelector('button[aria-label*="send" i], button[type="submit"]') ||
      document.querySelector('button[aria-label*="send" i]');
    let card = null;
    if (sendBtn) {
      let node = sendBtn.parentElement;
      while (node && node !== document.body) {
        if (node.contains(composer)) { card = node; break; }
        node = node.parentElement;
      }
    }
    // No trustworthy anchor: skip rather than append into the composer's own
    // tight wrapper (which overlaps or squeezes the text area).
    if (!card || !card.parentElement) return block(5000);

    const parent = card.parentElement;
    const cs = getComputedStyle(parent);
    const parentIsFlexRow = /flex/.test(cs.display) && !/column/.test(cs.flexDirection);
    const parentIsGrid = /grid/.test(cs.display);
    const before = card.getBoundingClientRect();
    const looksLikeWholePage =
      before.height > window.innerHeight * 0.6 ||
      card.tagName === 'MAIN' ||
      !!card.querySelector('[data-testid="transcript-row"]');

    // Cheap, invisible refusal: look again in a few seconds (layout may differ
    // after an SPA navigation).
    if (parentIsFlexRow || parentIsGrid || looksLikeWholePage) return block(5000);

    const stats = window.ClaudeTrackerUI.buildComposerRow();
    parent.insertBefore(stats, card);

    // Safety net: if inserting the row shifted the card sideways or changed
    // its width, remove it and leave it out for a good while.
    requestAnimationFrame(() => {
      if (!stats.isConnected) return;
      const after = card.getBoundingClientRect();
      if (Math.abs(after.width - before.width) > 6 || Math.abs(after.left - before.left) > 6) {
        stats.remove();
        block(5 * 60 * 1000);
      }
    });
  }

  // ─── UI Injection ─────────────────────────────────────────────────────────

  // Cheap, cheap-to-maintain guard against the obvious signed-out routes
  // (login/signup/auth screens). Not exhaustive on its own — see the
  // stability check below — but avoids even looking for a composer on
  // pages we already know aren't the real app.
  function isAuthOrMarketingPage() {
    const p = window.location.pathname.toLowerCase();
    return /^\/(login|signin|sign-in|signup|sign-up|auth|logout|oauth)(\/|$)/.test(p);
  }

  // Guards against building the UI on a composer-shaped element that only
  // exists for a moment on the signed-out shell (e.g. while the page is
  // still hydrating, right before the router redirects a signed-out visitor
  // away). We don't know that page's exact markup, so instead of trying to
  // blacklist selectors, we just refuse to trust a newly-seen composer until
  // it's still present and attached ~300ms later. A real app composer easily
  // survives that; a transient pre-redirect match never does — which is what
  // was causing the widget to flash in and vanish within a second for
  // signed-out users.
  let _pendingComposer = null;
  let _confirmedComposer = null;

  function tryInjectUI() {
    if (window.CTS.UIInjected && !window.CTS_RowMissing()) return;

    if (isAuthOrMarketingPage()) {
      _pendingComposer = null;
      _confirmedComposer = null;
      return;
    }

    const composer = document.querySelector('div[contenteditable="true"]')
    || document.querySelector('textarea[placeholder]');
    if (!composer) {
      _pendingComposer = null;
      _confirmedComposer = null;
      return;
    }

    if (composer !== _confirmedComposer) {
      if (composer !== _pendingComposer) {
        _pendingComposer = composer;
        setTimeout(() => {
          // Still the same element, still on-page, and we haven't since
          // navigated to an auth page? Only then is it trusted.
          if (_pendingComposer !== composer || !composer.isConnected || isAuthOrMarketingPage()) return;
          _confirmedComposer = composer;
          tryInjectUI();
        }, 300);
      }
      return;
    }

    // Core UI (CSS, theme observers, tooltip engine) must run exactly once,
    // ever. It used to share window.CTS.UIInjected with the sidebar retry
    // logic below — but that flag gets reset to false on every pass when
    // there's no sidebar <nav> to mount the quota panel in (e.g. Incognito
    // chat has none), which re-ran ClaudeTrackerUI.init() on every DOM
    // mutation. init() creates fresh MutationObservers/timers with no guard
    // of its own, so that leaked without bound and froze the tab. Gating
    // this separately means it can only ever fire once.
    if (!window.CTS.coreUIInjected) {
      window.CTS.coreUIInjected = true;
      window.ClaudeTrackerUI.init();
    }

    // Composer stats row
    //
    // We used to appendChild() this straight onto composer.parentElement —
    // but that element is just the tight auto-resize wrapper hugging the
    // contenteditable itself, sized to fit the text area and nothing else.
    // Appending a new flow child there doesn't grow the composer card; it
    // gets squeezed into the same box the placeholder/text occupies, so our
    // row visually overlaps it instead of appearing as its own line below.
    //
    // Two earlier attempts at fixing this both leaned on CSS
    // (flex-basis:100%, then display:block) to force #ct-row onto its own
    // line no matter where it landed. Neither worked reliably: as a flex
    // *item*, an element's own display/basis doesn't override the parent
    // flex container's algorithm for placing it in the row — only the
    // parent's own flex-wrap setting decides that, and real toolbars are
    // nowrap. So CSS alone can't fix this; the insertion point itself has
    // to be structurally correct.
    //
    // Also, "the toolbar row" isn't a fixed number of DOM levels above the
    // send button across page states: on the mid-conversation composer the
    // "+"/toolbar sits in its own row nested below the textarea, but on the
    // landing-page composer the DOM is flatter and the send button's
    // immediate parent is the SAME flex-row that also contains the
    // composer itself — i.e. sendBtn.parentElement isn't reliably "just
    // the toolbar", it can be the whole card.
    //
    // So instead of guessing a fixed number of levels, we walk up from the
    // send button until we reach an ancestor that also contains the
    // composer (the point where the toolbar and the textarea are known to
    // share a common container), and insert #ct-row as that ancestor's
    // PRECEDING SIBLING. That guarantees #ct-row always lands one level
    // outside any row-flex toolbar/card, in the card's own parent's block
    // flow, regardless of how deep or flat the surrounding DOM is.
    if (!document.getElementById('ct-row') && Date.now() >= (window.CTS.rowBlockedUntil || 0)) {
      insertComposerRow(composer);
    }

    // Quota card — floats independently of the composer (fixed-position,
    // top-right of the viewport) instead of living inside the message box's
    // toolbar row, so it never crowds the "+" button or wraps awkwardly.
    if (!document.getElementById('ct-toolbar-quota')) {
      const strip = window.ClaudeTrackerUI.buildToolbarQuota();
      document.body.appendChild(strip);
      requestAnimationFrame(() => strip.classList.add('vis'));
      window.ClaudeTrackerUI.syncLauncher();
    }

    // First-reading retries. These used to live only inside the sidebar branch
    // below, so layouts without a sidebar never retried a failed first fetch.
    // Backoff covers the cold start where orgId isn't captured yet; the last
    // step stops the loading animation if nothing ever arrives.
    if (!window.CTS._usageRetriesArmed) {
      window.CTS._usageRetriesArmed = true;
      [300, 1200, 2800, 5500, 9000].forEach(delay => {
        setTimeout(() => {
          if (!window.CTS.dataReady) window.CTS_Network.triggerUsageFetch();
        }, delay);
      });
      setTimeout(() => {
        if (!window.CTS.dataReady) window.ClaudeTrackerUI.settleLoading();
      }, 15000);
    }

    // Sidebar quota panel — retried independently on subsequent passes.
    // Absence of a sidebar <nav> is a legitimate terminal state on some
    // layouts (e.g. Incognito chat has none), not an error condition, so
    // it no longer aborts the rest of this function — countdown tick,
    // composer stats, and toolbar updates should still work either way.
    if (!document.getElementById('ct-quota')) {
      const sidebar = getSidebarRoot();
      if (sidebar) {
        const qBox = window.ClaudeTrackerUI.buildQuotaContainer();
        // Pin the panel to the very top of the sidebar, above the nav
        // buttons (New/Projects/Artifacts/.../Design) and the chat list,
        // rather than after them.
        sidebar.insertBefore(qBox, sidebar.firstElementChild);

        setTimeout(() => qBox.classList.add('vis'), 200);
        // Retry fetch on a backoff schedule to handle cold-start: orgId may not be
        // captured yet when the first attempt fires (SPA hasn't made an org API call).
        // Each attempt no-ops harmlessly if orgId is still null or a fetch is in flight.
        // Stops retrying once we have real data.
        [300, 1200, 2800, 5500].forEach(delay => {
          setTimeout(() => {
            if (!window.CTS.dataReady) window.CTS_Network.triggerUsageFetch();
          }, delay);
        });
      }
    }

    // Chat-list dates: (re)fetch on a light cadence — not on every call,
    // since tryInjectUI can run many times per second during an SPA
    // navigation — and stamp whatever we already have immediately so rows
    // don't sit unlabeled until the next fetch completes.
    if (getSidebarRoot()) {
      const sinceLastFetch = Date.now() - (window.CTS.lastConvoListFetch || 0);
      if (!window.CTS.lastConvoListFetch || sinceLastFetch > 45000) {
        window.CTS_Network.fetchConversationList();
      }
      scheduleSidebarDates();
    }

    // Repaint quota bars from persisted state on every injection path — not just
    // when the sidebar is freshly built. The toolbar strip may be re-injected by
    // the MutationObserver independently (SPA navigation nukes it while the sidebar
    // survives), so the repaint must run unconditionally here. _storageReady is
    // already resolved by the time any real navigation settles, so the .then() fires
    // as a microtask with no perceptible delay.
    (window.CTS._storageReady || Promise.resolve()).then(() => {
      if (window.CTS.known['5h']) {
        window.ClaudeTrackerUI.updateQuotaBars('5h', window.CTS.current5hUtil, window.CTS.targetTimestamps['5h']);
      }
      if (window.CTS.known['7d']) {
        window.ClaudeTrackerUI.updateQuotaBars('7d', window.CTS.current7dUtil, window.CTS.targetTimestamps['7d']);
      }
    });

    window.CTS_Quota.startCountdownTick();
    setupSidebarObserver();
    window.CTS.UIInjected = true;
  }

  // ─── Inactivity Poller & Connectivity Hooks ───────────────────────────────

  ['mousemove', 'click', 'keydown'].forEach(e => {
    document.addEventListener(e, () => { window.CTS.lastActivityTime = Date.now(); }, { passive: true });
  });

  window.addEventListener('online', () => {
    if (window.CTS_Network) window.CTS_Network.triggerUsageFetch();
  });

  let _lastVisibilityFetch = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      const now = Date.now();
      if (now - _lastVisibilityFetch > 60000 || window.CTS.current5hUtil === 0) {
        _lastVisibilityFetch = now;
        if (window.CTS_Network) window.CTS_Network.triggerUsageFetch();
      }
    }
  });

  setInterval(() => {
    if (Date.now() - window.CTS.lastActivityTime >= 4000) {
      if (!window.CTS.inactivityArmed) {
        window.CTS.inactivityArmed = true;
        window.CTS_Network.triggerUsageFetch();
      }
    } else {
      window.CTS.inactivityArmed = false;
    }
  }, 4000);

  // Keep sidebar chat dates fresh even on a quiet tab (new chats created in
  // another tab, renames, etc.) without waiting on a mutation to trigger it.
  setInterval(() => {
    if (window.CTS.orgId && getSidebarRoot()) window.CTS_Network.fetchConversationList();
  }, 60000);

  // Periodic usage check every 5 seconds when tab is visible
  setInterval(() => {
    if (document.visibilityState === 'visible' && window.CTS && window.CTS.orgId && window.CTS_Network) {
      window.CTS_Network.triggerUsageFetch();
    }
  }, 5000);

  // ─── MutationObserver ─────────────────────────────────────────────────────

  // Did this batch touch the sidebar? Streaming replies produce a constant
  // flood of mutations in the transcript; only sidebar changes need dates.
  function touchesSidebar(records, sidebar) {
    if (!sidebar) return false;
    for (let i = 0; i < records.length; i++) {
      const t = records[i].target;
      if (t === sidebar || (t && t.nodeType === 1 && sidebar.contains(t)) || (t && t.nodeType === 1 && t.contains(sidebar))) return true;
    }
    return false;
  }

  const mutationObserver = new MutationObserver(records => {
    // ct-quota only belongs inside a sidebar <nav>. Its absence is either
    // (a) permanent and expected — no sidebar exists at all (Incognito) — or
    // (b) temporary and needs a retry — a sidebar exists but we haven't built
    // the box into it yet, e.g. right after an SPA transition out of an
    // Incognito chat (no full reload, so UIInjected/coreUIInjected persist
    // from the sidebar-less session and never naturally get re-checked).
    // Only treat (b) as unhealthy: check for ct-quota's absence ONLY when a
    // real sidebar is actually present right now, so this can never loop
    // forever on a layout that structurally can't have one.
    const sidebarRoot = getSidebarRoot();
    const sidebarPresent = !!sidebarRoot;
    const sidebarMissingQuota = sidebarPresent && !document.getElementById('ct-quota');

    if (!document.getElementById('ct-toolbar-quota') || window.CTS_RowMissing() || sidebarMissingQuota) {
      window.CTS.UIInjected = false;
    }
    if (!window.CTS.UIInjected) tryInjectUI();

    // Sidebar chat list is virtualized/re-rendered independently of the
    // quota panel (scrolling, renaming, new chats), so it needs its own
    // lightweight re-stamp pass on every mutation batch rather than only
    // whenever the rest of the UI happens to reinject.
    if (sidebarPresent && datesOn() && touchesSidebar(records, sidebarRoot)) scheduleSidebarDates();
  });

    mutationObserver.observe(document.documentElement, { childList: true, subtree: true });

    // ─── Polling Fallback ─────────────────────────────────────────────────────
    // Brave on Wayland throttles or batches MutationObserver callbacks during
    // initial page render, causing the observer to fire too late — the composer
    // is already in the DOM but the injection window has passed. Opening DevTools
    // forces a synchronous layout flush that drains the queued mutations, which
    // is why the metrics appear instantly the moment DevTools opens.
    // A lightweight interval runs in parallel to catch this gap without replacing
    // the observer (which still handles SPA navigations correctly).

    let _stableCount  = 0;
    const _injectPoller = setInterval(() => {
      const rowMissing     = window.CTS_RowMissing();
      const toolbarMissing = !document.getElementById('ct-toolbar-quota');
      const composerReady  = !!(
        document.querySelector('div[contenteditable="true"]') ||
        document.querySelector('textarea[placeholder]')
      );

      if ((rowMissing || toolbarMissing) && composerReady) {
        _stableCount = 0;
        window.CTS.UIInjected = false;
        tryInjectUI();
      } else if (!rowMissing && !toolbarMissing) {
        // Both elements present — count consecutive stable ticks then stop polling.
        if (++_stableCount >= 10) clearInterval(_injectPoller);
      }
    }, 500);

    // ─── Exports ─────────────────────────────────────────────────────────────

    window.CTS_Content = {
      tryInjectUI,
      applyAnalysis,
      updateInlineStats,
      keepClear,
      injectSidebarDates,
      // Exported so quota.js's _tickUIHealthCheck can use the exact same
      // (post Aug-2026-redesign) sidebar detection instead of its own
      // separate, narrower `nav`-only selectors — those two had drifted out
      // of sync, which meant the health-check's self-healing retry could
      // silently stop firing on layouts where the old selectors no longer
      // matched anything, even though a real sidebar (and a real missing
      // #ct-quota) was present.
      getSidebarRoot,
    };

})();
