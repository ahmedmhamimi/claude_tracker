/**
 * "Save this chat" (ISOLATED world): one button in claude.ai's top bar, left of
 * Share, on chat pages only. It opens a small popover with the four formats;
 * one click saves the file. Drawn in closed shadow roots and re-attached
 * whenever claude.ai re-renders around it.
 *
 * - (no exports)
 *
 * @requires safe.js, features.js, ui-kit.js, exporter.js
 */

(function () {
  'use strict';

  if (window.top !== window) return;
  const Safe = window.CTS_Safe, F = window.CTS_Features, UI = window.CTS_UI, Exp = window.CTS_Exporter, T = UI.T, h = UI.h;
  const L = (k, fb) => { const v = T('ix_' + k); return v === 'ix_' + k ? fb : v; };
  const FORMATS = [['md', 'Markdown'], ['pdf', 'PDF'], ['txt', L('fTxt', 'Text')], ['json', 'JSON']];
  const ERRORS = { rate: 'expRate', 'not-found': 'expGone' };

  const TOP_CSS = `
    :host { display: inline-flex; align-items: center; margin-inline: 2px; }
    button { width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center; background: transparent;
             border: 0; border-radius: 8px; color: var(--text); cursor: pointer; opacity: .85; }
    button:hover, button[aria-expanded="true"] { background: var(--surface); opacity: 1; }
    svg { width: 18px; height: 18px; }
  `;
  const POP_CSS = `
    .p { position: fixed; z-index: 2147483000; width: 236px; padding: 12px; border-radius: 12px; background: var(--bg); color: var(--text);
         border: 1px solid var(--line); box-shadow: var(--shadow); }
    .t { margin: 0 0 8px; font-weight: 600; }
    .g { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .m { margin: 8px 0 0; font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
    .m:empty { display: none; }
  `;

  // ─── Popover ──────────────────────────────────────────────────────────────
  let pop = null;

  function closePop() {
    if (!pop) return;
    removeEventListener('keydown', pop.onKey, true);
    document.removeEventListener('pointerdown', pop.onDown, true);
    pop.host.remove();
    pop = null;
    if (top) top.btn.setAttribute('aria-expanded', 'false');
  }

  function openPop() {
    const m = UI.mount('cts-save-pop', POP_CSS);
    const title = L('saveThisChat', 'Save this chat');
    const msg = h('p', { class: 'm', role: 'status', 'aria-live': 'polite' });
    const buttons = FORMATS.map(([format, name]) => h('button', { class: 'btn', type: 'button', text: name, on: { click: async () => {
      const id = Exp.currentChatId();
      if (!id) return closePop();
      buttons.forEach(b => { b.disabled = true; });
      msg.textContent = T('expWorking');
      let r = null;
      try { r = await Exp.exportOne(id, format); } catch (_) {}
      msg.textContent = r && r.ok ? T('expDone', [r.name]) : T(ERRORS[r && r.error] || 'expFailed');
      buttons.forEach(b => { b.disabled = false; });
    } } }));
    const box = h('div', { class: 'p fade', role: 'dialog', 'aria-label': title }, h('p', { class: 't', text: title }), h('div', { class: 'g' }, buttons), msg);
    m.root.appendChild(box);
    document.documentElement.appendChild(m.host);
    const r = top.host.getBoundingClientRect();
    box.style.top = Math.round(r.bottom + box.offsetHeight + 14 > innerHeight ? r.top - box.offsetHeight - 6 : r.bottom + 6) + 'px';
    box.style.left = Math.round(Math.max(8, Math.min(innerWidth - 236 - 8, r.right - 236))) + 'px';

    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); closePop(); if (top) top.btn.focus(); } };
    const onDown = e => { const path = e.composedPath(); if (!path.includes(m.host) && !(top && path.includes(top.host))) closePop(); };
    addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    pop = { host: m.host, onKey, onDown };
    top.btn.setAttribute('aria-expanded', 'true');
    buttons[0].focus({ preventScroll: true });
  }

  // ─── The button ───────────────────────────────────────────────────────────
  let top = null, topBornAt = 0;

  function makeTop() {
    const m = UI.mount('cts-save-top', TOP_CSS);
    const label = L('saveThisChat', 'Save this chat');
    const btn = h('button', { type: 'button', 'aria-label': label, title: label, 'aria-haspopup': 'dialog', 'aria-expanded': 'false' });
    btn.appendChild(UI.svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v10"/><path d="M8 10l4 4 4-4"/><path d="M5 19h14"/></svg>'));
    btn.addEventListener('click', Safe.wrap('export', () => (pop ? closePop() : openPop())));
    m.root.appendChild(btn);
    topBornAt = Date.now();
    return { host: m.host, btn, node: null };
  }

  function findShare() {
    const inTopBar = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top < 100; };
    return Array.from(document.querySelectorAll('button')).find(b => /^share$/i.test((b.textContent || '').trim()) && inTopBar(b)) || null;
  }

  function sync() {
    if (!F.isEnabled('export') || !Exp.currentChatId()) { closePop(); if (top) { top.host.remove(); top = null; } return; }
    if (!top) top = makeTop();
    if (top.host.isConnected && top.node && top.node.isConnected && top.host.nextElementSibling === top.node) return;
    const share = findShare();
    if (share) {
      let node = share;
      for (let i = 0; i < 3; i++) {
        const p = node.parentElement;
        if (!p || p === document.body || p.children.length > 1) break;
        node = p;
      }
      if (node.parentElement) { node.parentElement.insertBefore(top.host, node); top.node = node; }
      return;
    }
    // No Share button (incognito, narrow layouts): fall back to our own slot in the composer row.
    if (Date.now() - topBornAt > 2500) {
      const slot = document.querySelector('#ct-row-right');
      if (slot && top.host.parentElement !== slot) { slot.appendChild(top.host); top.node = null; }
    }
  }

  const tick = () => Safe.run('export', sync);
  setInterval(tick, 1200);
  window.addEventListener('popstate', tick);
  F.onChange(tick);
  tick();
})();
