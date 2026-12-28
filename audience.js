/**
 * Vamimi Audience on claude.ai (ISOLATED world): one line under the usage box
 * in the sidebar, asking a question many people can say yes to ("Made something
 * useful?"). A new question comes about once a week and the days
 * between are quiet. Clicking it opens a card where the person types a name and
 * watches their own sign-up sheet appear; the button opens that sheet on vamimi.com.
 *
 * It never opens by itself. Pitches, timing and rules: audience-core.js.
 *
 * - (no exports)
 *
 * @requires safe.js, ui-kit.js, audience-core.js
 */

(function () {
  'use strict';

  if (window.top !== window) return;
  const Safe = window.CTS_Safe, UI = window.CTS_UI, Core = window.CTS_Audience;
  if (!Safe || !UI || !Core) return;
  const h = UI.h;
  const S = (k, fb) => { const v = UI.T('aud_' + k); return v === 'aud_' + k ? fb : v; };

  const TX = {
    by: S('by', 'From the maker of TokenLens'),
    body: S('body', 'People scan your code or open your link and leave their email. You keep the list.'),
    company: S('company', 'Your name or project'),
    perk: S('perk', 'What people get (optional)'),
    cta: S('cta', 'Make mine'),
    note: S('note', 'Opens Vamimi Audience. Free to start, no card.'),
    share: S('share', 'Copy a link for a friend'),
    copied: S('copied', 'Link copied'),
    no: S('no', 'Don\u2019t show these again'),
    hide: S('hide', 'Not now'),
    headline: S('headline', 'Stay in touch'),
    how: S('how', 'Point your phone\u2019s camera at the code'),
  };
  const pitch = () => { const p = Core.current(rec); return { id: p.id, name: p.name, q: S(p.id + '_q', p.q), title: S(p.id + '_t', p.title), perk: S(p.id + '_p', p.perk) }; };

  // ─── State ────────────────────────────────────────────────────────────────
  const KEY = 'cts_aud';
  let rec = null, show = false;
  const get = keys => new Promise(res => {
    const ran = Safe.chromeCall('audience', () => { chrome.storage.local.get(keys, v => { void chrome.runtime.lastError; res(v || {}); }); return true; });
    if (ran !== true) res(null);
  });
  const save = patch => { rec = Object.assign({}, rec, patch); Safe.chromeCall('audience', () => chrome.storage.local.set({ [KEY]: rec })); };
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

  async function refresh() {
    if (document.visibilityState !== 'visible') return;
    const s = await get([KEY, 'cts_days', 'cts_show_welcome']);
    if (!s || s.cts_show_welcome === true) return;
    const r = Core.step(s[KEY], Array.isArray(s.cts_days) ? s.cts_days.length : 0, today(), Date.now());
    rec = r.rec;
    // A day counts only when there is a sidebar to show the question in.
    if (r.changed && (!r.show || anchor())) save({});
    show = r.show;
    sync();
  }

  function answer(what) { save(Core.after(rec, what, Date.now())); show = false; close(); sync(); }

  // ─── The sheet, as it prints ──────────────────────────────────────────────
  const SHEET_CSS = `
    .sheet { flex: none; align-self: flex-start; display: flex; flex-direction: column; align-items: center; width: 186px; min-height: 241px; padding: 16px 12px 12px; text-align: center;
             background: #fff; color: #16181d; border-radius: 3px; box-shadow: 0 0 0 1px rgba(0,0,0,.08), 0 10px 24px -10px rgba(0,0,0,.4); }
    .s-name { max-width: 100%; min-height: 15px; color: #1f4fd8; font-weight: 700; font-size: 12px; line-height: 1.2; overflow-wrap: anywhere; }
    .s-head { margin-top: 5px; font-weight: 800; font-size: 27px; line-height: 1; letter-spacing: -.03em; text-wrap: balance; }
    .s-perk { max-width: 100%; margin-top: 9px; padding: 3px 6px; background: #ffe34d; font-weight: 700; font-size: 9.5px; line-height: 1.25; overflow-wrap: anywhere; }
    .s-perk:empty { display: none; }
    .s-qr { display: block; width: 104px; height: 104px; margin: 11px 0 8px; color: #000; }
    .s-how { font-weight: 700; font-size: 8px; line-height: 1.25; }
  `;

  function makeSheet(ex) {
    const name = h('div', { class: 's-name' }), perk = h('div', { class: 's-perk' });
    const qr = UI.svg(`<svg xmlns="http://www.w3.org/2000/svg" class="s-qr" viewBox="0 0 ${Core.QR.size} ${Core.QR.size}" shape-rendering="crispEdges"><path fill="currentColor" d="${Core.QR.d}"/></svg>`);
    const el = h('div', { class: 'sheet', 'aria-hidden': 'true' }, name, h('div', { class: 's-head', text: TX.headline }), perk, qr, h('div', { class: 's-how', text: TX.how }));
    // The example shows until they type a name; after that only their own words.
    const draw = (n, p) => {
      name.textContent = n || ex.name;
      perk.textContent = p || (n ? '' : ex.perk);
    };
    return { el, draw };
  }

  // ─── The row under the usage box ──────────────────────────────────────────
  const ROW_CSS = `
    :host { display: block; margin: 2px 12px 10px; }
    .r { position: relative; display: flex; align-items: center; border-radius: 10px; }
    .r:hover, .r:focus-within { background: var(--card); }
    .o { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; padding: 7px 0 7px 8px; border: 0; border-radius: 10px; background: none; color: var(--text); text-align: start; cursor: pointer; }
    .i { flex: none; width: 22px; height: 28px; padding: 4px 4px 0; border-radius: 2px; background: #fff; color: #16181d; box-shadow: 0 0 0 1px rgba(0,0,0,.14), 0 2px 5px -1px rgba(0,0,0,.25); }
    .i::before { content: ""; display: block; height: 3px; margin-bottom: 3px; background: #ffe34d; }
    .i svg { display: block; width: 14px; height: 14px; }
    .w { min-width: 0; line-height: 1.25; }
    .w b { display: block; font-size: 12.5px; font-weight: 600; }
    .w small { display: block; font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .x { flex: none; width: 24px; height: 24px; margin-inline-end: 4px; border: 0; border-radius: 6px; background: none; color: var(--muted); font-size: 15px; line-height: 1; cursor: pointer; }
    .x:hover { background: var(--surface); color: var(--text); }
  `;
  let row = null;

  function makeRow() {
    const m = UI.mount('cts-aud', ROW_CSS);
    const title = h('b'), sub = h('small');
    const tile = h('span', { class: 'i', 'aria-hidden': 'true' });
    tile.appendChild(UI.svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 7 7" fill="currentColor" shape-rendering="crispEdges"><path d="M0 0h3v3h-3zM4 0h3v3h-3zM0 4h3v3h-3zM4 4h1v1h-1zM6 4h1v2h-1zM5 5h1v2h-1zM4 6h1v1h-1z"/></svg>`));
    const open = h('button', { class: 'o', type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', on: { click: () => (card ? close() : openCard()) } }, tile, h('span', { class: 'w' }, title, sub));
    m.root.appendChild(h('div', { class: 'r' }, open, h('button', { class: 'x', type: 'button', text: '\u00d7', title: TX.hide, 'aria-label': TX.hide, on: { click: () => answer('later') } })));
    const paint = () => {
      const q = pitch().q;
      if (title.textContent !== q) title.textContent = q;
      sub.textContent = TX.by;
    };
    return { host: m.host, open, paint };
  }

  const anchor = () => { const q = document.getElementById('ct-quota'); return q && q.parentElement && !q.classList.contains('sidebar-hidden') ? q : null; };

  function sync() {
    const at = show && anchor();
    if (!at) { if (row && row.host.isConnected) row.host.remove(); if (card && !show) close(); return; }
    if (!row) row = makeRow();
    row.paint();
    if (at.nextElementSibling !== row.host) at.after(row.host);
  }

  // ─── The card ─────────────────────────────────────────────────────────────
  const CARD_CSS = `
    .c { position: fixed; z-index: 2147483000; display: flex; gap: 20px; width: min(520px, calc(100vw - 24px)); max-height: calc(100vh - 24px); overflow: auto; padding: 18px;
         border-radius: 16px; background: var(--bg); color: var(--text); border: 1px solid var(--line); box-shadow: var(--shadow); }
    .f { flex: 1; min-width: 0; display: flex; flex-direction: column; margin: 0; }
    h2 { margin: 0; padding-inline-end: 24px; font: 400 21px/1.15 var(--serif); letter-spacing: -.01em; text-wrap: balance; }
    .d { margin: 6px 0 12px; color: var(--muted); }
    label { display: block; margin-bottom: 9px; font-size: 12px; font-weight: 600; }
    input { display: block; width: 100%; margin-top: 4px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--text); font-size: 13px; font-weight: 400; }
    .go { display: block; margin-top: 3px; padding: 10px 14px; border-radius: 10px; background: var(--btn); color: var(--on-btn); font-weight: 600; text-align: center; text-decoration: none; }
    .go:hover { background: var(--btn-hover); }
    .n { margin: 7px 0 12px; font-size: 11.5px; color: var(--muted); }
    .e { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 14px; margin-top: auto; }
    .l { padding: 2px 0; border: 0; background: none; color: var(--muted); font-size: 12px; text-align: start; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
    .l:hover { color: var(--text); }
    .q { position: absolute; top: 10px; inset-inline-end: 10px; width: 28px; height: 28px; border: 0; border-radius: 8px; background: none; color: var(--muted); font-size: 17px; line-height: 1; cursor: pointer; }
    .q:hover { background: var(--surface); color: var(--text); }
    @media (max-width: 540px) { .c { flex-direction: column; } .sheet { align-self: center; } }
    ${SHEET_CSS}
  `;
  let card = null;

  function close(refocus) {
    if (!card) return;
    document.removeEventListener('pointerdown', card.onDown, true);
    card.host.remove();
    card = null;
    if (row) { row.open.setAttribute('aria-expanded', 'false'); if (refocus) row.open.focus(); }
  }

  function openCard() {
    const m = UI.mount('cts-aud-card', CARD_CSS);
    const ex = pitch(), sheet = makeSheet(ex);
    const name = h('input', { type: 'text', maxlength: Core.CFG.NAME_MAX, placeholder: ex.name, autocomplete: 'off', value: (rec && rec.name) || '' });
    const perk = h('input', { type: 'text', maxlength: Core.CFG.PERK_MAX, placeholder: ex.perk, autocomplete: 'off', value: (rec && rec.perk) || '' });
    const go = h('a', { class: 'go', target: '_blank', rel: 'noopener', text: TX.cta });
    const share = h('button', { class: 'l', type: 'button', text: TX.share });
    const typed = () => ({ name: Core.clean(name.value, Core.CFG.NAME_MAX), perk: Core.clean(perk.value, Core.CFG.PERK_MAX) });
    const draw = () => { const t = typed(); sheet.draw(t.name, t.perk); go.href = Core.url('sidebar', ex.id, t.name, t.perk); };

    [name, perk].forEach(i => {
      i.addEventListener('input', draw);
      i.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go.click(); } });
    });
    go.addEventListener('click', Safe.wrap('audience', () => { const t = typed(); setTimeout(() => { save(t); answer('opened'); }, 0); }));
    let timer = 0;
    share.addEventListener('click', Safe.wrap('audience', async () => {
      const t = typed();
      await navigator.clipboard.writeText(Core.url('shared', ex.id, t.name, t.perk));
      share.textContent = TX.copied;
      clearTimeout(timer);
      timer = setTimeout(() => { share.textContent = TX.share; }, 2500);
    }));

    const box = h('div', { class: 'c fade', role: 'dialog', 'aria-label': ex.title }, sheet.el,
      h('div', { class: 'f' },
        h('h2', { text: ex.title }), h('p', { class: 'd', text: TX.body }),
        h('label', { text: TX.company }, name), h('label', { text: TX.perk }, perk),
        go, h('p', { class: 'n', text: TX.note + ' ' + TX.by + '.' }),
        h('div', { class: 'e' }, share, h('button', { class: 'l', type: 'button', text: TX.no, on: { click: () => answer('never') } }))),
      h('button', { class: 'q', type: 'button', text: '\u00d7', 'aria-label': UI.T('close'), on: { click: () => close(true) } }));
    // claude.ai moves typing on the page into its message box: keep these keys here.
    ['keydown', 'keypress', 'keyup', 'paste', 'input'].forEach(ev => box.addEventListener(ev, e => {
      if (ev === 'keydown' && e.key === 'Escape') close(true);
      e.stopPropagation();
    }));
    m.root.appendChild(box);
    document.documentElement.appendChild(m.host);
    draw();

    const r = row.host.getBoundingClientRect(), bw = box.offsetWidth, bh = box.offsetHeight;
    const rtl = r.left > innerWidth / 2;
    box.style.left = Math.round(Math.max(12, Math.min(innerWidth - bw - 12, rtl ? r.left - bw - 10 : r.right + 10))) + 'px';
    box.style.top = Math.round(Math.max(12, Math.min(innerHeight - bh - 12, r.top - 8))) + 'px';

    const onDown = e => { const path = e.composedPath(); if (!path.includes(m.host) && !path.includes(row.host)) close(); };
    document.addEventListener('pointerdown', onDown, true);
    card = { host: m.host, onDown };
    row.open.setAttribute('aria-expanded', 'true');
    name.focus({ preventScroll: true });
  }

  // ─── Keep it in place ─────────────────────────────────────────────────────
  Safe.chromeCall('audience', () => chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch[KEY]) { rec = ch[KEY].newValue || {}; if (rec.off || (rec.restUntil || 0) > Date.now()) show = false; Safe.run('audience', sync); }   // answered in the popup or another tab
  }));
  setInterval(() => Safe.run('audience', sync), 1200);
  setInterval(() => Safe.run('audience', refresh), 60000);
  document.addEventListener('visibilitychange', () => Safe.run('audience', refresh));
  setTimeout(() => Safe.run('audience', refresh), 2500);
})();
