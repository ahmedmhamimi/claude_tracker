/**
 * All network interception and API communication for the extension.
 * Installs the global fetch hook on first load; orchestrates all outbound and
 * inbound data flows between the browser and claude.ai.
 *
 * Built to survive terrible conditions (weak/flaky connection, low RAM):
 *   - EVERY request the extension makes has a hard timeout (AbortController),
 *     so a stalled connection can never wedge the poller (the old code could
 *     leave probeInFlight=true forever, silently disabling all later polls).
 *   - Usage polling retries FOREVER with exponential backoff + jitter, and
 *     wakes instantly on 'online' / connection-change / tab-visible.
 *   - Every chat request (completed, cut off, stalled, failed, aborted, or the
 *     tab crashed mid-stream) marks the quota as "owed a re-sync". The sync is
 *     persisted, so even a crashed / OOM-killed tab reconciles on next load.
 *   - The stream tap can never break the page's own request, cancels its tee
 *     branch when it stops reading (no unbounded buffering), and only parses
 *     the few SSE events it actually needs.
 *   - Heavy optional work (conversation JSON, chat list) is throttled or
 *     skipped on slow networks / low-memory devices, and never competes with
 *     the quota sync.
 *
 * - initNetworkInterceptor() -> void: installs window.fetch hook (called once at parse)
 * - triggerUsageFetch(opts?) -> Promise<boolean>: polls /usage and routes to quota.js.
 *       opts.force bypasses the poll-rate/backoff gate (used by reconcile & wake-ups)
 * - fetchConversationData() -> Promise<void>: fetches conversation JSON and routes to content.js
 * - fetchConversationList() -> Promise<void>: fetches the chat list and routes sidebar date badges
 * - sniffStream(response, t0) -> Response: taps an SSE completion stream, populates CTS state
 * - getConvoId() -> string|null: extracts active conversation UUID from URL or state
 */

