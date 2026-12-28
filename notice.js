/**
 * "Claude isn't sharing usage" note (ISOLATED). network.js (MAIN) writes
 * cts_quota_none when a reply finished and neither the stream nor /usage
 * carried a number. The bars already show dashes; this says why, once, in a
 * calm moment, at most once a week per account.
 *
 * - (no exports)
 *
 * @requires safe.js, ui-kit.js
 */

(function () {
  'use strict';

  const Safe = window.CTS_Safe, UI = window.CTS_UI;
  const TOLD_KEY = 'cts_quota_none_told', WEEK = 7 * 864e5;
  let pending = false;

  const get = keys => new Promise(res => {
    const ran = Safe.chromeCall('notice', () => { chrome.storage.local.get(keys, v => { void chrome.runtime.lastError; res(v || {}); }); return true; });
    if (ran !== true) res({});
  });

  async function maybeTell() {
    const s = await get(['cts_quota_none', TOLD_KEY]);
    const qn = s.cts_quota_none, told = s[TOLD_KEY] || {};
    pending = false;
    if (!qn || !qn.org || (told[qn.org] && Date.now() - told[qn.org] < WEEK)) return;
    pending = true;
    if (document.visibilityState !== 'visible' || !UI.isCalm() || UI.toastVisible()) return;
    const text = UI.T('vm_unavailToast');
    const shown = UI.toast({
      text: text !== 'vm_unavailToast' ? text : 'Claude isn\u2019t sending usage numbers for this account right now, so TokenLens can\u2019t show your 5-hour and 7-day limits (that\u2019s why they show a dash, not 0%). Everything else works, and the numbers come back on their own.',
      timeoutMs: 20000,
    });
    if (!shown) return;
    pending = false;
    told[qn.org] = Date.now();
    Safe.chromeCall('notice', () => chrome.storage.local.set({ [TOLD_KEY]: told }));
  }

  Safe.chromeCall('notice', () => chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.cts_quota_none && ch.cts_quota_none.newValue) Safe.run('notice', maybeTell);
  }));
  setInterval(() => { if (pending) Safe.run('notice', maybeTell); }, 5000);
  setTimeout(() => Safe.run('notice', maybeTell), 8000);
})();
