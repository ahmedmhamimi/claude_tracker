/**
 * Single mutable runtime state object (window.CTS) for the entire extension.
 * - CTS: object — all shared runtime state; mutated in-place by all modules
 *
 * Fields:
 *   orgId              string|null     — detected organisation UUID
 *   convoId            string|null     — active conversation UUID
 *   authHeaders        object          — captured auth headers for API calls
 *   fetchedUpfront     boolean         — whether initial usage fetch has fired
 *   targetTimestamps   object          — {5h, 7d} reset Unix timestamps
 *   activeResetTriggers object         — {5h, 7d} debounce flags for reset polls
 *   current5hUtil      number          — latest 5h utilization % (0–100)
 *   current7dUtil      number          — latest 7d utilization % (0–100)
 *   known              object          — {5h, 7d}: whether that window's number is a real one (see usage-core.js); if not, a dash is shown
 *   isLimitHit         boolean         — whether the 5h limit has been reached
 *   dataReady          boolean         — whether a real usage reading has landed (until then the bars show a loading state, not 0%)
 *   preMessage5hUtil   number|null     — 5h util % captured at message_start, before this turn's usage lands
 *   lastMsgQuotaDelta  number|null     — percentage points of the 5h window consumed by the last message
 *   UIInjected         boolean         — whether DOM components have been injected
 *   coreUIInjected     boolean         — whether one-time UI init (CSS/observers/badge) has run; never reset, unlike UIInjected
 *   isStreaming        boolean         — whether a response stream is active
 *   probeInFlight      boolean         — whether a usage probe request is pending
 *   convFetchInFlight  boolean         — whether a conversation fetch is pending
 *   currentModelMeta   object|null     — meta for the model currently in use
 *   lastConfirmedModelMeta object|null — meta confirmed from SSE message_start
 *   streamOutputChars  number          — char count of current stream output
 *   cachedUntilTs      number|null     — timestamp until which prompt cache is valid
 *   sessionCostEst     number          — accumulated USD cost estimate this session
 *   lastActivityTime   number          — epoch ms of last user interaction
 *   inactivityArmed    boolean         — debounce flag for inactivity fetch
 *   sessionMsgCount    number          — assistant response count this session
 *   latencies          number[]        — TTFT ring buffer
 *   sessionSpeeds      number[]        — t/s readings this session
 *   stopReasonHistory  string[]        — stop_reason values, newest first
 *   lastLatencyMs      number|null     — TTFT of last response
 *   lastSpeedTps       number|null     — t/s of last response
 *   convoCacheMap      object          — convoId → cache tracking state
 *   sessionConvTokens  number          — total token count from last conversation fetch
 *   convoDateMap       object          — convo UUID → created_at ISO string, for sidebar date badges
 *   convoListFetchInFlight boolean     — whether a chat_conversations list fetch is pending
 *   lastConvoListFetch number          — epoch ms of last successful conversation-list fetch
 */