(function () {
  'use strict';

  const PENDING_KEY = 'cts_pending_sync';

  // ─── Environment profile ─────────────────────────────────────────────────

  function isSlowNet() {
    try {
      const c = navigator.connection;
      if (!c) return false;
      return !!c.saveData ||
        /^(slow-2g|2g|3g)$/.test(c.effectiveType || '') ||
        (c.rtt > 1200) ||
        (c.downlink > 0 && c.downlink < 0.7);
    } catch (_) { return false; }
  }

  function isLowEndDevice() {
    try {
      return (navigator.deviceMemory && navigator.deviceMemory <= 2) ||
             (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2);
    } catch (_) { return false; }
  }

  // "Lite": do less optional work, never hold big payloads.
  const isLite = () => isSlowNet() || isLowEndDevice();
  // Slow links get twice as long before we give up on a request.
  const timeoutMs = base => (isSlowNet() ? base * 2 : base);
  const isOffline = () => navigator.onLine === false;

  // ─── Helpers ─────────────────────────────────────────────────────────────

  function getConvoId() {
    const m = window.location.pathname.match(/\/chat\/([a-f0-9\-]{36})/i);
    if (m) return m[1];
    return window.CTS.convoId || null;
  }

  function headersToObject(h) {
    try {
      if (!h) return {};
      if (typeof Headers !== 'undefined' && h instanceof Headers) return Object.fromEntries(h.entries());
      if (Array.isArray(h)) return Object.fromEntries(h);
      return { ...h };
    } catch (_) { return {}; }
  }

  // Reset countdowns compare Anthropic's reset timestamps with this computer's
  // clock. A clock that is a few minutes fast made every window look already
  // expired (bar zeroed, "refreshing…" forever); a slow one counted past the
  // real reset. Measure the offset from the server's Date header (1 s
  // resolution, so only offsets over 30 s are applied) and expose it as
  // CTS.clockSkewMs; quota.js / content.js count down in server time.
  function noteServerClock(res) {
    try {
      const d = Date.parse(res.headers.get('date') || '');
      if (!isFinite(d)) return;
      const skew = d - Date.now();
      window.CTS.clockSkewMs = Math.abs(skew) > 30000 ? skew : 0;
    } catch (_) {}
  }

  /**
   * GET + parse JSON with a hard deadline covering BOTH the headers and the
   * body (the abort signal stays attached until the body is fully read).
   * Never throws. -> { ok, status, data?, retryAfter?, tooBig? }
   */
  async function getJSON(url, baseMs, maxBytes) {
    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs(baseMs));
    try {
      const res = await window.__originalFetch(url, {
        method: 'GET',
        headers: { ...window.CTS.authHeaders },
        signal: ctrl.signal,
      });
      noteServerClock(res);
      if (res.status !== 200) {
        let retryAfter = 0;
        try {
          const h = res.headers.get('retry-after');
          if (h) retryAfter = /^\d+$/.test(h) ? parseInt(h, 10) * 1000 : Math.max(0, (Date.parse(h) - Date.now()) || 0);
        } catch (_) {}
        try { if (res.body) res.body.cancel(); } catch (_) {}
        return { ok: false, status: res.status, retryAfter: Math.min(retryAfter, 300000) };
      }
      if (maxBytes) {
        const len = parseInt(res.headers.get('content-length') || '0', 10);
        if (len > maxBytes) { ctrl.abort(); return { ok: false, status: 200, tooBig: true }; }
      }
      return { ok: true, status: 200, data: await res.json() };
    } catch (e) {
      return { ok: false, status: 0, error: e };
    } finally {
      clearTimeout(timer);
    }
  }

  // ─── Usage sync state ────────────────────────────────────────────────────

  const US = {
    failures:  0,     // consecutive failed usage fetches
    authFails: 0,     // consecutive 401/403s
    timer:     null,  // the single persistent-retry timer
    lastTry:   0,
    lastOk:    0,
    startedAt: 0,
    rerun:     false, // a forced fetch arrived while one was in flight
  };
  // Bumped whenever the signed-in account (or session) changes. A request that
  // started under an older epoch must not touch any state when it finishes: its
  // numbers belong to the previous account, and its failure (a 401 from the old
  // session) says nothing about the new one.
  let epoch = 0;
  let lastWakeAt = 0;

  // ─── "Claude isn't sharing usage" (6.4) ──────────────────────────────────
  // Free accounts get nothing from /usage and their numbers from each reply
  // (usage-core.js). Some accounts may get neither. Showing 0% there is a lie that
  // looks like a bug. Modes, per account:
  //   'unknown' - no evidence yet (before the first message a null window can
  //               simply mean "no active session", which really is 0%)
  //   'live'    - a real number arrived from either source
  //   'none'    - a reply finished and NEITHER source carried a number
  // 'none' is remembered per org (cts_quota_none) so the next page load shows
  // "not shared" straight away instead of flashing 0%. Any real number at any
  // time flips it back to 'live'. While 'none', /usage is polled only every
  // 5 minutes so a later change on Anthropic's side is still picked up.
  const NONE_POLL_MS = 5 * 60 * 1000;

  const serverNow = () => Math.floor((Date.now() + (window.CTS.clockSkewMs || 0)) / 1000);
  const isOpen = win => !!(window.CTS.known[win] && window.CTS.targetTimestamps[win] > serverNow());

  function setQuotaMode(mode) {
    const c = window.CTS;
    // While we hold a number whose window is still open, this account does share.
    if (mode === 'none' && ['5h', '7d'].some(isOpen)) return;
    if (c.quotaMode === mode) return;
    const was = c.quotaMode;
    c.quotaMode = mode;
    if (mode === 'none') {
      window.CTS_StorageSet({ cts_quota_none: { org: c.orgId || null, at: Date.now() } });
    } else if (was === 'none') {
      window.CTS_StorageSet({ cts_quota_none: null });
    }
    try { if (window.CTS_Quota && window.CTS_Quota.applyUnavailable) window.CTS_Quota.applyUnavailable(); } catch (_) {}
  }

  // A reply finished cleanly: give /usage a moment to settle, then judge.
  // Judged on every reply, whatever the current mode: Anthropic can stop
  // sending numbers to an account that used to get them, and a single
  // reading with numbers from either source flips it straight back.
  let _evidenceTimer = 0;
  function judgeAfterReply(streamHadNumbers) {
    const c = window.CTS;
    if (streamHadNumbers) { setQuotaMode('live'); return; }
    clearTimeout(_evidenceTimer);
    const myEpoch = epoch;
    _evidenceTimer = setTimeout(async () => {
      if (myEpoch !== epoch) return;
      c._lastUsageVerdict = null;               // only this answer counts
      await triggerUsageFetch({ force: true });
      if (myEpoch !== epoch) return;
      // Only an answer that came back and said "no numbers" counts as
      // evidence; a failed request (offline, timeout) says nothing.
      if (c._lastUsageVerdict === 'empty') setQuotaMode('none');
    }, 6000);
  }
  const QUOTA_KEYS = ['cts_5h_util', 'cts_7d_util', 'cts_ts_5h', 'cts_ts_7d'];

  // Forget every in-flight / backoff detail of the usage poller. Used when the
  // org it was talking to is no longer the one that matters.
  function softResetUsage() {
    epoch++;
    if (US.timer) { clearTimeout(US.timer); US.timer = null; }
    US.failures = 0; US.authFails = 0; US.lastTry = 0; US.lastOk = 0; US.startedAt = 0; US.rerun = false;
    window.CTS.probeInFlight = false;
  }

  // Full account switch (different org) or sign-out: drop everything that
  // belonged to the previous account, on screen and in storage, and start the
  // poller from a clean slate so it can never stay stuck in the old account's
  // failure/backoff state. newOrg is the org we are moving to (null on logout).
  function resetAccountState(newOrg) {
    const c = window.CTS;
    softResetUsage();
    reconcileTimers.forEach(clearTimeout); reconcileTimers = [];
    c.convFetchInFlight = false;
    c.convoListFetchInFlight = false;
    c.authHeaders       = {};
    c.fetchedUpfront    = false;
    c.sessionCostEst    = 0;
    c.sessionMsgCount   = 0;
    c.sessionSpeeds     = [];
    c.latencies         = [];
    c.stopReasonHistory = [];
    c.lastLatencyMs     = null;
    c.lastSpeedTps      = null;
    c.convoCacheMap     = {};
    c.cachedUntilTs     = null;
    c.isLimitHit        = false;
    c.quotaMode         = 'unknown';
    c._lastUsageVerdict = null;
    c.lastMsgQuotaDelta = null;
    c.preMessage5hUtil  = null;
    c._pendingSync      = false;
    c._stale            = false;
    c.current5hUtil     = 0;
    c.current7dUtil     = 0;
    c.known             = { '5h': false, '7d': false };
    c._blank            = false;
    c.targetTimestamps  = { '5h': null, '7d': null };
    c.activeResetTriggers = { '5h': false, '7d': false };
    c.cacheReady        = false;
    c.convoDateMap      = {};
    c.lastConvoListFetch = 0;
    QUOTA_KEYS.forEach(k => {
      try { sessionStorage.removeItem(k); } catch (_) {}
      try { localStorage.removeItem('cts_global_' + k.slice(4)); } catch (_) {}
    });
    try { localStorage.removeItem(PENDING_KEY); } catch (_) {}
    if (window.CTS_Quota && window.CTS_Quota.resetSnapshot) window.CTS_Quota.resetSnapshot();
    window.CTS_StorageSet({ cts_5h_util: null, cts_7d_util: null, cts_ts_5h: null, cts_ts_7d: null, cts_org_id: newOrg || null });
    if (window.ClaudeTrackerUI) {
      window.ClaudeTrackerUI.updateQuotaBars('5h', 0, null);
      window.ClaudeTrackerUI.updateQuotaBars('7d', 0, null);
    }
  }

  // Signed out: forget the org so nothing polls (and fails) against the old
  // account. The next /api/organizations/<id> request is then treated as a
  // fresh first capture for whoever signs in next.
  function onSignedOut() {
    const c = window.CTS;
    if (!c.orgId && !c._orgProvisional) return;
    resetAccountState(null);
    c.orgId = null;
    c._orgProvisional = false;
    c._restoredOrgId = null;
  }

  let lastStreamEndAt = 0;
  let reqInFlight     = 0;
  let reconcileTimers = [];

  // A re-sync is "owed" from the moment a chat request is sent until a usage
  // reading is confirmed AFTER that request has fully ended. Persisted so a
  // crashed/killed tab (common on low RAM) still reconciles on next load.
  try { if (localStorage.getItem(PENDING_KEY)) window.CTS._pendingSync = true; } catch (_) {}

  function markPending() {
    window.CTS._pendingSync = true;
    try { localStorage.setItem(PENDING_KEY, String(Date.now())); } catch (_) {}
  }

  function setStaleSafe(stale, reason) {
    try { if (window.CTS_Quota && window.CTS_Quota.setStale) window.CTS_Quota.setStale(stale, reason); } catch (_) {}
  }

  function markStale(reason) {
    const now = Date.now();
    // Don't flicker on one blip: only flag once the reading is genuinely old
    // (or we never had one, or we know we're offline).
    if (reason === 'offline' || !US.lastOk || now - US.lastOk > 15000) setStaleSafe(true, reason);
  }

  function armRetry(minMs) {
    if (US.timer) clearTimeout(US.timer);
    const base = US.authFails >= 3
      ? 60000
      : Math.min(60000, 1500 * Math.pow(2, Math.min(US.failures, 6)));
    const delay = Math.max(minMs || 0, base) * (0.8 + Math.random() * 0.4);
    US.timer = setTimeout(() => { US.timer = null; triggerUsageFetch({ force: true }); }, delay);
  }

  function scheduleReconcile() {
    reconcileTimers.forEach(clearTimeout);
    reconcileTimers = [500, 5000].map(ms => setTimeout(() => triggerUsageFetch({ force: true }), ms));
  }

  function beginRequest() {
    const c = window.CTS;
    reqInFlight++;
    markPending();
    c.preMessage5hUtil = c.current5hUtil;
    c._gotLimitEvent = false;
  }

  // Exactly once per request, whatever way it ended.
  function endRequest() {
    reqInFlight = Math.max(0, reqInFlight - 1);
    lastStreamEndAt = Date.now();
    scheduleReconcile();
  }

  function afterUsageSuccess() {
    const c = window.CTS;
    if (!c._pendingSync) return;
    const settled = reqInFlight === 0 && !c.isStreaming &&
                    (!lastStreamEndAt || Date.now() - lastStreamEndAt >= 3000);
    if (settled) {
      c._pendingSync = false;
      try { localStorage.removeItem(PENDING_KEY); } catch (_) {}
      // The stream never delivered its own message_limit event (cut off), so
      // derive this turn's quota cost from the confirmed before/after readings.
      if (c._deltaPending && c.preMessage5hUtil != null) {
        const d = c.current5hUtil - c.preMessage5hUtil;
        if (d >= 0) c.lastMsgQuotaDelta = d;
        c._deltaPending = false;
      }
    } else if (reqInFlight === 0 && !c.isStreaming) {
      // Too soon after the stream ended for the server count to be final.
      const wait = Math.max(500, 3200 - (Date.now() - lastStreamEndAt));
      setTimeout(() => triggerUsageFetch({ force: true }), wait);
    }
  }

  // ─── Stream Sniffer ──────────────────────────────────────────────────────

  function readWithStall(reader, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('cts-stall')), ms);
      reader.read().then(
        v => { clearTimeout(t); resolve(v); },
        e => { clearTimeout(t); reject(e); }
      );
    });
  }

  function sniffStream(response, t0) {
    const c = window.CTS;
    let reader;
    try {
      reader = response.clone().body.getReader();
    } catch (_) {
      // Could not tap the stream. The page's own copy is untouched; just make
      // sure the quota is reconciled afterwards.
      endRequest();
      return response;
    }
    const decoder = new TextDecoder();
    const STALL_MS = isSlowNet() ? 120000 : 90000;

    (async () => {
      let buf = '', first = true, streamT0 = null;
      let sawStart = false, sawStop = false, outcome = 'done', streamHadNumbers = false;
      c.streamOutputChars = 0;
      c.isStreaming       = true;

      function handleLine(raw) {
        const line = raw.trim();
        if (!line.startsWith('data:')) return;
        // Cheap pre-filter: skip JSON.parse for pings / block start/stop etc.
        if (!(line.includes('content_block_delta') || line.includes('message_start') ||
              line.includes('message_delta') || line.includes('_limit') ||
              line.includes('message_stop'))) return;
        let j;
        try { j = JSON.parse(line.slice(5).trim()); } catch (_) { return; }

        if (j.type === 'message_start' && j.message?.model) {
          const meta = window.CTS_Shared.getModelMeta(j.message.model);
          c.currentModelMeta       = meta;
          c.lastConfirmedModelMeta = meta;
          streamT0 = Date.now();
          sawStart = true;
          c.sessionMsgCount++;
          // Snapshot the 5h utilization as it stood right before this
          // message's usage is counted (message_limit computes the delta).
          c.preMessage5hUtil = c.current5hUtil;
        }

        if (j.type === 'content_block_delta' && j.delta?.text) {
          c.streamOutputChars += j.delta.text.length;
        }

        if (j.type === 'message_delta' && j.delta?.stop_reason) {
          c.stopReasonHistory.unshift(j.delta.stop_reason);
          if (c.stopReasonHistory.length > 20) c.stopReasonHistory.length = 20;
        }

        if (j.type === 'message_stop') sawStop = true;

        // Only the limit event itself: a reply that talks about limits is just text.
        if (/_limit$/.test(j.type || '') && applyLimits(window.CTS_Usage.fromLimits(j))) streamHadNumbers = true;
      }

      try {
        while (true) {
          let r;
          try {
            r = await readWithStall(reader, STALL_MS);
          } catch (e) {
            outcome = (e && e.message === 'cts-stall') ? 'stall' : 'error';
            break;
          }
          if (r.done) break;

          if (first) {
            const lat = Date.now() - t0;
            c.latencies.push(lat);
            // Real ring buffer: bounded memory, "average" reflects recent turns.
            if (c.latencies.length > 50) c.latencies.shift();
            c.lastLatencyMs = lat;
            first = false;
          }

          buf += decoder.decode(r.value, { stream: true });
          // Runaway-line guard: never let a malformed stream grow this unbounded.
          if (buf.length > 2000000) buf = buf.slice(-65536);

          let start = 0, nl;
          while ((nl = buf.indexOf('\n', start)) !== -1) {
            handleLine(buf.slice(start, nl));
            start = nl + 1;
          }
          buf = start ? buf.slice(start) : buf;
        }
      } catch (_) {
        outcome = 'error';
      } finally {
        c.isStreaming = false;
        // Stop reading → also stop the tee from buffering the rest of the
        // stream in memory on our behalf. (Cancelling one tee branch never
        // cancels the page's own branch.)
        if (outcome !== 'done') { try { reader.cancel().catch(() => {}); } catch (_) {} }

        const interrupted = outcome !== 'done' || (sawStart && !sawStop);
        c.lastStreamInterrupted = interrupted;
        // Cut off before the server's own quota event reached us: the usage
        // reading we confirm next must also yield this turn's delta.
        if (!c._gotLimitEvent) c._deltaPending = true;

        if (!interrupted && streamT0 && c.streamOutputChars > 0) {
          const secs = (Date.now() - streamT0) / 1000;
          if (secs > 0.2) c.lastSpeedTps = Math.round(Math.ceil(c.streamOutputChars / 4) / secs);
        }

        // Quota first: this is the thing that must never be lost. The server
        // counts a message even if our connection dropped mid-reply.
        endRequest();
        if (!interrupted && sawStart) judgeAfterReply(streamHadNumbers);

        // Optional extras run after, and are skipped when they'd only compete
        // with a struggling connection.
        if (!interrupted) {
          const lite = isLite();
          setTimeout(fetchConversationData, lite ? 4000 : 1500);
          setTimeout(fetchConversationList, lite ? 6000 : 2500);
        }
      }
    })();

    return response;
  }

  // ─── Usage Poller ─────────────────────────────────────────────────────────

  // Decide per window (usage-core.js choose), then show. -> whether anything was usable
  function show(windows, src) {
    const c = window.CTS, now = serverNow(), out = {};
    ['5h', '7d'].forEach(win => {
      const held = { known: c.known[win], util: (win === '5h' ? c.current5hUtil : c.current7dUtil) / 100, reset: c.targetTimestamps[win] };
      const r = window.CTS_Usage.choose(held, windows[win], src, now);
      if (r) out[win] = r;
    });
    window.CTS_Quota.syncQuotaUI(out);
  }

  // Limits that came with a reply (either stream) or with a refusal.
  function applyLimits(windows, fromTab) {
    if (!windows) return false;
    const c = window.CTS;
    c._gotLimitEvent = true;
    if (windows['5h']) c.isLimitHit = !!windows['5h'].over;
    setQuotaMode('live');
    show(windows, 'stream');
    if (fromTab) return true;
    if (c.preMessage5hUtil != null) {
      const delta = c.current5hUtil - c.preMessage5hUtil;
      c.lastMsgQuotaDelta = delta >= 0 ? delta : null;
    }
    c._deltaPending = true;            // /usage settles it, where it answers
    if (_bc && c.orgId) { try { _bc.postMessage({ org: c.orgId, at: Date.now(), windows }); } catch (_) {} }
    scheduleReconcile();
    return true;
  }

  // The newer interface's reply stream. Only small uncompressed frames are
  // looked at, and only for the limit windows (usage-core.js fromFrame).
  function tapTimeline(response) {
    if (!response.body || !/connect\+proto/i.test(response.headers.get('content-type') || '')) return;
    const reader = response.clone().body.getReader();
    const split = window.CTS_Usage.frames();
    const myEpoch = epoch;
    (async () => {
      try {
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          if (myEpoch !== epoch) { reader.cancel().catch(() => {}); break; }
          split.push(r.value).forEach(p => { try { applyLimits(window.CTS_Usage.fromFrame(p)); } catch (_) {} });
        }
      } catch (_) {}
    })();
  }

  // A message refused at the limit answers with a small error that carries the same windows.
  function readRefusal(response) {
    try {
      if (Number(response.headers.get('content-length') || 0) > 200000) return;
      response.clone().text().then(t => applyLimits(window.CTS_Usage.fromLimits(t)), () => {});
    } catch (_) {}
  }

  function applyUsage(data) {
    const c = window.CTS;
    const { blank, windows } = window.CTS_Usage.fromUsage(data);
    c._lastUsageVerdict = blank ? 'empty' : 'numbers';
    if (!blank) {
      setQuotaMode('live');
      c.isLimitHit = !!(windows['5h'] && windows['5h'].util >= 1);
      // The weekly window has a number and the 5-hour one has none: no session is open, which is 0%.
      if (!windows['5h'] && !isOpen('5h')) windows['5h'] = { util: 0, reset: null };
      show(windows, 'usage');
      return;
    }
    // Free plan: this answer says nothing. Keep what the replies told us.
    // A bare 0 counts only for an account we know nothing about.
    const fresh = {};
    ['5h', '7d'].forEach(win => { if (windows[win] && !c.known[win]) fresh[win] = windows[win]; });
    c.dataReady = true;
    c._blank = true;
    if (Object.keys(fresh).length) { show(fresh, 'usage'); return; }
    c.cacheReady = false;                 // nothing newer exists, so what is shown is not "stale"
    if (window.CTS_Quota.applyUnavailable) window.CTS_Quota.applyUnavailable();
    if (window.ClaudeTrackerUI) window.ClaudeTrackerUI.markReady();
  }

  async function triggerUsageFetch(opts) {
    const force = !!(opts && typeof opts === 'object' && opts.force);
    const c = window.CTS;
    if (!c.orgId) return false;
    const now = Date.now();

    if (c.probeInFlight) {
      // Watchdog: a request can never legitimately outlive its own timeout.
      if (now - US.startedAt > timeoutMs(12000) + 5000) {
        c.probeInFlight = false;
      } else {
        if (force) US.rerun = true;
        return false;
      }
    }

    if (!force) {
      if (now - US.lastTry < 1500) return false;
      // While failing, the backoff timer owns retries — don't pile on.
      if (US.failures > 0) return false;
      // Healthy: poll gently. Usage only moves when a message is sent (each
      // one triggers its own forced reconcile) or from another device, so a
      // background poll every 30 s (60 s on slow / low-end setups) is plenty.
      // It used to be every 5 s in every open tab.
      const every = c.quotaMode === 'none' ? NONE_POLL_MS : (isLite() ? 60000 : 30000);
      if (US.lastOk && now - US.lastOk < every) return false;
    }

    if (isOffline()) {
      markStale('offline');
      // One quiet slow retry timer; the 'online' event wakes us instantly.
      if (!US.timer) { US.failures = Math.max(US.failures, 3); armRetry(); }
      return false;
    }

    c.probeInFlight = true;
    US.startedAt = US.lastTry = now;
    const myEpoch = epoch;
    let r;
    try {
      r = await getJSON(`https://claude.ai/api/organizations/${c.orgId}/usage`, 12000);
    } catch (_) { r = { ok: false, status: 0 }; }
    // The account changed while this request was out: its result (or its 401)
    // belongs to the previous account. The reset already cleaned up and a fresh
    // fetch for the new account is scheduled, so touch nothing here.
    if (myEpoch !== epoch) return false;
    c.probeInFlight = false;

    let ok = false;
    if (r.ok && r.data) {
      try { applyUsage(r.data); ok = true; } catch (_) { ok = false; }
      if (ok && c._lastUsageVerdict === 'numbers') shareReading(r.data);
    }

    if (ok) {
      US.failures = 0;
      US.authFails = 0;
      US.lastOk = Date.now();
      c._lastUsageOkAt = US.lastOk;
      if (US.timer) { clearTimeout(US.timer); US.timer = null; }
      setStaleSafe(false);
      afterUsageSuccess();
    } else if (r.status === 404 || (r.status === 403 && c.quotaMode !== 'live' && (c._lastUsageVerdict === 'empty' || c._lastUsageVerdict === 'denied'))) {
      // The endpoint is not offered to this account (or refuses it while the
      // rest of the API works). That is an answer, not an outage: no backoff
      // storm, no stale marker, just the slow "not shared" poll.
      c._lastUsageVerdict = 'empty';
      US.failures = 0;
      US.lastOk = Date.now();
      if (c.quotaMode === 'unknown' && r.status === 404) setQuotaMode('none');
    } else {
      if (r.status === 403) c._lastUsageVerdict = c._lastUsageVerdict || 'denied';
      US.failures++;
      if (r.status === 401 || r.status === 403) US.authFails++; else US.authFails = 0;
      markStale(r.status ? 'http' : 'net');
      armRetry(r.retryAfter || 0);
    }

    if (US.rerun) {
      US.rerun = false;
      setTimeout(() => triggerUsageFetch({ force: true }), ok ? 300 : 1000);
    }
    return ok;
  }

  // ─── One reading for every tab ───────────────────────────────────────────
  // Every open claude.ai tab used to poll /usage on its own. A fresh reading
  // is now broadcast to the other tabs of the same account, which apply it
  // and count it as their own poll, so N open tabs cost about one tab's
  // requests. (BroadcastChannel is same-origin only: claude.ai tabs.)
  let _bc = null;
  try { _bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cts-usage-v1') : null; } catch (_) { _bc = null; }
  function shareReading(data) {
    if (!_bc || !window.CTS.orgId) return;
    try { _bc.postMessage({ org: window.CTS.orgId, at: Date.now(), five_hour: data.five_hour || null, seven_day: data.seven_day || null }); } catch (_) {}
  }
  if (_bc) _bc.onmessage = ev => {
    try {
      const m = ev && ev.data, c = window.CTS;
      if (!m || !c.orgId || m.org !== c.orgId || typeof m.at !== 'number' || Date.now() - m.at > 15000) return;
      if (m.windows) { applyLimits(m.windows, true); return; }   // limits from a reply in another tab
      if (c.probeInFlight) return;                       // our own answer is on its way
      applyUsage({ five_hour: m.five_hour, seven_day: m.seven_day });
      US.failures = 0; US.lastOk = Date.now(); c._lastUsageOkAt = US.lastOk;
      setStaleSafe(false);
      afterUsageSuccess();
    } catch (_) {}
  };

  // ─── Wake-up hooks: retry the instant conditions improve ─────────────────

  window.addEventListener('online', () => {
    US.failures = 0;
    triggerUsageFetch({ force: true });
  });
  window.addEventListener('offline', () => markStale('offline'));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (window.CTS.orgId && (US.failures > 0 || !US.lastOk || Date.now() - US.lastOk > 30000)) {
      triggerUsageFetch({ force: true });
    }
  });

  try {
    if (navigator.connection && navigator.connection.addEventListener) {
      let _connT = null;
      navigator.connection.addEventListener('change', () => {
        clearTimeout(_connT);
        _connT = setTimeout(() => {
          if (US.failures > 0 || !US.lastOk) { US.failures = 0; triggerUsageFetch({ force: true }); }
        }, 800);
      });
    }
  } catch (_) {}

  // ─── Conversation Fetcher ─────────────────────────────────────────────────

  const _convFetchedAt = {};

  async function fetchConversationData() {
    const c = window.CTS;
    if (!c.orgId || c.convFetchInFlight || isOffline()) return;
    const cid = getConvoId();
    if (!cid) return;
    const lite = isLite();
    // Optional extra: never compete with a quota sync that is struggling, and
    // on weak setups don't re-download a big conversation every few seconds.
    if (lite && US.failures > 0) return;
    if (lite && Date.now() - (_convFetchedAt[cid] || 0) < 15000) return;

    c.convFetchInFlight = true;
    const myEpoch = epoch;
    try {
      _convFetchedAt[cid] = Date.now();
      const r = await getJSON(
        `https://claude.ai/api/organizations/${c.orgId}/chat_conversations/${cid}?tree=True&rendering_mode=raw`,
        20000,
        lite ? 4000000 : 0
      );
      if (r.ok && r.data && myEpoch === epoch) {
        window.CTS_Content.applyAnalysis(window.CTS_Shared.analyseConversation(r.data), cid);
        if (window.CTS_Hooks) window.CTS_Hooks.emit('convraw', r.data, cid);
      }
    } catch (_) {}
    finally { c.convFetchInFlight = false; }
  }

  // ─── Conversation List Fetcher ──────────────────────────────────────────
  // Powers the sidebar "created on" date badges. Purely cosmetic, so it is
  // skipped when offline / hidden, and rare on slow or low-memory setups.

  async function fetchConversationList() {
    const c = window.CTS;
    if (!c.orgId || c.convoListFetchInFlight || isOffline() || document.hidden) return;
    if (isLite() && Date.now() - (c.lastConvoListFetch || 0) < 300000) return;
    if (US.failures > 0) return;
    c.convoListFetchInFlight = true;
    const myEpoch = epoch;
    try {
      const r = await getJSON(`https://claude.ai/api/organizations/${c.orgId}/chat_conversations`, 20000, isLite() ? 4000000 : 0);
      if (!r.ok || myEpoch !== epoch) return;
      const data = r.data;
      if (Array.isArray(data)) {
        const map = {};
        data.forEach(x => {
          const ts = x && (x.created_at || x.updated_at);
          if (x && x.uuid && ts) map[x.uuid] = ts;
        });
        c.convoDateMap = map;
        c.lastConvoListFetch = Date.now();
        if (window.CTS_Content && window.CTS_Content.injectSidebarDates) {
          window.CTS_Content.injectSidebarDates();
        }
      }
    } catch (_) {}
    finally { c.convoListFetchInFlight = false; }
  }

  // ─── Fetch Hook ──────────────────────────────────────────────────────────

  function adoptHeaders(resource, options) {
    let h = headersToObject(options && options.headers);
    if (!Object.keys(h).length && resource && typeof resource === 'object') h = headersToObject(resource.headers);
    if (Object.keys(h).length) window.CTS.authHeaders = h;
  }

  // claude.ai's own note of the organization in use.
  function activeOrg() {
    try { const m = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([a-f0-9-]{36})/i); return m ? m[1] : null; } catch (_) { return null; }
  }

  function captureOrg(url, resource, options) {
    const c = window.CTS;
    const m = url.match(/\/api\/organizations\/([a-f0-9\-]{36})/i);
    if (!m) return;

    // A provisional orgId (restored from storage so we can fetch usage before
    // claude.ai's own first request) counts as "not captured yet".
    const wasProvisional = !!c._orgProvisional;
    const isFirstCapture = !c.orgId || wasProvisional;
    const orgChanged     = !isFirstCapture && c.orgId !== m[1];

    // An account can belong to several organizations, and the page asks about
    // all of them. Only the one being chatted in is ours: any other request
    // used to look like an account switch and wiped the numbers.
    if (isFirstCapture || orgChanged) {
      const active = activeOrg();
      const chatting = /\/chat_conversations|\/completion/.test(url);
      if (active ? m[1] !== active && !chatting : orgChanged && !chatting) return;
    }

    // Signed in as someone else without a page reload: wipe the old account's
    // numbers, headers, timers and backoff state in one go.
    if (orgChanged) resetAccountState(m[1]);

    if (isFirstCapture || orgChanged) {
      // The provisional org came from storage and belonged to a different
      // account: anything still in flight for it is meaningless now.
      if (wasProvisional && c.orgId && c.orgId !== m[1]) softResetUsage();
      c.orgId = m[1];
      c._orgProvisional = false;
      if (orgChanged && window.CTS_Quota && window.CTS_Quota.recall) window.CTS_Quota.recall(c.orgId);
      if (wasProvisional) { US.failures = 0; US.authFails = 0; }
      // The UI usually appears before the org id is known, and the chat-list
      // fetch it starts then silently no-ops: sidebar dates used to wait for
      // the 60 s timer. Fetch once now that we can.
      setTimeout(() => { if (!window.CTS.lastConvoListFetch) fetchConversationList(); }, 1200);
    }

    if (!Object.keys(c.authHeaders).length) {
      adoptHeaders(resource, options);
    } else if (US.authFails > 0) {
      // We have been getting 401/403s, so the headers we captured earlier may
      // belong to a session that no longer exists (signed out and back in as
      // the same account, expired session, ...). The page's own request is
      // the freshest example of what works: adopt it and retry right away.
      adoptHeaders(resource, options);
      const now = Date.now();
      if (now - lastWakeAt > 10000) {
        lastWakeAt = now;
        US.failures = 0; US.authFails = 0;
        if (US.timer) { clearTimeout(US.timer); US.timer = null; }
        setTimeout(() => triggerUsageFetch({ force: true }), 400);
      }
    }
    if (!c.fetchedUpfront && c.orgId) {
      c.fetchedUpfront = true;
      setTimeout(() => triggerUsageFetch({ force: true }), 600);
    }

    // The 5h/7d numbers on screen may have been painted speculatively from
    // storage before we knew which account this tab belongs to. If that
    // snapshot belonged to a different account, drop it.
    if (isFirstCapture) {
      (c._storageReady || Promise.resolve()).then(() => {
        const restoredOrgId = c._restoredOrgId;
        if (restoredOrgId && restoredOrgId !== c.orgId) {
          c._restoredOrgId = null;
          c.current5hUtil = 0;
          c.current7dUtil = 0;
          c.targetTimestamps = { '5h': null, '7d': null };
          c.known = { '5h': false, '7d': false };
          c.isLimitHit = false;
          c.quotaMode = 'unknown';
          c.cacheReady = false;
          QUOTA_KEYS.forEach(k => {
            try { sessionStorage.removeItem(k); } catch (_) {}
            try { localStorage.removeItem('cts_global_' + k.slice(4)); } catch (_) {}
          });
          // Without this the quota writer thinks the (about to be re-fetched)
          // numbers are unchanged and never overwrites the zeros left here.
          if (window.CTS_Quota && window.CTS_Quota.resetSnapshot) window.CTS_Quota.resetSnapshot();
          window.CTS_StorageSet({
            cts_5h_util: null, cts_7d_util: null,
            cts_ts_5h: null, cts_ts_7d: null,
            cts_org_id: c.orgId,
          });
          if (window.ClaudeTrackerUI) {
            window.ClaudeTrackerUI.updateQuotaBars('5h', 0, null);
            window.ClaudeTrackerUI.updateQuotaBars('7d', 0, null);
          }
          if (window.CTS_Quota && window.CTS_Quota.recall) window.CTS_Quota.recall(c.orgId);
          triggerUsageFetch({ force: true });
        }
      });
    }
  }

  function initNetworkInterceptor() {
    // Preserve the raw fetch before any hook
    if (!window.__originalFetch) window.__originalFetch = window.fetch;
    const originalFetch = window.__originalFetch;

    window.fetch = async function (resource, options) {
      const args = arguments;
      let isCompletion = false, isAction = false, isTimeline = false;
      let url = '';

      // All instrumentation is best-effort: nothing in here may ever stop the
      // page's own request from being sent.
      try {
        url = (typeof resource === 'string') ? resource : (resource && resource.url) || String(resource || '');

        if (url.includes('/api/organizations/')) captureOrg(url, resource, options);

        // Signing out: stop polling the old account right away.
        if (/\/api\/auth\/logout|\/logout(\?|$)/.test(url)) {
          const lm = String((options && options.method) || (resource && resource.method) || 'GET').toUpperCase();
          if (lm !== 'GET') onSignedOut();
        }

        // Sending in the newer interface: the reply (and the limits) arrive on a separate stream.
        if (/\/claudeai-rpc\/.*\/PerformAction/.test(url)) { isAction = true; beginRequest(); }
        isTimeline = /\/claudeai-rpc\/.*\/StreamTimeline/.test(url);

        // .../completion, and .../retry_completion for "Try again"
        if (/\/(retry_)?completion(\?|$)/.test(url)) {
          const method = String((options && options.method) || (resource && resource.method) || 'GET').toUpperCase();
          if (method !== 'GET') {
            isCompletion = true;
            const cm = url.match(/\/chat_conversations\/([a-f0-9\-]{36})\/(?:retry_)?completion/i);
            if (cm) window.CTS.convoId = cm[1];
            try {
              const body = options && typeof options.body === 'string' ? options.body : null;
              const b = body ? JSON.parse(body) : null;
              if (b && b.model) window.CTS.currentModelMeta = window.CTS_Shared.getModelMeta(b.model);
            } catch (_) {}
            beginRequest();
          }
        }
      } catch (_) {}

      const t0 = Date.now();
      let response;
      try {
        response = await originalFetch.apply(this, args);
      } catch (err) {
        // Network failure on the chat request. The server may or may not have
        // processed it; reconcile either way, then let the page see the error.
        if (isCompletion || isAction) endRequest();
        throw err;
      }

      if (isTimeline && response.ok) { try { tapTimeline(response); } catch (_) {} return response; }
      if (isAction) { endRequest(); if (!response.ok) readRefusal(response); return response; }
      if (!isCompletion) return response;

      try {
        // Rate-limit / server error / bodiless: nothing to tap, but the quota
        // may have changed (or just hit the cap) — re-sync from the source.
        if (!response.ok || !response.body) {
          endRequest();
          readRefusal(response);
          return response;
        }
        return sniffStream(response, t0);
      } catch (_) {
        return response;
      }
    };
  }

  // Self-install on parse
  initNetworkInterceptor();

  // Backstop for sign-outs that never show up as a fetch (a plain navigation to
  // the login page): holding on to the old org there only produces 401s.
  setInterval(() => {
    try {
      if (/^\/(login|logout)(\/|$)/.test(location.pathname)) onSignedOut();
    } catch (_) {}
  }, 2000);

  // A previous tab died mid-request (crash / OOM / closed) or a sync never
  // finished: pay that debt as soon as we can, without waiting for a poll.
  if (window.CTS._pendingSync) {
    [1500, 6000, 20000].forEach(ms => setTimeout(() => {
      if (window.CTS._pendingSync) triggerUsageFetch({ force: true });
    }, ms));
  }

  // ─── Exports ─────────────────────────────────────────────────────────────

  window.CTS_Network = {
    triggerUsageFetch,
    fetchConversationData,
    fetchConversationList,
    getConvoId,
    isLite,
    resetAccountState,
  };

})();
