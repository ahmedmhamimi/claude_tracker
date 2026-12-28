/**
 * Vamimi Audience in TokenLens: the parts the claude.ai card (audience.js) and
 * the toolbar popup (popup.js) share. Pure: no DOM, no chrome.* access.
 *
 * Vamimi Audience (https://www.vamimi.com/audience, by the maker of TokenLens)
 * is a QR code and a link that build an email list. The page opens with the
 * person's own sheet already drawn from ?for=<name>&get=<what people get>.
 *
 * WHO IT TALKS TO: everyone who makes things, never one trade. Each pitch is a
 * question many Claude users can say yes to. Anything as narrow as "do you
 * exhibit at trade shows?" tells nearly everyone the line is not for them.
 *
 * HOW OFTEN: one pitch for two days of use, five quiet days, then the next one.
 * Something new about once a week is worth a glance; the same line every day is not.
 *
 * RULES (Chrome Web Store ads and Limited Use policies, plus our own):
 *   - Never pick a pitch from chats, usage or anything about the person: the
 *     order is the same for everyone.
 *   - It always says who makes it. "Not now" gives a month of quiet, "Don't show
 *     these again" is for good, and both hold in the page and in the popup.
 *   - Never open by itself, and nothing typed leaves the browser until they press the button.
 *
 * Stored record, cts_aud: { off, i, days: [..], restUntil, hushUntil, name, perk }
 *
 * - CTS_Audience.PITCHES -> [{id, q, title, name, perk}]: English; audience.js / popup.js look up aud_<id>_q ...
 * - CTS_Audience.current(rec) -> pitch
 * - CTS_Audience.url(place, pitchId, name?, perk?) -> string
 * - CTS_Audience.step(rec, usedDays, today, now) -> {show, rec, changed}: may the line show today? Records the day.
 * - CTS_Audience.after(rec, 'opened' | 'later' | 'never', now) -> rec: what an answer does to the record
 * - CTS_Audience.QR -> {size, d}: a real QR code (one SVG path) for the page
 */