(function (root) {
  'use strict';

  if (root.CTS) return; // already initialised (guard against double-injection)

root.CTS = {
  // Identity & auth
  orgId:               null,
  convoId:             null,
  authHeaders:         {},
  fetchedUpfront:      false,

  // Quota windows
  targetTimestamps:    { '5h': null, '7d': null },
  activeResetTriggers: { '5h': false, '7d': false },
  current5hUtil:       0,
  current7dUtil:       0,
  known:               { '5h': false, '7d': false },   // has anyone told us this window's number? false = show a dash, never 0%
  isLimitHit:          false,
  quotaMode:           'unknown',   // 'unknown' | 'live' | 'none' (see network.js setQuotaMode)
  dataReady:           false, // true once a real usage reading (not a default 0) has landed
  cacheReady:          false, // true when an unexpired snapshot from a previous load is on screen (shown, marked stale, until a live reading lands)
  preMessage5hUtil:    null,  // 5h util % snapshotted at message_start, for per-turn delta
  lastMsgQuotaDelta:   null,  // percentage points of the 5h window used by the last message

  // UI state
  UIInjected:          false,
  coreUIInjected:      false,

  // Streaming state
  isStreaming:         false,
  probeInFlight:       false,
  convFetchInFlight:   false,
  streamOutputChars:   0,

  // Model tracking
  currentModelMeta:       null,
  lastConfirmedModelMeta: null,

  // Cache state
  cachedUntilTs:       null,
  convoCacheMap:       {},

  // Session accumulation
  sessionCostEst:      0,
  sessionMsgCount:     0,
  sessionSpeeds:       [],
  latencies:           [],
  stopReasonHistory:   [],
  lastLatencyMs:       null,
  lastSpeedTps:        null,
  lastActivityTime:    Date.now(),
 inactivityArmed:     false,

 // Analysis scratch
 sessionConvTokens:   0,

 // Composer stats row: set when inserting it next to the composer would
 // disturb claude.ai's layout. Until this timestamp passes, a missing
 // #ct-row is expected (not something to retry every tick).
 rowBlockedUntil:         0,

 // Sidebar chat-date badges
 convoDateMap:            {},
 convoListFetchInFlight:  false,
 lastConvoListFetch:      0,
};

// Restore last-known-good 5h/7d utilization so page refreshes (or any fresh
// document load — new tab, full navigation, reload) don't flash/settle on 0%
// while waiting on the chrome.storage.local round trip below, which has to
// hop through bridge.js (ISOLATED world) and is not guaranteed to resolve
// before the first paint. sessionStorage is synchronous and same-tab, so it
// covers that gap immediately; the chrome.storage restore further down
// still wins moments later once it resolves (it also works across new tabs,
// which sessionStorage does not).
//
// 5h previously had no such fast-path at all — only 7d did — so a slow
// bridge round trip would leave the 5h bar sitting at 0% (the field's
// default) for however long that took, while 7d stayed correct throughout.
// That asymmetry is what made the 5h "usage limit" appear to reset to zero
// intermittently on fresh loads.
// Guard the synchronous fast-path against a reset window that has already
// rolled over since this snapshot was written (e.g. the tab was opened long
// after the 5h/7d window reset). Without this check we'd paint last window's
// stale percentage instantly and correctly, then have nothing ever correct
// it: the chrome.storage.local restore below already guards its own copy of
// this same data (see fiveHExpired/sevenDExpired there), but it runs after
// this block and only ever *skips* overwriting — it never rolls back what
// this block already painted. So both copies need the same expiry check.
try {
  const _5hTs = parseInt(sessionStorage.getItem('cts_ts_5h') || localStorage.getItem('cts_global_ts_5h'), 10);
  const _5hExpired = !isNaN(_5hTs) && _5hTs <= Math.floor(Date.now() / 1000);
  if (!_5hExpired) {
    const _5h = sessionStorage.getItem('cts_5h_util') || localStorage.getItem('cts_global_5h_util');
    if (_5h > 0 || (_5h !== null && !isNaN(_5hTs))) { root.CTS.current5hUtil = parseInt(_5h, 10) || 0; root.CTS.known['5h'] = root.CTS.cacheReady = true; }
  }
} catch (_) {}
try {
  const _7dTs = parseInt(sessionStorage.getItem('cts_ts_7d') || localStorage.getItem('cts_global_ts_7d'), 10);
  const _7dExpired = !isNaN(_7dTs) && _7dTs <= Math.floor(Date.now() / 1000);
  if (!_7dExpired) {
    const _7d = sessionStorage.getItem('cts_7d_util') || localStorage.getItem('cts_global_7d_util');
    if (_7d > 0 || (_7d !== null && !isNaN(_7dTs))) { root.CTS.current7dUtil = parseInt(_7d, 10) || 0; root.CTS.known['7d'] = root.CTS.cacheReady = true; }
  }
} catch (_) {}

// A stuck isLimitHit (see quota.js's syncQuotaUI — it forces the 5h bar to
// 100% whenever this is true) must never survive a fresh document load.
// It's meant to be transient, cleared once the 5h window's reset timer
// fires while the tab is open (quota.js's _tickResetTimers) — but that path
// depends on the tab staying open and the timestamp being correct. Starting
// every fresh load with it false guarantees a stuck flag can't persist
// beyond a reload, independent of whether the timer path ever ran.
root.CTS.isLimitHit = false;

// Restore quota utilization and reset timestamps from chrome.storage.local so
// navigating to a new chat doesn't flash 0% bars while waiting for the first fetch.
//
// bridge.js (ISOLATED world) performs the actual chrome.storage.local.get and
// stamps the result onto document.documentElement.dataset.ctsstorage as JSON.
// We poll for that attribute here rather than calling chrome.storage directly,
// because content scripts running in the MAIN world have no chrome.* access.
// _storageReady resolves once the restore is complete (or on timeout).
root.CTS._storageRestored = false;
root.CTS._storageReady = new Promise(resolve => {
  const POLL_INTERVAL = 30;  // ms
  const POLL_TIMEOUT  = 3000; // ms — give up after this and resolve with whatever we have
  const start = Date.now();

  function tryRead() {
    const raw = document.documentElement.dataset.ctsstorage;
    if (raw !== undefined) {
      try {
        const items  = JSON.parse(raw);
        const nowSec = Math.floor(Date.now() / 1000);

        // A restored reset timestamp already in the past means that window
        // rolled over while this tab was closed/idle. Trusting the paired
        // utilization % in that case paints a stale number (e.g. a 100%
        // snapshot from the window that just expired) with nothing to
        // correct it: the API won't supply a fresh resets_at for the new
        // window until the next message anchors it, so the countdown has
        // no real target and gets stuck on "refreshing…" indefinitely.
        // Treat an expired snapshot as fully stale — drop both the % and
        // the timestamp — so current5hUtil/targetTimestamps stay at their
        // fresh defaults (0 / null) until triggerUsageFetch() or the next
        // SSE event supplies honest data for the new window.
        const fiveHExpired  = items.cts_ts_5h != null && items.cts_ts_5h <= nowSec;
        const sevenDExpired = items.cts_ts_7d != null && items.cts_ts_7d <= nowSec;

        if (!fiveHExpired) {
          // A bare 0 with no reset time is what 6.4 wrote over good numbers: not a reading.
          if (items.cts_5h_util > 0 || (items.cts_5h_util === 0 && items.cts_ts_5h != null)) { root.CTS.current5hUtil = items.cts_5h_util; root.CTS.known['5h'] = root.CTS.cacheReady = true; }
          if (items.cts_ts_5h  != null) root.CTS.targetTimestamps['5h'] = items.cts_ts_5h;
        } else root.CTS.known['5h'] = true;   // that window ended and nothing has been used since: a real 0%
        // bridge wins over sessionStorage for 7d since it survives new tabs
        if (!sevenDExpired) {
          if (items.cts_7d_util > 0 || (items.cts_7d_util === 0 && items.cts_ts_7d != null)) { root.CTS.current7dUtil = items.cts_7d_util; root.CTS.known['7d'] = root.CTS.cacheReady = true; }
          if (items.cts_ts_7d  != null) root.CTS.targetTimestamps['7d'] = items.cts_ts_7d;
        } else root.CTS.known['7d'] = true;

        // Remember which account this cached snapshot belongs to. It was
        // painted speculatively (to avoid a 0% flash) before we know which
        // account is actually signed in on this load — network.js compares
        // this against the freshly-detected orgId the moment it's known,
        // and clears the cache if they don't match (e.g. a fresh account
        // with its own limits, logged in after a different account had
        // already cached its usage here).
        root.CTS._restoredOrgId = items.cts_org_id || null;

        // This account was seen not sharing usage numbers: start in that state
        // (dashes, not a fake 0%) until a real number proves otherwise.
        const qn = items.cts_quota_none;
        if (qn && qn.org && qn.org === items.cts_org_id && root.CTS.quotaMode === 'unknown') {
          root.CTS.quotaMode = 'none';
          root.CTS.dataReady = true;
        }

        // On a weak connection claude.ai's own first /api/organizations/ call
        // can take a long time (or never land), and until it does we can't
        // ask for usage at all. Use the remembered org id provisionally so the
        // very first usage request goes out immediately. network.js replaces
        // it the moment the real one is seen, and discards cached numbers if
        // it turns out to be a different account.
        if (!root.CTS.orgId && items.cts_org_id) {
          root.CTS.orgId = items.cts_org_id;
          root.CTS._orgProvisional = true;
        }
        setTimeout(() => {
          if (root.CTS.orgId && root.CTS_Network) root.CTS_Network.triggerUsageFetch({ force: true });
        }, 0);

        // Both caches (this one and the sessionStorage fast-path above) agree
        // the restored snapshot is stale, so the bars are sitting at their
        // fresh defaults (0%) rather than a real confirmed number. Ask for
        // the truth directly instead of waiting on the indirect retry chain
        // in content.js's tryInjectUI (which only fires once a sidebar
        // exists and only checks current5hUtil === 0, not "we know this is
        // stale"), or on orgId being captured from some unrelated fetch.
        if ((fiveHExpired || sevenDExpired) && root.CTS.orgId && root.CTS_Network) {
          root.CTS_Network.triggerUsageFetch({ force: true });
        }
      } catch (_) {}
      root.CTS._storageRestored = true;
      resolve();
    } else if (Date.now() - start < POLL_TIMEOUT) {
      setTimeout(tryRead, POLL_INTERVAL);
    } else {
      // Bridge didn't respond in time — resolve so the rest of the extension
      // doesn't stall. Bars will populate once the first SSE event arrives.
      root.CTS._storageRestored = true;
      resolve();
    }
  }
  tryRead();
});

// ── storage write helper ────────────────────────────────────────────────
// MAIN world cannot call chrome.storage.local.set directly. Dispatch a
// CustomEvent that bridge.js (ISOLATED world) intercepts and forwards.
// Usage: window.CTS_StorageSet({ cts_5h_util: 42, ... })
root.CTS_StorageSet = function (items) {
  document.dispatchEvent(new CustomEvent('cts:storage:set', { detail: items }));
};

// True when #ct-row is absent AND we are not deliberately holding off on it.
root.CTS_RowMissing = function () {
  return !document.getElementById('ct-row') && Date.now() >= (root.CTS.rowBlockedUntil || 0);
};

})(window);