(function (root) {
  'use strict';

  const DAY = 864e5;
  const CFG = {
    PAGE: 'https://www.vamimi.com/email-list-qr-code',   // the general page: no trade show in its first line
    MIN_DAYS: 3,             // a new install's first days belong to TokenLens
    SHOW_DAYS: 2,            // days one pitch stays
    REST_MS: 5 * DAY,        // quiet between pitches
    OPENED_MS: 14 * DAY,     // quiet after a visit
    LATER_MS: 30 * DAY,      // quiet after "Not now"
    NAME_MAX: 60,            // the same limits as the form on vamimi.com
    PERK_MAX: 80,
  };

  // Everything here is something Audience does today. name/perk: the example on the sheet.
  const PITCHES = [
    { id: 'made', q: 'Made something useful?', title: 'Share it, and keep the emails', name: 'Mia Torres', perk: 'Get my 20 quick dinners' },
    { id: 'list', q: 'Want your own email list?', title: 'Start it with one QR code', name: 'Sunday Letters', perk: 'One short story every week' },
    { id: 'launch', q: 'Launching something soon?', title: 'Collect emails before you launch', name: 'Fernly', perk: 'Be the first to try it' },
    { id: 'talk', q: 'Giving a talk or a class?', title: 'Let people scan for the slides', name: 'Dr. Lena Park', perk: 'Get the slides and notes' },
    { id: 'shop', q: 'Run a shop, caf\u00e9 or stall?', title: 'Let visitors join your list', name: 'Corner Bean', perk: 'Hear about new roasts first' },
  ];

  const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const index = rec => { const i = rec && rec.i; return Number.isInteger(i) && i >= 0 ? i % PITCHES.length : 0; };
  const current = rec => PITCHES[index(rec)];
  const next = rec => ({ i: (index(rec) + 1) % PITCHES.length, days: [] });

  function url(place, pitchId, name, perk) {
    const u = new URL(CFG.PAGE);
    const n = clean(name, CFG.NAME_MAX), p = clean(perk, CFG.PERK_MAX);
    if (n) u.searchParams.set('for', n);
    if (n && p) u.searchParams.set('get', p);      // the page reads "get" only together with "for"
    u.searchParams.set('utm_source', 'tokenlens');
    u.searchParams.set('utm_medium', 'extension');
    u.searchParams.set('utm_campaign', place + '_' + pitchId);
    return u.toString();
  }

  function step(stored, usedDays, today, now) {
    const rec = Object.assign({}, stored);
    const no = { show: false, rec, changed: false };
    if (rec.off || usedDays < CFG.MIN_DAYS || (rec.hushUntil || 0) > now || (rec.restUntil || 0) > now) return no;
    const days = Array.isArray(rec.days) ? rec.days : [];
    if (days.includes(today)) return { show: true, rec, changed: false };
    if (days.length >= CFG.SHOW_DAYS) return { show: false, rec: Object.assign(rec, next(rec), { restUntil: now + CFG.REST_MS }), changed: true };
    return { show: true, rec: Object.assign(rec, { days: days.concat(today) }), changed: true };
  }

  function after(stored, answer, now) {
    const rec = Object.assign({}, stored);
    if (answer === 'never') return Object.assign(rec, { off: true });
    const quiet = now + (answer === 'opened' ? CFG.OPENED_MS : CFG.LATER_MS);
    return Object.assign(rec, next(rec), answer === 'opened' ? { restUntil: quiet } : { restUntil: quiet, hushUntil: quiet });
  }

  // https://www.vamimi.com/email-list-qr-code?utm_source=tokenlens&utm_medium=qr (made with the vamimi repo's qr.js)
  const QR = { size: 37, d: 'M0 0h7v1h-7zM13 0h6v1h-6zM23 0h1v1h-1zM25 0h1v1h-1zM28 0h1v1h-1zM30 0h7v1h-7zM0 1h1v1h-1zM6 1h1v1h-1zM10 1h2v1h-2zM13 1h2v1h-2zM21 1h2v1h-2zM27 1h1v1h-1zM30 1h1v1h-1zM36 1h1v1h-1zM0 2h1v1h-1zM2 2h3v1h-3zM6 2h1v1h-1zM8 2h1v1h-1zM10 2h1v1h-1zM13 2h2v1h-2zM16 2h1v1h-1zM19 2h1v1h-1zM21 2h3v1h-3zM26 2h1v1h-1zM28 2h1v1h-1zM30 2h1v1h-1zM32 2h3v1h-3zM36 2h1v1h-1zM0 3h1v1h-1zM2 3h3v1h-3zM6 3h1v1h-1zM8 3h3v1h-3zM13 3h5v1h-5zM22 3h5v1h-5zM30 3h1v1h-1zM32 3h3v1h-3zM36 3h1v1h-1zM0 4h1v1h-1zM2 4h3v1h-3zM6 4h1v1h-1zM8 4h2v1h-2zM12 4h3v1h-3zM17 4h1v1h-1zM19 4h1v1h-1zM23 4h1v1h-1zM25 4h1v1h-1zM28 4h1v1h-1zM30 4h1v1h-1zM32 4h3v1h-3zM36 4h1v1h-1zM0 5h1v1h-1zM6 5h1v1h-1zM8 5h1v1h-1zM10 5h1v1h-1zM12 5h2v1h-2zM15 5h1v1h-1zM17 5h1v1h-1zM21 5h2v1h-2zM26 5h3v1h-3zM30 5h1v1h-1zM36 5h1v1h-1zM0 6h7v1h-7zM8 6h1v1h-1zM10 6h1v1h-1zM12 6h1v1h-1zM14 6h1v1h-1zM16 6h1v1h-1zM18 6h1v1h-1zM20 6h1v1h-1zM22 6h1v1h-1zM24 6h1v1h-1zM26 6h1v1h-1zM28 6h1v1h-1zM30 6h7v1h-7zM8 7h3v1h-3zM12 7h1v1h-1zM14 7h5v1h-5zM20 7h3v1h-3zM27 7h2v1h-2zM0 8h1v1h-1zM2 8h5v1h-5zM9 8h2v1h-2zM13 8h1v1h-1zM15 8h2v1h-2zM20 8h1v1h-1zM22 8h1v1h-1zM25 8h2v1h-2zM30 8h5v1h-5zM0 9h5v1h-5zM7 9h1v1h-1zM11 9h5v1h-5zM18 9h4v1h-4zM25 9h1v1h-1zM28 9h1v1h-1zM31 9h1v1h-1zM34 9h2v1h-2zM3 10h4v1h-4zM8 10h1v1h-1zM10 10h1v1h-1zM15 10h2v1h-2zM18 10h1v1h-1zM20 10h2v1h-2zM26 10h7v1h-7zM35 10h2v1h-2zM0 11h1v1h-1zM3 11h1v1h-1zM5 11h1v1h-1zM8 11h1v1h-1zM11 11h1v1h-1zM13 11h1v1h-1zM15 11h1v1h-1zM21 11h2v1h-2zM26 11h4v1h-4zM36 11h1v1h-1zM0 12h1v1h-1zM2 12h1v1h-1zM4 12h1v1h-1zM6 12h3v1h-3zM10 12h3v1h-3zM15 12h3v1h-3zM20 12h1v1h-1zM22 12h6v1h-6zM29 12h4v1h-4zM35 12h2v1h-2zM0 13h1v1h-1zM2 13h1v1h-1zM4 13h1v1h-1zM8 13h5v1h-5zM14 13h1v1h-1zM19 13h3v1h-3zM23 13h1v1h-1zM28 13h2v1h-2zM31 13h1v1h-1zM1 14h1v1h-1zM4 14h3v1h-3zM8 14h1v1h-1zM10 14h2v1h-2zM15 14h2v1h-2zM18 14h1v1h-1zM20 14h3v1h-3zM26 14h8v1h-8zM35 14h2v1h-2zM0 15h1v1h-1zM2 15h2v1h-2zM5 15h1v1h-1zM8 15h1v1h-1zM11 15h1v1h-1zM14 15h3v1h-3zM19 15h1v1h-1zM21 15h3v1h-3zM26 15h2v1h-2zM29 15h4v1h-4zM36 15h1v1h-1zM0 16h4v1h-4zM5 16h3v1h-3zM9 16h2v1h-2zM14 16h2v1h-2zM18 16h1v1h-1zM20 16h1v1h-1zM22 16h6v1h-6zM30 16h1v1h-1zM32 16h1v1h-1zM34 16h3v1h-3zM0 17h2v1h-2zM3 17h1v1h-1zM9 17h1v1h-1zM11 17h2v1h-2zM14 17h3v1h-3zM19 17h2v1h-2zM23 17h1v1h-1zM25 17h1v1h-1zM28 17h2v1h-2zM31 17h1v1h-1zM34 17h2v1h-2zM1 18h4v1h-4zM6 18h1v1h-1zM10 18h1v1h-1zM13 18h2v1h-2zM17 18h2v1h-2zM20 18h2v1h-2zM24 18h1v1h-1zM27 18h4v1h-4zM32 18h1v1h-1zM34 18h3v1h-3zM1 19h2v1h-2zM5 19h1v1h-1zM7 19h3v1h-3zM11 19h1v1h-1zM14 19h1v1h-1zM16 19h1v1h-1zM18 19h1v1h-1zM20 19h3v1h-3zM26 19h1v1h-1zM29 19h1v1h-1zM36 19h1v1h-1zM0 20h7v1h-7zM8 20h2v1h-2zM11 20h3v1h-3zM17 20h4v1h-4zM22 20h1v1h-1zM24 20h2v1h-2zM29 20h2v1h-2zM32 20h1v1h-1zM34 20h1v1h-1zM9 21h1v1h-1zM12 21h2v1h-2zM16 21h6v1h-6zM23 21h3v1h-3zM28 21h2v1h-2zM33 21h1v1h-1zM35 21h1v1h-1zM1 22h1v1h-1zM4 22h3v1h-3zM8 22h1v1h-1zM10 22h1v1h-1zM13 22h3v1h-3zM17 22h1v1h-1zM20 22h3v1h-3zM25 22h3v1h-3zM29 22h1v1h-1zM31 22h3v1h-3zM35 22h2v1h-2zM0 23h1v1h-1zM2 23h1v1h-1zM7 23h1v1h-1zM9 23h1v1h-1zM11 23h3v1h-3zM15 23h4v1h-4zM21 23h1v1h-1zM28 23h5v1h-5zM35 23h2v1h-2zM0 24h2v1h-2zM3 24h1v1h-1zM6 24h1v1h-1zM8 24h3v1h-3zM12 24h1v1h-1zM15 24h2v1h-2zM19 24h2v1h-2zM22 24h2v1h-2zM25 24h3v1h-3zM29 24h4v1h-4zM34 24h3v1h-3zM0 25h1v1h-1zM4 25h1v1h-1zM9 25h1v1h-1zM13 25h3v1h-3zM17 25h3v1h-3zM23 25h1v1h-1zM25 25h2v1h-2zM28 25h2v1h-2zM31 25h1v1h-1zM33 25h1v1h-1zM0 26h1v1h-1zM3 26h2v1h-2zM6 26h3v1h-3zM10 26h3v1h-3zM15 26h2v1h-2zM20 26h3v1h-3zM25 26h7v1h-7zM34 26h3v1h-3zM0 27h1v1h-1zM2 27h1v1h-1zM5 27h1v1h-1zM13 27h1v1h-1zM15 27h1v1h-1zM20 27h2v1h-2zM28 27h2v1h-2zM31 27h1v1h-1zM36 27h1v1h-1zM0 28h1v1h-1zM2 28h1v1h-1zM4 28h3v1h-3zM8 28h1v1h-1zM11 28h2v1h-2zM14 28h2v1h-2zM17 28h1v1h-1zM19 28h1v1h-1zM24 28h3v1h-3zM28 28h8v1h-8zM8 29h1v1h-1zM11 29h1v1h-1zM13 29h1v1h-1zM16 29h1v1h-1zM18 29h3v1h-3zM23 29h1v1h-1zM28 29h1v1h-1zM32 29h2v1h-2zM35 29h1v1h-1zM0 30h7v1h-7zM9 30h1v1h-1zM12 30h2v1h-2zM15 30h2v1h-2zM18 30h1v1h-1zM21 30h1v1h-1zM25 30h1v1h-1zM28 30h1v1h-1zM30 30h1v1h-1zM32 30h1v1h-1zM34 30h3v1h-3zM0 31h1v1h-1zM6 31h1v1h-1zM8 31h1v1h-1zM10 31h5v1h-5zM16 31h1v1h-1zM20 31h4v1h-4zM26 31h1v1h-1zM28 31h1v1h-1zM32 31h2v1h-2zM35 31h1v1h-1zM0 32h1v1h-1zM2 32h3v1h-3zM6 32h1v1h-1zM8 32h1v1h-1zM11 32h3v1h-3zM18 32h2v1h-2zM22 32h2v1h-2zM25 32h1v1h-1zM27 32h6v1h-6zM34 32h2v1h-2zM0 33h1v1h-1zM2 33h3v1h-3zM6 33h1v1h-1zM8 33h1v1h-1zM10 33h3v1h-3zM15 33h2v1h-2zM19 33h2v1h-2zM22 33h2v1h-2zM27 33h2v1h-2zM30 33h1v1h-1zM32 33h1v1h-1zM34 33h1v1h-1zM36 33h1v1h-1zM0 34h1v1h-1zM2 34h3v1h-3zM6 34h1v1h-1zM8 34h5v1h-5zM14 34h1v1h-1zM17 34h2v1h-2zM20 34h3v1h-3zM24 34h2v1h-2zM28 34h1v1h-1zM34 34h3v1h-3zM0 35h1v1h-1zM6 35h1v1h-1zM10 35h1v1h-1zM12 35h2v1h-2zM16 35h1v1h-1zM20 35h4v1h-4zM26 35h5v1h-5zM32 35h1v1h-1zM36 35h1v1h-1zM0 36h7v1h-7zM8 36h2v1h-2zM11 36h3v1h-3zM17 36h1v1h-1zM22 36h1v1h-1zM24 36h3v1h-3zM30 36h1v1h-1zM32 36h1v1h-1zM34 36h3v1h-3z' };

  const api = { CFG, PITCHES, current, url, step, after, clean, QR };
  root.CTS_Audience = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
