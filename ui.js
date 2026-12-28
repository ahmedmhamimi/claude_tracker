/**
 * CSS injection, theme detection, tooltip engine, and all DOM constructor functions.
 * No business logic, no network calls — pure view layer.
 *
 * - ClaudeTrackerUI.init() -> void: injects CSS, sets up theme observer, initialises tooltip engine
 * - ClaudeTrackerUI.buildQuotaContainer() -> HTMLElement: builds the sidebar quota panel DOM node
 * - ClaudeTrackerUI.buildComposerRow() -> HTMLElement: builds the composer stats row DOM node
 * - ClaudeTrackerUI.buildToolbarQuota() -> HTMLElement: builds the inline toolbar quota strip
 * - ClaudeTrackerUI.buildGhost() -> HTMLElement: builds the floating ghost stats overlay
 * - ClaudeTrackerUI.updateQuotaBars(win, pct, ts) -> void: updates progress bar fills for a given window
 * - ClaudeTrackerUI.renderChips(lastMessageNode, chipsData, cached) -> void: appends per-response chip row after assistant message
 */

window.ClaudeTrackerUI = (function () {
  'use strict';

  // ─── i18n helpers ─────────────────────────────────────────────────────────
  // Reads from the JSON blob stamped by bridge.js (ISOLATED world) onto the
  // root element. Lazy-initialised on first call; bridge stamps i18n data
  // synchronously at document_start so it is always populated by UI build time.
  let _i18nCache = null;
  const i18n = (key, ...subs) => {
    if (!_i18nCache) {
      try { _i18nCache = JSON.parse(document.documentElement.dataset.ctsi18n || '{}'); }
      catch (_) { _i18nCache = {}; }
    }
    let msg = _i18nCache[key] || key;
    // Replace $PLACEHOLDER$ tokens in-order with provided substitution args.
    if (subs.length) {
      let i = 0;
      msg = msg.replace(/\$[A-Z_]+\$/gi, () => (subs[i] !== undefined ? subs[i++] : ''));
    }
    return msg;
  };
  // Escape a getMessage() result for use inside an HTML attribute value.
  // Optional `fallback` routes through withFallback() for keys that don't
  // have a messages.json entry yet (see hintTitle/hintBody below).
  const tipAttr = (key, fallback) =>
  (fallback !== undefined ? withFallback(key, fallback) : i18n(key))
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
  // Same lookup as i18n(), but falls back to a hardcoded default instead of
  // the raw key when no messages.json entry exists yet for `key`.
  const withFallback = (key, fallback, ...subs) => {
    const val = i18n(key, ...subs);
    return val === key ? fallback : val;
  };

  // True while we have neither a cached nor a live usage reading to show.
  const isLoadingFirstReading = () =>
    !window.CTS.dataReady && !(window.CTS.known['5h'] || window.CTS.known['7d']);

  // ─── CSS Themes ───────────────────────────────────────────────────────────

  const DARK_THEME_CSS = `
  :root {
    --ct-border: rgba(255, 255, 255, 0.12);
    --ct-text: #ffffff;
    --ct-muted: rgba(255, 255, 255, 0.62);
    --ct-accent: #e8622a;
    --ct-green: #4ade80;
    --ct-orange: #e8622a;
    --ct-red: #ef4444;
    --ct-blue: #e8622a;
    --ct-purple: #c084fc;
    --ct-surface: transparent;
    --ct-bg-progress: rgba(255, 255, 255, 0.10);
    --ct-mono: 'SF Mono', 'Fira Code', ui-monospace, monospace;
    --ct-ghost-bg: rgba(40, 36, 30, 0.95);
    --ct-accent-rgb: 232, 98, 42;
  }
  `;

  const LIGHT_THEME_CSS = `
  :root {
    --ct-border: rgba(0, 0, 0, 0.10);
    --ct-text: #1F1E1D;
    --ct-muted: #66645C;
    --ct-accent: #d97706;
    --ct-green: #15803d;
    --ct-orange: #d97706;
    --ct-red: #b91c1c;
    --ct-blue: #d97706;
    --ct-purple: #6d28d9;
    --ct-surface: transparent;
    --ct-bg-progress: #e5e7eb;
    --ct-mono: 'SF Mono', 'Fira Code', ui-monospace, monospace;
    --ct-ghost-bg: rgba(255, 255, 255, 0.92);
    --ct-accent-rgb: 217, 119, 6;
  }
  `;


  // ─── Premium layer (6.3) ─────────────────────────────────────────────────
  // Appended after STRUCTURAL_CSS so it refines rather than rewrites it:
  //  - bars change colour with the level (data-ct-level, set in
  //    updateQuotaBars / content.js paintQuotaPill): calm accent, amber from
  //    75%, red from 90%, each a soft gradient with a light top edge;
  //  - numbers use tabular figures so they never jitter while counting;
  //  - 1px hairline badges and chips instead of 2px outlines;
  //  - a quieter, deeper shadow on the floating card.
  const PREMIUM_CSS = `
  :root { --ct-warn: #E0A030; --ct-crit: #E5484D; }
  #ct-quota, #ct-toolbar-quota, #ct-row, .ct-chips { font-variant-numeric: tabular-nums; }

  /* Bars keep their original look: solid accent fill on a flat track (see
   * STRUCTURAL_CSS). Amber / red by level is opt-in (Settings > Colors). */
  .ct-progress-fill, .ct-tq-fill, .ct-rq-fill { transition: width 0.5s cubic-bezier(0.4, 0, 0.2, 1), background-color .4s ease !important; }
  [data-ct-level="warn"] { background-color: var(--ct-warn) !important; }
  [data-ct-level="crit"] { background-color: var(--ct-crit) !important; }
  .ct-bar-pct { color: var(--ct-text); }

  #ct-quota .ct-quota-header { letter-spacing: .01em; }
  #ct-quota { gap: 13px; }

  #ct-peak, #ct-cache { border-width: 1px; padding: 4px 10px; letter-spacing: .06em; }
  #ct-peak.peak    { background: rgba(229,72,77,.10); border-color: rgba(229,72,77,.45); }
  #ct-peak.offpeak { background: rgba(74,222,128,.09); border-color: rgba(74,222,128,.40); }
  #ct-cache.cached { background: rgba(192,132,252,.10); border-color: rgba(192,132,252,.45); }

  .ct-chip { border-width: 1px; border-radius: 999px; }

  #ct-toolbar-quota {
    border-radius: 16px;
    box-shadow: 0 1px 0 rgba(255,255,255,.05) inset, 0 16px 40px -14px rgba(0,0,0,.30), 0 2px 6px rgba(0,0,0,.06);
  }
  #ct-toolbar-quota:hover {
    box-shadow: 0 1px 0 rgba(255,255,255,.06) inset, 0 22px 50px -16px rgba(0,0,0,.36), 0 3px 8px rgba(0,0,0,.08);
  }
  .ct-tq-pct { min-width: 30px; }
  @media (prefers-reduced-motion: reduce) {
    .ct-progress-fill, .ct-tq-fill, .ct-rq-fill { transition: none !important; }
  }

  /* User switches (applyPrefs). */
  html[data-ct-off~="sidebar"] #ct-quota,
  html[data-ct-off~="floating"] #ct-toolbar-quota,
  html[data-ct-off~="floating"] #ct-launcher,
  html[data-ct-off~="floating"] #ct-hint,
  html[data-ct-off~="floating"] #ct-whatsnew,
  html[data-ct-off~="composer"] #ct-row,
  html[data-ct-off~="badges"] #ct-tq-badges > :not(.cts-ghost),
  html[data-ct-off~="chips"] .ct-chips,
  html[data-ct-off~="dates"] .ct-chat-date { display: none !important; }
  html[data-ct-nolevel] [data-ct-level] { background-color: var(--ct-accent) !important; box-shadow: none !important; }
  `;

  const STRUCTURAL_CSS = `
  #ct-row {
  /* Deliberately NOT flex here, and deliberately inserted in content.js as
   * a SIBLING right before the composer card rather than as a child
   * inside it — see the comment above that insertion for why. Two earlier
   * attempts fought the parent's own flex layout with CSS (flex-basis,
   * display:block as a flex item) and both were unreliable, because an
   * element's own display/basis can't override a flex-row parent that
   * plus real toolbars are nowrap. Living outside the card avoids the
   * problem entirely. margin-bottom pulls it flush against the card's top
   * edge so there's no visible gap between the two. */
  display: block; width: 100%; box-sizing: border-box;
  padding: 6px 16px 0; margin-bottom: -2px; overflow: hidden;
  }
  #ct-row:not(.ct-has-data) { display: none; }
  #ct-row-inner {
  display: flex; flex-direction: row; align-items: center;
  gap: 8px; overflow: hidden; min-width: 0; flex-wrap: nowrap;
  }
  #ct-row-left {
  display: flex; align-items: center; gap: 8px; flex-wrap: nowrap;
  overflow: hidden; min-width: 0; flex: 1;
  }
  #ct-row-right {
  display: flex; align-items: center; gap: 8px; flex-wrap: nowrap; flex-shrink: 0;
  }
  #ct-row-peak {
  display: flex; align-items: center;
  }

  .ct-pill {
    display: inline-flex; align-items: center; gap: 6px;
    font-family: var(--ct-mono); font-size: 11px; font-weight: 700;
    color: var(--ct-muted); white-space: nowrap;
    cursor: default; user-select: none;
  }
  .ct-pill-dot {
    width: 6px; height: 6px; border-radius: 50%;
    background: currentColor; flex-shrink: 0;
  }
  .ct-pill.warn   { color: var(--ct-orange); }
  .ct-pill.danger { color: var(--ct-red); }
  .ct-pill.ok     { color: var(--ct-green); }
  .ct-pill.stream .ct-pill-dot { animation: ct-stream 0.6s infinite alternate; }

  /* Composer usage row: two thin orange bars (same look as the sidebar's),
   * side by side, spanning the full width of the message box. */
  #ct-row-left { gap: 22px; }
  .ct-rq {
    flex: 1 1 0; min-width: max-content;
    display: flex; align-items: center; gap: 8px;
    font-family: var(--ct-mono); font-size: 10.5px; font-weight: 700;
    color: var(--ct-muted); white-space: nowrap;
    cursor: default; user-select: none;
  }
  .ct-rq-label { color: var(--ct-text); font-weight: 800; flex-shrink: 0; }
  .ct-rq-bar {
    flex: 1 1 0; min-width: 36px; height: 4px;
    background: var(--ct-bg-progress); border-radius: 2px; overflow: hidden;
  }
  .ct-rq-fill {
    height: 100%; width: 0%; border-radius: 2px;
    background-color: var(--ct-accent) !important;
    transition: width 0.5s cubic-bezier(0.4, 0, 0.2, 1);
  }
  .ct-rq-pct { flex-shrink: 0; min-width: 28px; text-align: right; font-weight: 800; }
  .ct-rq.danger .ct-rq-pct { color: var(--ct-red); }
  .ct-rq-reset { flex-shrink: 0; white-space: nowrap; }

  @keyframes ct-stream { from{opacity:.2} to{opacity:1} }
  @keyframes ct-throb  { 0%,100%{transform:scale(1);opacity:1} 50%{transform:scale(.6);opacity:.4} }

  /* Sidebar chat-list "created on" badge — anchored to the chat link itself
   * (see content.js's injectSidebarDates). The title node gets an inline
   * max-width clamp (measured against this badge) so it truncates with an
   * ellipsis before ever reaching this badge, which means there's never any text underneath it
   * that needs masking, so the badge itself carries no background of its
   * own — it just sits on whatever the row is doing (hover, selection, etc.)
   * like any other row element would. Colored with the extension's accent so
   * it reads as part of the same family as the rest of the UI (quota bars,
   * chips, pills), but kept small/regular-weight/non-mono so it sits quietly
   * next to the title instead of shouting over it.
   *
   * Positioned to the left of Claude's own "..." row-actions button (which
   * claims the immediate top-right corner on hover) rather than on top of
   * it, with matching space reserved on the title in content.js, so both
   * can be visible at the same time — no fading anything out on hover. */
  .ct-chat-date {
    position: absolute;
    right: 34px;
    top: 0;
    bottom: 0;
    display: flex;
    align-items: center;
    line-height: 1;
    /* Geometric centering (align-items: center against the same top:0;
     * bottom:0 box the title's own line lives in) puts this exactly on the
     * row's center — verified via getBoundingClientRect, offset is 0px on
     * every row. But the title is 14px/21px with descender room baked into
     * its line box, while this is tight 11px/11px with none, so the two
     * still don't *read* as level — a font-metrics illusion, not a real
     * offset. This 1px nudge is a manual optical correction for that,
     * not a fix for a positioning bug. */
    transform: translateY(1px);
    font-family: inherit;
    font-size: 11px;
    font-weight: 500;
    letter-spacing: normal;
    color: var(--ct-accent);
    opacity: 0.75;
    white-space: nowrap;
    pointer-events: none;
    z-index: 2;
    background: none;
    /* Never inherit a fade/blur from the row (late-2026 sidebar). */
    filter: none;
    mask-image: none;
    -webkit-mask-image: none;
    -webkit-font-smoothing: antialiased;
  }

  #ct-quota {
  display: flex; flex-direction: column; gap: 12px;
  padding: 4px 0px 14px 0px; margin: 8px 12px;
  background: transparent;
  border-bottom: 1px solid var(--ct-border);
  opacity: 0; transition: opacity 0.4s ease-in-out;
  cursor: default; user-select: none;
  min-width: 160px; box-sizing: border-box; overflow: visible;
  flex-shrink: 0; width: calc(100% - 24px);
  }
  #ct-quota.vis { opacity: 1; }
  #ct-quota.sidebar-hidden { display: none !important; }

  .ct-quota-row { display: flex; flex-direction: column; gap: 6px; }

  .ct-quota-header {
    display: flex; justify-content: space-between; align-items: baseline;
    font-family: var(--ct-mono); font-size: 11.5px; font-weight: 700; color: var(--ct-text);
    white-space: nowrap; gap: 6px;
  }
  .ct-quota-header span { overflow: hidden; text-overflow: ellipsis; }

  .ct-progress-wrap {
    display: flex; align-items: center; gap: 8px;
  }
  .ct-progress-bg {
    flex: 1;
    height: 8px; background: var(--ct-bg-progress);
    border-radius: 4px; overflow: hidden; position: relative;
  }
  .ct-bar-pct {
    font-family: var(--ct-mono); font-size: 10px; font-weight: 800;
    color: var(--ct-muted); white-space: nowrap; min-width: 28px; text-align: right;
  }
  .ct-progress-fill {
    height: 100%; width: 0%; border-radius: 4px;
    background-color: var(--ct-accent) !important;
    transition: width 0.5s cubic-bezier(0.4, 0, 0.2, 1);
  }
  .ct-quota-footer {
    display: flex; justify-content: space-between; gap: 6px;
    font-family: var(--ct-mono); font-size: 10px; font-weight: 700; color: var(--ct-muted);
    white-space: nowrap;
  }

  /* Layout guard: when claude.ai opens an artifact or code panel it narrows
     the layout around these widgets. The usage bars and their labels must keep
     their own size instead of being squeezed, so the flex children below may
     not shrink, and the bar tracks keep a minimum width. */
  #ct-quota { min-width: 178px; }
  #ct-quota .ct-quota-row, #ct-quota .ct-quota-header, #ct-quota .ct-quota-footer,
  #ct-quota .ct-quota-header span, #ct-quota .ct-quota-footer span,
  #ct-quota .ct-progress-wrap, #ct-quota .ct-bar-pct { flex-shrink: 0; }
  #ct-quota .ct-progress-bg { flex: 1 0 96px; min-width: 96px; }
  #ct-quota .ct-bar-pct { min-width: 34px; }
  #ct-toolbar-quota .ct-tq-block, #ct-toolbar-quota .ct-tq-label,
  #ct-toolbar-quota .ct-tq-bar, #ct-toolbar-quota .ct-tq-pct,
  #ct-toolbar-quota .ct-tq-reset, #ct-toolbar-quota .ct-tq-actions,
  #ct-toolbar-quota #ct-tq-header { flex-shrink: 0; }

  #ct-peak, #ct-cache {
  display: inline-flex; align-items: center; gap: 6px;
  font-family: var(--ct-mono); font-size: 9.5px; font-weight: 800;
  letter-spacing: .05em; text-transform: uppercase;
  padding: 3px 10px; border-radius: 20px; border: 2px solid transparent;
  white-space: nowrap;
  }
  #ct-peak.peak    { background: rgba(239,68,68,.12); border-color: var(--ct-red); color: var(--ct-red); }
  #ct-peak.offpeak { background: rgba(74,222,128,.12); border-color: var(--ct-green); color: var(--ct-green); }
  .ct-peak-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  #ct-peak.peak .ct-peak-dot { animation: ct-throb 1.2s infinite; }

  #ct-cache.cached    { background: rgba(192,132,252,.12); border-color: var(--ct-purple); color: var(--ct-purple); }
  #ct-cache.uncached  { background: rgba(120,120,120,.10); border-color: var(--ct-border); color: var(--ct-muted); }

  .ct-chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .ct-chips.ct-chips-inline { margin-top: 0; margin-right: 4px; flex-wrap: nowrap; }
  .ct-chip {
    font-family: var(--ct-mono); font-size: 10px; font-weight: 700; color: var(--ct-muted);
    background: var(--ct-surface); border: 2px solid var(--ct-border);
    border-radius: 4px; padding: 2px 8px;
    display: inline-flex; align-items: center; gap: 5px;
  }
  .ct-chip.fast    { color: var(--ct-green); border-color: var(--ct-green); }
  .ct-chip.slow    { color: var(--ct-orange); border-color: var(--ct-orange); }
  .ct-chip.cached  { color: var(--ct-purple); border-color: var(--ct-purple); }
  .ct-chip.maxed   { color: var(--ct-red); border-color: var(--ct-red); }
  .ct-chip.quota   { color: var(--ct-accent); border-color: var(--ct-accent); }

  .ct-chips-inline .ct-chip {
    font-size: 10px; font-weight: 600; padding: 2px 7px; border-radius: 20px;
    background: transparent; border: 1px solid var(--ct-border); color: var(--ct-muted);
  }
  .ct-chips-inline .ct-chip.quota { color: var(--ct-accent); border-color: var(--ct-accent); }

  /* Floating quota card — lives on its own, detached from the composer.
   * Anchored fixed to the viewport (top-right on desktop, tucked above the
   * composer on narrow viewports) so it never competes for space with the
   * message box or the toolbar buttons around it. */
  #ct-toolbar-quota {
  position: fixed; top: 68px; right: 20px; z-index: 9997;
  display: flex; flex-direction: column; gap: 9px;
  min-width: 178px;
  padding: 11px 14px 12px;
  border-radius: 14px;
  background: var(--ct-ghost-bg);
  border: 1px solid var(--ct-border);
  backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
  box-shadow: 0 10px 30px rgba(0,0,0,0.14), 0 2px 8px rgba(0,0,0,0.06);
  font-family: var(--ct-mono); color: var(--ct-muted); white-space: nowrap;
  opacity: 0; transform: translateY(-8px) scale(0.98);
  transform-origin: 0 0;
  transition: opacity 0.35s ease, transform 0.35s cubic-bezier(.2,.8,.3,1);
  pointer-events: auto;
  }
  #ct-toolbar-quota.vis { opacity: 1; transform: translateY(0) scale(1); }
  #ct-toolbar-quota:hover {
  box-shadow: 0 14px 38px rgba(0,0,0,0.18), 0 3px 10px rgba(0,0,0,0.08);
  }
  /* Normal arrow cursor: the card is still draggable from anywhere, but a
   * hand over every pixel read as "click me". Only an actual drag shows it. */
  #ct-toolbar-quota, #ct-toolbar-quota * { cursor: default; }
  #ct-toolbar-quota button, #ct-toolbar-quota .ct-hide-btn { cursor: pointer; }
  #ct-toolbar-quota.ct-dragging,
  #ct-toolbar-quota.ct-dragging * {
  cursor: grabbing !important;
  }
  #ct-toolbar-quota.ct-dragging {
  transition: none !important;
  user-select: none;
  box-shadow: 0 18px 44px rgba(0,0,0,0.22), 0 4px 12px rgba(0,0,0,0.1);
  }
  /* Peak/off-peak and cached/not-cached badges: stacked, each full width. */
  #ct-tq-badges {
  display: flex; flex-direction: column; align-items: stretch; gap: 6px;
  flex: 1 1 auto; min-width: 0;
  }
  #ct-tq-badges #ct-peak, #ct-tq-badges #ct-cache {
  display: flex; width: 100%; box-sizing: border-box; justify-content: center;
  }

  #ct-tq-header {
  display: flex; align-items: flex-start; justify-content: space-between;
  gap: 8px; width: 100%;
  }
  .ct-hide-btn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 18px; height: 18px; padding: 0; margin: 0; flex-shrink: 0;
    border: none; border-radius: 5px; background: transparent;
    color: var(--ct-muted); cursor: pointer;
    transition: background 0.15s ease, color 0.15s ease;
  }
  .ct-hide-btn:hover { background: var(--ct-bg-progress); color: var(--ct-text); }
  .ct-hide-btn svg { width: 11px; height: 11px; display: block; }

  .ct-tq-actions { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; margin-top: 3px; }
  #ct-toolbar-quota .ct-hide-btn { cursor: pointer; }

  /* Hidden by the user: fades out and stops catching clicks. The element
   * stays in the DOM so the usage numbers keep updating for when it is
   * reopened. Declared after .vis (same specificity) so it wins. */
  #ct-toolbar-quota.ct-widget-hidden {
    opacity: 0; visibility: hidden; pointer-events: none;
    transform: translateY(-8px) scale(0.98);
    transition: opacity 0.2s ease, transform 0.2s ease, visibility 0s linear 0.2s;
  }

  /* Reopen button. Sits in claude.ai's top-right icon row (next to the
   * incognito / files icons); falls back to a small fixed button if that
   * row can't be found. */
  #ct-launcher {
    display: inline-flex; align-items: center; justify-content: center;
    width: 32px; height: 32px; padding: 0; margin: 0 2px; flex-shrink: 0;
    border: 0; border-radius: 8px; background: transparent;
    color: inherit; opacity: 0.85; cursor: pointer;
    transition: background 0.15s ease, opacity 0.15s ease;
  }
  #ct-launcher:hover { background: var(--ct-bg-progress); opacity: 1; }
  #ct-launcher:focus-visible { outline: 2px solid var(--ct-accent); outline-offset: 1px; }
  #ct-launcher svg { width: 20px; height: 20px; display: block; }

  /* Attention pulse after the user hides the widget: a wiggle plus an
   * expanding glow ring, three times, so they see where it went. */
  @keyframes ct-launcher-attn {
    0%   { transform: scale(1) rotate(0);        box-shadow: 0 0 0 0 rgba(var(--ct-accent-rgb), 0.55); }
    15%  { transform: scale(1.22) rotate(-14deg); }
    30%  { transform: scale(1.22) rotate(11deg); }
    45%  { transform: scale(1.14) rotate(-7deg); }
    60%  { transform: scale(1) rotate(0); }
    100% { transform: scale(1) rotate(0);        box-shadow: 0 0 0 16px rgba(var(--ct-accent-rgb), 0); }
  }
  #ct-launcher.ct-launcher-attn {
    animation: ct-launcher-attn 1.3s ease-out 3;
    background: rgba(var(--ct-accent-rgb), 0.16);
    color: var(--ct-accent); opacity: 1;
  }
  @media (prefers-reduced-motion: reduce) {
    #ct-launcher.ct-launcher-attn { animation: none; box-shadow: 0 0 0 3px rgba(var(--ct-accent-rgb), 0.45); }
  }
  #ct-launcher.ct-launcher-fixed {
    position: fixed; top: 68px; right: 20px; z-index: 9997;
    background: var(--ct-ghost-bg); border: 1px solid var(--ct-border);
    color: var(--ct-muted); opacity: 1;
    box-shadow: 0 4px 14px rgba(0,0,0,0.12);
  }

  .ct-tq-sep { display: none; }
  .ct-tq-block {
    display: flex; align-items: center; gap: 8px; flex-shrink: 0;
  }
  .ct-tq-label {
    color: var(--ct-muted); font-size: 9.5px; font-weight: 800;
    letter-spacing: .04em; width: 16px; flex-shrink: 0;
  }
  .ct-tq-bar {
    width: 74px; height: 5px; border-radius: 3px;
    background: var(--ct-bg-progress); overflow: hidden; flex-shrink: 0;
  }
  .ct-tq-fill { height: 100%; width: 0%; border-radius: 3px; background: var(--ct-accent);
    transition: width 0.5s cubic-bezier(.4,0,.2,1); }
    .ct-tq-pct {
      font-size: 10px; font-weight: 800; color: var(--ct-text);
      min-width: 26px; text-align: right; flex-shrink: 0;
    }
    .ct-tq-reset {
      font-size: 9.5px; color: var(--ct-muted); opacity: 0.65;
      margin-left: auto; flex-shrink: 0;
    }
    @media (max-width: 768px) {
      #ct-toolbar-quota {
      top: auto; bottom: 96px; right: 14px; left: 14px;
      min-width: 0; flex-direction: row; align-items: center; gap: 14px;
      padding: 9px 12px;
      }
      .ct-tq-block { gap: 6px; }
      .ct-tq-bar { width: 44px; }
      .ct-tq-reset { display: none; }
    }

    .ct-resize-handle {
      position: absolute;
      width: 13px; height: 13px;
      opacity: 0; transition: opacity 0.2s ease;
      z-index: 2;
    }
    #ct-toolbar-quota:hover .ct-resize-handle,
    #ct-toolbar-quota.ct-resizing .ct-resize-handle { opacity: 0.7; }
    .ct-resize-handle:hover { opacity: 1 !important; }
    #ct-toolbar-quota.ct-resizing { transition: none !important; }

    .ct-resize-handle[data-corner="br"] {
      right: 2px; bottom: 2px; cursor: nwse-resize !important;
      background-image:
      linear-gradient(135deg, transparent 0 42%, var(--ct-muted) 42% 50%, transparent 50% 62%,
                      var(--ct-muted) 62% 70%, transparent 70% 82%, var(--ct-muted) 82% 90%, transparent 90%);
    }
    .ct-resize-handle[data-corner="tl"] {
      left: 2px; top: 2px; cursor: nwse-resize !important;
      background-image:
      linear-gradient(135deg, transparent 0 42%, var(--ct-muted) 42% 50%, transparent 50% 62%,
                      var(--ct-muted) 62% 70%, transparent 70% 82%, var(--ct-muted) 82% 90%, transparent 90%);
    }
    .ct-resize-handle[data-corner="tr"] {
      right: 2px; top: 2px; cursor: nesw-resize !important;
      background-image:
      linear-gradient(45deg, transparent 0 42%, var(--ct-muted) 42% 50%, transparent 50% 62%,
                      var(--ct-muted) 62% 70%, transparent 70% 82%, var(--ct-muted) 82% 90%, transparent 90%);
    }
    .ct-resize-handle[data-corner="bl"] {
      left: 2px; bottom: 2px; cursor: nesw-resize !important;
      background-image:
      linear-gradient(45deg, transparent 0 42%, var(--ct-muted) 42% 50%, transparent 50% 62%,
                      var(--ct-muted) 62% 70%, transparent 70% 82%, var(--ct-muted) 82% 90%, transparent 90%);
    }

    #ct-row-quota {
    display: none;
    align-items: center; gap: 14px;
    flex-wrap: nowrap; overflow: hidden;
    }
    #ct-row-quota.vis { display: inline-flex; }
    .ct-inline-quota {
      display: inline-flex; align-items: center; gap: 7px;
      font-family: var(--ct-mono); font-size: 11px; font-weight: 700;
      color: var(--ct-muted); white-space: nowrap; min-width: 0;
    }
    .ct-inline-quota-label { flex-shrink: 0; }
    .ct-inline-quota-bar {
      width: 72px; height: 5px; border-radius: 3px;
      background: var(--ct-bg-progress); overflow: hidden; flex-shrink: 0;
    }
    .ct-inline-quota-fill {
      height: 100%; width: 0%; border-radius: 3px;
      background: var(--ct-accent);
      transition: width 0.5s cubic-bezier(.4,0,.2,1);
    }
    .ct-inline-quota-pct { min-width: 26px; text-align: right; flex-shrink: 0; }
    .ct-inline-quota-reset { color: var(--ct-muted); opacity: 0.7; flex-shrink: 0; }

    #ct-ghost {
    position: fixed; bottom: 85px; right: 25px;
    display: flex; flex-direction: column; align-items: flex-end; gap: 4px;
    z-index: 9999; pointer-events: none; opacity: 0; transition: opacity 0.4s;
    }
    #ct-ghost.vis { opacity: 1; }
    .ct-ghost-item {
      font-family: var(--ct-mono); font-size: 10.5px; font-weight: 700; color: var(--ct-text);
      background: var(--ct-ghost-bg); border: 2px solid var(--ct-border);
      border-radius: 6px; padding: 4px 10px;
      backdrop-filter: blur(12px); letter-spacing: .02em;
    }
    .ct-ghost-item b { color: var(--ct-accent) !important; font-weight: 800; }

    [data-ct-tip] { cursor: default; }
    #ct-tooltip {
    position: fixed; z-index: 2147483647; pointer-events: none;
    background: #1a1a1a; color: #f0ede8;
    font-family: 'SF Mono', 'Fira Code', ui-monospace, monospace;
    font-size: 10.5px; font-weight: 600; line-height: 1.6;
    padding: 8px 12px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14);
    white-space: pre-wrap; word-break: break-word;
    max-width: 260px; width: max-content;
    box-shadow: 0 6px 24px rgba(0,0,0,0.5);
    opacity: 0; transition: opacity 0.12s ease;
    }
    #ct-tooltip.vis { opacity: 1; }

    /* First-load state: until a real usage reading lands, show a quiet sweep
       instead of a misleading 0%. data-ct-loading="idle" = gave up waiting
       (e.g. offline); keep the dash but stop animating. */
    [data-ct-loading] .ct-tq-pct, [data-ct-loading] .ct-bar-pct { opacity: .45; }
    [data-ct-loading="1"] .ct-tq-fill, [data-ct-loading="1"] .ct-progress-fill {
      width: 100% !important;
      background: linear-gradient(90deg, transparent 0%, rgba(var(--ct-accent-rgb), .55) 50%, transparent 100%);
      background-size: 200% 100%;
      animation: ct-load-sweep 1.4s ease-in-out infinite;
    }
    [data-ct-loading="idle"] .ct-tq-fill, [data-ct-loading="idle"] .ct-progress-fill { width: 0% !important; }
    @keyframes ct-load-sweep { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }
    @media (prefers-reduced-motion: reduce) {
      [data-ct-loading="1"] .ct-tq-fill, [data-ct-loading="1"] .ct-progress-fill { animation: none; background: rgba(var(--ct-accent-rgb), .3); }
    }

    /* One-time onboarding hint — points at the movable/resizable widget. */
    #ct-hint {
    position: fixed; z-index: 9998;
    max-width: 220px;
    padding: 11px 26px 12px 13px;
    border-radius: 12px;
    background: var(--ct-ghost-bg);
    border: 1px solid var(--ct-border);
    backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
    box-shadow: 0 10px 30px rgba(0,0,0,0.16), 0 2px 8px rgba(0,0,0,0.08);
    font-family: var(--ct-mono); color: var(--ct-muted);
    font-size: 11px; font-weight: 600; line-height: 1.55;
    opacity: 0; transform: translateY(6px) scale(0.94);
    transform-origin: top right;
    pointer-events: none;
    transition: opacity 0.5s cubic-bezier(.2,.8,.3,1), transform 0.5s cubic-bezier(.2,.8,.3,1);
    }
    #ct-hint.vis {
    opacity: 1; transform: translateY(0) scale(1);
    pointer-events: auto;
    }
    /* Kept on a separate class from .vis and applied only after the
     * entrance transition finishes. A CSS animation and a CSS transition
     * on the same property (transform) racing from the same trigger causes
     * the animation to win instantly, killing the transition — that was
     * the source of the bubble "popping" into place instead of easing in. */
    #ct-hint.ct-hint-bob-active {
    animation: ct-hint-bob 2.6s ease-in-out infinite;
    }
    #ct-hint-arrow {
    position: absolute; top: -7px; right: 28px;
    width: 13px; height: 13px;
    background: var(--ct-ghost-bg);
    border-left: 1px solid var(--ct-border);
    border-top: 1px solid var(--ct-border);
    transform: rotate(45deg);
    border-radius: 2px 0 0 0;
    }
    #ct-hint-close {
    position: absolute; top: 7px; right: 7px;
    width: 16px; height: 16px;
    display: flex; align-items: center; justify-content: center;
    border-radius: 50%;
    color: var(--ct-muted); font-size: 11px; line-height: 1;
    cursor: pointer; background: transparent;
    transition: background 0.15s ease, color 0.15s ease;
    }
    #ct-hint-close:hover { background: var(--ct-bg-progress); color: var(--ct-text); }
    #ct-hint-title {
    display: flex; align-items: center; gap: 6px;
    font-weight: 800; color: var(--ct-text); margin-bottom: 3px;
    }
    #ct-hint-icon { font-size: 12px; filter: saturate(1.3); }
    #ct-hint-body { color: var(--ct-muted); }

    /* Used when there isn't room below the widget — bubble sits above it
     *  instead, so the arrow and entrance direction both flip to match. */
    #ct-hint.ct-hint-above { transform-origin: bottom right; }
    #ct-hint.ct-hint-above:not(.vis) { transform: translateY(-6px) scale(0.94); }
    #ct-hint.ct-hint-above #ct-hint-arrow {
    top: auto; bottom: -7px;
    border-left: none; border-top: none;
    border-right: 1px solid var(--ct-border);
    border-bottom: 1px solid var(--ct-border);
    border-radius: 0 0 2px 0;
    }

    @keyframes ct-hint-bob {
      0%, 100% { transform: translateY(0) scale(1); }
      50%      { transform: translateY(-3px) scale(1); }
    }
    @keyframes ct-hint-pulse-ring {
      0%   { box-shadow: 0 0 0 0 rgba(var(--ct-accent-rgb), 0.45); }
      70%  { box-shadow: 0 0 0 9px rgba(var(--ct-accent-rgb), 0); }
      100% { box-shadow: 0 0 0 0 rgba(var(--ct-accent-rgb), 0); }
    }
    #ct-toolbar-quota.ct-hint-pulse { animation: ct-hint-pulse-ring 1.8s ease-out 3; }

    /* One-time "what's new" bubble for existing users: points at the hide (X)
     * button in the widget header. Same look as the onboarding hint. */
    #ct-whatsnew {
    position: fixed; z-index: 9998;
    max-width: 240px;
    padding: 11px 28px 12px 13px;
    border-radius: 12px;
    background: var(--ct-ghost-bg);
    border: 1px solid var(--ct-border);
    backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
    box-shadow: 0 10px 30px rgba(0,0,0,0.16), 0 2px 8px rgba(0,0,0,0.08);
    font-family: var(--ct-mono); color: var(--ct-muted);
    font-size: 11px; font-weight: 600; line-height: 1.55;
    opacity: 0; transform: translateY(6px) scale(0.94);
    transform-origin: top right;
    pointer-events: none;
    transition: opacity 0.5s cubic-bezier(.2,.8,.3,1), transform 0.5s cubic-bezier(.2,.8,.3,1);
    }
    #ct-whatsnew.vis { opacity: 1; transform: translateY(0) scale(1); pointer-events: auto; }
    #ct-whatsnew-arrow {
    position: absolute; top: -7px; right: 12px;
    width: 13px; height: 13px;
    background: var(--ct-ghost-bg);
    border-left: 1px solid var(--ct-border);
    border-top: 1px solid var(--ct-border);
    transform: rotate(45deg);
    border-radius: 2px 0 0 0;
    }
    #ct-whatsnew-close {
    position: absolute; top: 7px; right: 7px;
    width: 16px; height: 16px;
    display: flex; align-items: center; justify-content: center;
    border-radius: 50%;
    color: var(--ct-muted); font-size: 11px; line-height: 1;
    cursor: pointer; background: transparent;
    transition: background 0.15s ease, color 0.15s ease;
    }
    #ct-whatsnew-close:hover { background: var(--ct-bg-progress); color: var(--ct-text); }
    #ct-whatsnew-title { display: flex; align-items: center; gap: 6px; font-weight: 800; color: var(--ct-text); margin-bottom: 3px; }
    #ct-whatsnew-badge {
    font-size: 9px; font-weight: 800; letter-spacing: .04em; text-transform: uppercase;
    padding: 1px 5px; border-radius: 4px;
    color: var(--ct-accent); background: rgba(var(--ct-accent-rgb), 0.16);
    }
    #ct-whatsnew-body { color: var(--ct-muted); }
    #ct-whatsnew.ct-whatsnew-above { transform-origin: bottom right; }
    #ct-whatsnew.ct-whatsnew-above:not(.vis) { transform: translateY(-6px) scale(0.94); }
    #ct-whatsnew.ct-whatsnew-above #ct-whatsnew-arrow {
    top: auto; bottom: -7px;
    border-left: none; border-top: none;
    border-right: 1px solid var(--ct-border);
    border-bottom: 1px solid var(--ct-border);
    border-radius: 0 0 2px 0;
    }
    @keyframes ct-whatsnew-pulse-ring {
      0%   { box-shadow: 0 0 0 0 rgba(var(--ct-accent-rgb), 0.55); background: rgba(var(--ct-accent-rgb), 0.18); }
      70%  { box-shadow: 0 0 0 7px rgba(var(--ct-accent-rgb), 0); }
      100% { box-shadow: 0 0 0 0 rgba(var(--ct-accent-rgb), 0); }
    }
    .ct-hide-btn.ct-whatsnew-pulse { animation: ct-whatsnew-pulse-ring 1.6s ease-out infinite; color: var(--ct-accent); }
    @media (prefers-reduced-motion: reduce) {
      #ct-whatsnew { transition: opacity 0.2s ease; transform: none; }
      .ct-hide-btn.ct-whatsnew-pulse { animation: none; box-shadow: 0 0 0 2px rgba(var(--ct-accent-rgb), 0.45); }
    }
    `;

    // ─── Theme Detection ──────────────────────────────────────────────────────

    function detectAndApplyTheme() {
      let styleTag = document.getElementById('ct-styles');
      if (!styleTag) {
        styleTag = document.createElement('style');
        styleTag.id = 'ct-styles';
        (document.head || document.documentElement).appendChild(styleTag);
      }

      const hasDarkClass =
      document.documentElement.classList.contains('dark') ||
      document.body.classList.contains('dark') ||
      document.documentElement.getAttribute('data-theme') === 'dark';

      let isDarkByColor = false;
      if (!hasDarkClass) {
        const bg = window.getComputedStyle(document.body).backgroundColor;
        const m  = bg.match(/\d+/g);
        if (m && m.length >= 3) {
          const luminance = (parseInt(m[0]) * 299 + parseInt(m[1]) * 587 + parseInt(m[2]) * 114) / 1000;
          isDarkByColor = luminance < 128;
        }
      }

      const isDark = hasDarkClass || isDarkByColor;
      // This runs every second (and on every class change). Rewriting ~600
      // lines of CSS each time forced a full style recalc of claude.ai every
      // second, so only write when the mode actually flips.
      const key = isDark ? 'dark' : 'light';
      if (styleTag.getAttribute('data-ct-mode') !== key || !styleTag.textContent) {
        styleTag.textContent = (isDark ? DARK_THEME_CSS : LIGHT_THEME_CSS) + STRUCTURAL_CSS + PREMIUM_CSS;
        styleTag.setAttribute('data-ct-mode', key);
      }
      _isDark = isDark;
      applyPrefs();
    }

    // ─── User preferences (6.4) ───────────────────────────────────────────────
    // Every surface can be switched off and the accent colour changed from its
    // own "⋯" menu (inline-controls.js). Settings arrive in this world through
    // CTS_Features (bridge dataset stamp + rpc-main pushes). Applied as
    //   <html data-ct-off="sidebar floating ...">   -> CSS hides those surfaces
    //   <html data-ct-nolevel>                      -> bars keep the accent colour
    //   <style id="ct-accent-style">                -> accent override
    // Hiding is done with CSS rather than by removing nodes, so the self-healing
    // re-injection logic (content.js / quota.js) never fights the setting.
    let _isDark = false;
    const ACCENTS = {
      ocean:  { light: '#2B6595', dark: '#7DB1DE' },
      forest: { light: '#3B7248', dark: '#86C595' },
      violet: { light: '#6D4BD8', dark: '#A78BFA' },
      rose:   { light: '#C2416E', dark: '#F27BA4' },
      mono:   { light: '#3A3A38', dark: '#D8D6CF' },
    };
    const SURFACES = ['sidebar', 'floating', 'composer', 'badges', 'chips', 'dates'];
    let _prefsKey = '';

    function accentFor(dark) {
      const F = window.CTS_Features;
      if (!F) return null;
      const pal = F.getSetting('theme.palette', 'auto');
      if (pal === 'custom') {
        const hex = String(F.getSetting('theme.accent', '') || '');
        return /^#[0-9a-f]{6}$/i.test(hex) ? hex : null;
      }
      if (!F.isEnabled('themes')) return null;
      return ACCENTS[pal] ? ACCENTS[pal][dark ? 'dark' : 'light'] : null;
    }

    function applyPrefs() {
      const F = window.CTS_Features;
      if (!F || !F.ui) return;
      const off = SURFACES.filter(k => !F.ui(k)).join(' ');
      const noLevel = !F.ui('levelColors');
      const accent = accentFor(_isDark);
      const key = off + '|' + noLevel + '|' + accent;
      if (key === _prefsKey) return;
      _prefsKey = key;
      const root = document.documentElement;
      if (off) root.setAttribute('data-ct-off', off); else root.removeAttribute('data-ct-off');
      if (noLevel) root.setAttribute('data-ct-nolevel', ''); else root.removeAttribute('data-ct-nolevel');
      let st = document.getElementById('ct-accent-style');
      if (accent) {
        if (!st) { st = document.createElement('style'); st.id = 'ct-accent-style'; (document.head || root).appendChild(st); }
        const n = parseInt(accent.slice(1), 16);
        st.textContent = `html:root { --ct-accent: ${accent}; --ct-orange: ${accent}; --ct-blue: ${accent}; --ct-accent-rgb: ${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}; }`;
      } else if (st) st.remove();
    }
    if (window.CTS_Features && window.CTS_Features.onChange) window.CTS_Features.onChange(() => { _prefsKey = ''; applyPrefs(); });

    // ─── Public API ───────────────────────────────────────────────────────────

    // ─── Hide / reopen the floating widget ────────────────────────────────────
    // State lives in chrome.storage.local (key cts_widget_hidden) via the
    // bridge, so it survives claude.ai's logout cleanup. bridge.js stamps the
    // stored value into dataset.ctsstorage at document_start; after that the
    // in-memory copy is the source of truth for this tab.

    const HIDDEN_KEY = 'cts_widget_hidden';
    let _widgetHidden = null;

    function isWidgetHidden() {
      if (_widgetHidden !== null) return _widgetHidden;
      const raw = document.documentElement.dataset.ctsstorage;
      if (raw === undefined) return false; // bridge not ready yet: don't cache
      try { _widgetHidden = JSON.parse(raw)[HIDDEN_KEY] === true; }
      catch (_) { _widgetHidden = false; }
      return _widgetHidden;
    }

    function setWidgetHidden(hidden) {
      _widgetHidden = !!hidden;
      const w = document.getElementById('ct-toolbar-quota');
      if (w) w.classList.toggle('ct-widget-hidden', _widgetHidden);
      try { window.CTS_StorageSet({ [HIDDEN_KEY]: _widgetHidden }); } catch (_) {}
      syncLauncherDom();
      if (_widgetHidden) drawAttentionToLauncher();
    }

    // Wiggle + glow on the reopen icon so the person notices where the
    // widget went. Cleans itself up when the animation ends.
    function drawAttentionToLauncher() {
      const btn = document.getElementById('ct-launcher');
      if (!btn) return;
      btn.classList.remove('ct-launcher-attn');
      void btn.offsetWidth; // restart the animation if it was already running
      btn.classList.add('ct-launcher-attn');
      const stop = () => btn.classList.remove('ct-launcher-attn');
      btn.addEventListener('animationend', stop, { once: true });
      setTimeout(stop, 4500); // covers reduced-motion (no animationend)
    }

    const LAUNCHER_ICON =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M4 18a8 8 0 1 1 16 0"/><path d="M12 18l3.6-4.6"/><circle cx="12" cy="18" r="1.2" fill="currentColor" stroke="none"/></svg>';

    const _inTopBar = el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top < 100;
    };

    // Where to put the reopen icon: left of the incognito icon, else left of
    // the files icon / Share button, else a fixed fallback.
    function findLauncherRef() {
      const incog = Array.from(document.querySelectorAll(
        '[data-testid*="incognito" i], button[aria-label*="incognito" i], a[aria-label*="incognito" i], a[href*="incognito"]'
      )).find(el => el.id !== 'ct-launcher' && _inTopBar(el));
      if (incog) return incog;

      const share = Array.from(document.querySelectorAll('button')).find(b =>
        b.id !== 'ct-launcher' && _inTopBar(b) && /^share$/i.test((b.textContent || '').trim()));
      if (share) {
        let node = share;
        for (let i = 0; i < 3 && node && node !== document.body; i++) {
          let prev = node.previousElementSibling;
          if (prev && prev.id === 'ct-launcher') prev = prev.previousElementSibling;
          if (prev && _inTopBar(prev)) return prev;
          node = node.parentElement;
        }
        return share;
      }
      return null;
    }

    // The corner fallback is only for layouts that genuinely have no top-bar
    // icon row. While claude.ai is still loading its top bar simply has not
    // rendered yet, so showing the fallback then makes the icon appear in the
    // wrong place and jump later. Hold it back until the page has finished
    // loading plus a short grace period for the app to paint its header.
    const FALLBACK_GRACE_MS = 2000;
    let _fallbackReadyAt = null;
    const _armFallback = () => {
      if (_fallbackReadyAt !== null) return;
      _fallbackReadyAt = Date.now() + FALLBACK_GRACE_MS;
      setTimeout(syncLauncherDom, FALLBACK_GRACE_MS + 50);
    };
    if (document.readyState === 'complete') _armFallback();
    else window.addEventListener('load', _armFallback, { once: true });
    const fallbackAllowed = () => _fallbackReadyAt !== null && Date.now() >= _fallbackReadyAt;

    function syncLauncherDom() {
      let btn = document.getElementById('ct-launcher');

      if (!isWidgetHidden() || !document.body) {
        if (btn) btn.remove();
        return;
      }

      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'ct-launcher';
        btn.innerHTML = LAUNCHER_ICON;
        btn.setAttribute('aria-label', withFallback('showWidgetTip', 'Show usage widget'));
        btn.setAttribute('data-ct-tip', tipAttr('showWidgetTip', 'Show usage widget'));
      }

      const ref = findLauncherRef();
      if (ref && ref.parentElement) {
        btn.classList.remove('ct-launcher-fixed');
        if (btn.nextElementSibling !== ref) ref.parentElement.insertBefore(btn, ref);
      } else if (!fallbackAllowed()) {
        // Top bar not rendered yet: show nothing rather than a misplaced icon.
        // The health check / load timer re-syncs once it is.
        if (btn.parentElement) btn.remove();
      } else if (btn.parentElement !== document.body || !btn.classList.contains('ct-launcher-fixed')) {
        btn.classList.add('ct-launcher-fixed');
        document.body.appendChild(btn);
      }
    }

    let _uiInitDone = false;

    return {

      syncLauncher: syncLauncherDom,

      init() {
        detectAndApplyTheme();

        // Everything below (observers, interval, global listeners) must run
        // exactly once, ever. init() has no caller-side guard against being
        // invoked repeatedly — and on layouts where downstream injection
        // logic never reaches a stable terminal state (e.g. Incognito chat,
        // which has no sidebar <nav> for content.js to mount the quota panel
        // in), it WAS being called on every DOM mutation. Each call created
        // two new permanent MutationObservers, a new uncleared setInterval,
        // and three new document-level capture listeners — an unbounded leak
        // that pinned the JS thread and froze the tab within seconds.
        if (_uiInitDone) return;
        _uiInitDone = true;

        const htmlObserver = new MutationObserver(detectAndApplyTheme);
        htmlObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });

        const bodyObserver = new MutationObserver(detectAndApplyTheme);
        bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });

        setInterval(detectAndApplyTheme, 1000);

        // Tooltip engine
        let tip = document.getElementById('ct-tooltip');
        if (!tip) {
          tip = document.createElement('div');
          tip.id = 'ct-tooltip';
          document.body.appendChild(tip);
        }
        // Calm tooltips: they explain, they never get in the way.
        //  - appear only after the pointer has RESTED on an element for
        //    TIP_DELAY_MS (passing over things shows nothing);
        //  - vanish at once on leave, any click, key press, scroll or drag;
        //  - stay put (they no longer chase the pointer);
        //  - can be switched off entirely (settings ui.tips).
        const TIP_DELAY_MS = 900;
        let tipTimer = 0, tipEl = null, restX = 0, restY = 0;
        const tipsOn = () => !window.CTS_Features || !window.CTS_Features.ui || window.CTS_Features.ui('tips');
        const hideTip = () => { clearTimeout(tipTimer); tipTimer = 0; tipEl = null; tip.classList.remove('vis'); };
        const armTip = (el, x, y) => {
          clearTimeout(tipTimer);
          tipEl = el; restX = x; restY = y;
          tipTimer = setTimeout(() => {
            if (tipEl !== el || !el.isConnected || !tipsOn()) return;
            if (document.querySelector('#ct-toolbar-quota.ct-dragging, #ct-toolbar-quota.ct-resizing')) return;
            tip.textContent = el.getAttribute('data-ct-tip');
            positionTip(el);
            tip.classList.add('vis');
          }, TIP_DELAY_MS);
        };

        document.addEventListener('mouseover', e => {
          const el = e.target.closest('[data-ct-tip]');
          if (!el) { if (tipEl) hideTip(); return; }
          if (el === tipEl) return;
          hideTip();
          armTip(el, e.clientX, e.clientY);
        }, true);

        // Moving restarts the wait (only a still pointer means "tell me more").
        document.addEventListener('mousemove', e => {
          if (!tipEl || tip.classList.contains('vis')) return;
          if (Math.abs(e.clientX - restX) + Math.abs(e.clientY - restY) > 6) armTip(tipEl, e.clientX, e.clientY);
        }, { capture: true, passive: true });

        document.addEventListener('mouseout', e => {
          const el = e.target.closest('[data-ct-tip]');
          if (el && el === tipEl && !el.contains(e.relatedTarget)) hideTip();
        }, true);
        ['mousedown', 'keydown', 'wheel', 'dragstart'].forEach(ev => document.addEventListener(ev, hideTip, { capture: true, passive: true }));
        window.addEventListener('scroll', hideTip, { capture: true, passive: true });
        window.addEventListener('blur', hideTip);

            function positionTip(el) {
              const r  = el.getBoundingClientRect();
              const tw = Math.min(260, window.innerWidth - 24);
              tip.style.left = '0'; tip.style.top = '-9999px'; tip.style.maxWidth = tw + 'px';
              const th  = tip.offsetHeight || 80;
              let top   = r.top - th - 10;
              let left  = r.left + r.width / 2;
              if (top < 8) top = r.bottom + 10;
              left = Math.max(8, Math.min(left - tip.offsetWidth / 2, window.innerWidth - tip.offsetWidth - 8));
              tip.style.left = left + 'px';
              tip.style.top  = top  + 'px';
            }

            // ─── Draggable floating widget ─────────────────────────────────────
            // Lets the user grab #ct-toolbar-quota and reposition it anywhere in
            // the viewport. Position is persisted in localStorage so it survives
            // reloads/navigations, and re-clamped on resize so it can't end up
            // off-screen.
            (function initDraggable() {
              const STORAGE_KEY = 'ct-widget-pos';
              const DRAG_ID = 'ct-toolbar-quota';
              let dragEl = null, startX = 0, startY = 0, startLeft = 0, startTop = 0, moved = false;

              function clamp(el, left, top) {
                const maxLeft = window.innerWidth - el.offsetWidth - 4;
                const maxTop  = window.innerHeight - el.offsetHeight - 4;
                return {
                  left: Math.max(4, Math.min(left, Math.max(4, maxLeft))),
             top:  Math.max(4, Math.min(top,  Math.max(4, maxTop))),
                };
              }

              function placeAt(el, left, top) {
                const c = clamp(el, left, top);
                el.style.left   = c.left + 'px';
                el.style.top    = c.top  + 'px';
                el.style.right  = 'auto';
                el.style.bottom = 'auto';
                el.classList.add('ct-positioned');
              }

              function applyStoredPosition(el) {
                try {
                  const raw = localStorage.getItem(STORAGE_KEY);
                  if (!raw) return;
                  const pos = JSON.parse(raw);
                  if (typeof pos.left === 'number' && typeof pos.top === 'number') {
                    placeAt(el, pos.left, pos.top);
                  }
                } catch (_) { /* ignore malformed/missing stored position */ }
              }

              function currentLeftTop(el) {
                // getBoundingClientRect() reflects the *visual* (post-transform)
                // box, which is larger/smaller than the real layout box once the
                // widget has been resized. Reading the used left/top instead
                // keeps drag math anchored to the widget's actual position
                // rather than its scaled appearance.
                const cs = getComputedStyle(el);
                let left = parseFloat(cs.left);
                let top  = parseFloat(cs.top);
                if (isNaN(left) || isNaN(top)) {
                  const rect = el.getBoundingClientRect();
                  if (isNaN(left)) left = rect.left;
                  if (isNaN(top))  top  = rect.top;
                }
                return { left, top };
              }

              document.addEventListener('pointerdown', e => {
                if (e.button !== 0) return; // left click / primary touch only
                if (e.target.closest('.ct-resize-handle')) return; // handled by initResizable
                if (e.target.closest('.ct-hide-btn')) return; // handled by initHide
                const el = e.target.closest('#' + DRAG_ID);
                if (!el) return;
                dragEl = el;
                moved = false;
                const pos = currentLeftTop(el);
                startX = e.clientX; startY = e.clientY;
                startLeft = pos.left; startTop = pos.top;
                el.classList.add('ct-dragging');
                if (el.setPointerCapture) {
                  try { el.setPointerCapture(e.pointerId); } catch (_) {}
                }
                e.preventDefault();
              });

              document.addEventListener('pointermove', e => {
                if (!dragEl) return;
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                if (!moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) moved = true;
                if (!moved) return;
                placeAt(dragEl, startLeft + dx, startTop + dy);
              });

              function endDrag() {
                if (!dragEl) return;
                dragEl.classList.remove('ct-dragging');
                if (moved) {
                  const pos = currentLeftTop(dragEl);
                  try {
                    localStorage.setItem(STORAGE_KEY, JSON.stringify({ left: pos.left, top: pos.top }));
                  } catch (_) {}
                }
                dragEl = null;
              }
              document.addEventListener('pointerup', endDrag);
              document.addEventListener('pointercancel', endDrag);

              window.addEventListener('resize', () => {
                const el = document.getElementById(DRAG_ID);
                if (el && el.classList.contains('ct-positioned')) {
                  const pos = currentLeftTop(el);
                  placeAt(el, pos.left, pos.top);
                }
              });

              // The widget is created asynchronously by content.js, so keep
              // watching until it shows up (and re-apply if it's ever rebuilt).
              const tryApply = () => {
                const el = document.getElementById(DRAG_ID);
                if (el && !el.classList.contains('ct-positioned')) applyStoredPosition(el);
              };
                tryApply();
                new MutationObserver(tryApply).observe(document.documentElement, { childList: true, subtree: true });
            })();

            // ─── Resizable floating widget ─────────────────────────────────────
            // Grips in all four corners of #ct-toolbar-quota let the user scale
            // the whole card up or down, anchored at the corner OPPOSITE the one
            // being dragged (grab bottom-left -> top-right stays put, growth is
            // only down/left).
            //
            // Rather than toggling CSS transform-origin per corner (which snaps
            // the box to a new anchor the instant you switch corners, even
            // before the mouse moves — the "teleport" bug), transform-origin is
            // fixed at 0 0 permanently and every corner's anchoring is expressed
            // instead as an explicit `translate(tx, ty) scale(s)`. At the start
            // of every drag, tx/ty/s are read from whatever is CURRENTLY applied
            // (not recomputed from a clean slate), so the very first frame of a
            // drag always renders identically to the frame before it — no jump,
            // no matter which corner was used last. Position (left/top) is never
            // touched here; only the drag-to-move logic above does that.
            (function initResizable() {
              const STORAGE_KEY = 'ct-widget-scale';
              const DRAG_ID = 'ct-toolbar-quota';
              const HANDLE_CLASS = 'ct-resize-handle';
              const MIN_SCALE = 0.7, MAX_SCALE = 1.6, DEFAULT_SCALE = 1;
              // How much scale change one pixel of drag distance produces.
              // Small on purpose so a normal drag feels gradual, not explosive.
              const SENSITIVITY = 220;

              // Per-corner sign for turning mouse movement into "grow" vs
              // "shrink" — positive means dragging away from the anchored
              // opposite corner.
              const CORNER_SIGN = {
                br: { x: 1,  y: 1  },
                bl: { x: -1, y: 1  },
                tr: { x: 1,  y: -1 },
                tl: { x: -1, y: -1 },
              };
              // Anchor point for each handle, as a fraction of the widget's own
              // (unscaled) width/height — i.e. the corner that stays fixed while
              // that handle is dragged.
              const CORNER_ANCHOR = {
                br: { x: 0, y: 0 }, // dragging br anchors top-left
                bl: { x: 1, y: 0 }, // dragging bl anchors top-right
                tr: { x: 0, y: 1 }, // dragging tr anchors bottom-left
                tl: { x: 1, y: 1 }, // dragging tl anchors bottom-right
              };

              let resizeEl = null, startX = 0, startY = 0, sign = CORNER_SIGN.br;
              let startScale = DEFAULT_SCALE, startTx = 0, startTy = 0, anchorX = 0, anchorY = 0;

              // Reads whatever translate()/scale() is currently applied (if
              // none is set yet, that's equivalent to translate(0,0) scale(1)).
              function readTransform(el) {
                const t = el.style.transform || '';
                const mTranslate = /translate\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px\s*\)/.exec(t);
                const mScale = /scale\(\s*([\d.]+)\s*\)/.exec(t);
                return {
                  tx: mTranslate ? parseFloat(mTranslate[1]) : 0,
             ty: mTranslate ? parseFloat(mTranslate[2]) : 0,
             s: mScale ? parseFloat(mScale[1]) : DEFAULT_SCALE,
                };
              }

              function writeTransform(el, tx, ty, s) {
                el.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
                el.dataset.ctScaled = '1';
              }

              function resetScale(el) {
                el.style.transform = '';
                delete el.dataset.ctScaled;
                try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
              }

              function applyStoredScale(el) {
                try {
                  const raw = localStorage.getItem(STORAGE_KEY);
                  if (!raw) return;
                  const data = JSON.parse(raw);
                  if (typeof data.tx === 'number' && typeof data.ty === 'number' && typeof data.s === 'number') {
                    writeTransform(el, data.tx, data.ty, data.s);
                  }
                } catch (_) { /* ignore malformed/missing stored scale */ }
              }

              document.addEventListener('pointerdown', e => {
                if (e.button !== 0) return;
                const handle = e.target.closest('.' + HANDLE_CLASS);
                if (!handle) return;
                const el = document.getElementById(DRAG_ID);
                if (!el) return;
                const corner = handle.dataset.corner || 'br';
                const anchorFrac = CORNER_ANCHOR[corner] || CORNER_ANCHOR.br;
                const current = readTransform(el);

                resizeEl = el;
                startX = e.clientX; startY = e.clientY;
                sign = CORNER_SIGN[corner] || CORNER_SIGN.br;
                startScale = current.s;
                startTx = current.tx;
                startTy = current.ty;
                // Anchor point in the box's own unscaled coordinate space.
                // offsetWidth/Height reflect the layout (pre-transform) size,
                // so this stays correct no matter the current scale.
                anchorX = anchorFrac.x * el.offsetWidth;
                anchorY = anchorFrac.y * el.offsetHeight;

                el.classList.add('ct-resizing');
                if (handle.setPointerCapture) {
                  try { handle.setPointerCapture(e.pointerId); } catch (_) {}
                }
                e.preventDefault();
                e.stopPropagation(); // don't also trigger the drag-to-move handler
              });

              document.addEventListener('pointermove', e => {
                if (!resizeEl) return;
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                const delta = (sign.x * dx + sign.y * dy) / 2;
                const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, startScale + delta / SENSITIVITY));
                // Keeps (anchorX, anchorY) fixed on screen as scale changes:
                // at scale === startScale this reduces exactly to
                // (startTx, startTy) — i.e. zero movement at drag start.
                const tx = startTx + (startScale - scale) * anchorX;
                const ty = startTy + (startScale - scale) * anchorY;
                writeTransform(resizeEl, tx, ty, scale);
              });

              function endResize() {
                if (!resizeEl) return;
                resizeEl.classList.remove('ct-resizing');
                try {
                  const t = readTransform(resizeEl);
                  localStorage.setItem(STORAGE_KEY, JSON.stringify(t));
                } catch (_) {}
                resizeEl = null;
              }
              document.addEventListener('pointerup', endResize);
              document.addEventListener('pointercancel', endResize);

              document.addEventListener('dblclick', e => {
                const handle = e.target.closest('.' + HANDLE_CLASS);
                if (!handle) return;
                const el = document.getElementById(DRAG_ID);
                if (el) resetScale(el);
              });

                const tryApply = () => {
                  const el = document.getElementById(DRAG_ID);
                  if (el && !el.dataset.ctScaled) applyStoredScale(el);
                };
                  tryApply();
                  new MutationObserver(tryApply).observe(document.documentElement, { childList: true, subtree: true });
            })();

            // ─── Hide widget ───────────────────────────────────────────────────
            // The X in the widget header hides it completely; the gauge icon
            // that appears in the top bar (see syncLauncherDom) brings it back.
            (function initHide() {
              // The old collapse feature is gone; drop its saved preference.
              try { localStorage.removeItem('ct-widget-collapsed'); } catch (_) {}
              document.addEventListener('click', e => {
                if (e.target.closest('#ct-hide-btn')) {
                  e.preventDefault();
                  e.stopPropagation();
                  setWidgetHidden(true);
                } else if (e.target.closest('#ct-launcher')) {
                  e.preventDefault();
                  e.stopPropagation();
                  setWidgetHidden(false);
                }
              }, true);
              syncLauncherDom();
            })();

            // ─── One-time onboarding hint ──────────────────────────────────────
            // The floating quota widget is draggable and resizable, but nothing
            // about its appearance says so. The very first time it shows up in
            // the page, point a small bubble at it; once dismissed (or once the
            // user actually drags/resizes it, or after it's been on screen a
            // while) it is marked as seen and never shown again.
            //
            // The seen-flag is bridged through chrome.storage.local (see
            // bridge.js: 'cts_hint_seen' in its storage-read list, plus the
            // 'cts:storage:set' write proxy) rather than kept in this page's
            // own localStorage. This file runs in the MAIN world and has no
            // direct chrome.* access, but claude.ai clears its own localStorage
            // on logout as part of purging session state — a plain localStorage
            // flag here got wiped by that and made the hint reappear on every
            // fresh login. chrome.storage.local belongs to the extension, not
            // the page, so the site's own cleanup can't touch it.
            (async function initHintBubble() {
              const SEEN_KEY = 'cts_hint_seen';
              const DRAG_ID = 'ct-toolbar-quota';
              // Widget's own show transition (see #ct-toolbar-quota.vis) is
              // 0.35s. Waiting past that before we measure its position means
              // we never grab a rect mid-transition, which was the source of
              // the bubble appearing to "lag" or jump right after showing up.
              const SETTLE_DELAY = 450;
              const GAP = 10;

              // bridge.js stamps document.documentElement.dataset.ctsstorage
              // once its (async) chrome.storage.local.get resolves. That can
              // land after this script has already started running, so poll
              // briefly for it rather than assuming it's there on first check.
              async function readSeenFlag() {
                const POLL_INTERVAL = 30;
                const POLL_TIMEOUT = 2000;
                const start = Date.now();
                while (Date.now() - start < POLL_TIMEOUT) {
                  const raw = document.documentElement.dataset.ctsstorage;
                  if (raw !== undefined) {
                    try { return JSON.parse(raw)[SEEN_KEY] === true; }
                    catch (_) { return false; }
                  }
                  await new Promise(r => setTimeout(r, POLL_INTERVAL));
                }
                // Bridge never showed up (e.g. chrome.storage unreachable for
                // some reason) — fail open rather than silently never showing
                // the hint at all.
                return false;
              }

              let alreadySeen = true;
              try { alreadySeen = await readSeenFlag(); } catch (_) { alreadySeen = true; }
              if (alreadySeen) return;

              // Fresh install: let the welcome splash (welcome.js) finish first,
              // so the hint isn't spent behind it. welcome.js sets
              // data-cts-welcome="done" when the splash closes.
              try {
                const st = JSON.parse(document.documentElement.dataset.ctsstorage || '{}');
                if (st.cts_show_welcome === true) {
                  const finished = await new Promise(resolve => {
                    const t0 = Date.now();
                    const iv = setInterval(() => {
                      if (document.documentElement.dataset.ctsWelcome === 'done') { clearInterval(iv); resolve(true); }
                      else if (Date.now() - t0 > 15 * 60 * 1000) { clearInterval(iv); resolve(false); }
                    }, 300);
                  });
                  if (!finished) return;
                }
              } catch (_) {}

              let armed = false; // widget found + visible, waiting to show
              let shown = false;

              function markSeen() {
                try {
                  document.dispatchEvent(new CustomEvent('cts:storage:set', {
                    detail: { [SEEN_KEY]: true }
                  }));
                } catch (_) {}
              }

              function dismiss(bubble, widget) {
                if (!bubble || bubble.dataset.ctDismissed) return;
                bubble.dataset.ctDismissed = '1';
                bubble.classList.remove('vis');
                if (widget) widget.classList.remove('ct-hint-pulse');
                markSeen();
                setTimeout(() => bubble.remove(), 400);
              }

              function showHint(widget) {
                if (shown) return;
                shown = true;

                const bubble = document.createElement('div');
                bubble.id = 'ct-hint';
                bubble.innerHTML = `
                <div id="ct-hint-arrow"></div>
                <div id="ct-hint-close" role="button" aria-label="Dismiss">\u2715</div>
                <div id="ct-hint-title"><span id="ct-hint-icon">\u270b</span>${withFallback('hintTitle', 'You can move this')}</div>
                <div id="ct-hint-body">${withFallback('hintBody', 'Drag it anywhere on screen, or grab a corner to resize.')}</div>
                `;
                // Start fully hidden and un-transitioned so the very first
                // position() below never gets animated to — only the later
                // class toggle (after layout has settled) triggers the
                // fade/rise transition, keeping the entrance smooth.
                bubble.style.visibility = 'hidden';
                document.body.appendChild(bubble);

                // Positions the bubble under the widget by default. If there
                // isn't enough room below (e.g. narrow-viewport layout where
                // the widget docks near the bottom of the screen), it flips
                // to sit above instead — it never overlaps the widget.
                function position() {
                  const r = widget.getBoundingClientRect();
                  const bw = bubble.offsetWidth || 220;
                  const bh = bubble.offsetHeight || 72;
                  const fitsBelow = r.bottom + GAP + bh + 8 <= window.innerHeight;

                  let top = fitsBelow ? r.bottom + GAP : r.top - GAP - bh;
                  let left = Math.max(8, Math.min(r.right - bw, window.innerWidth - bw - 8));

                  bubble.classList.toggle('ct-hint-above', !fitsBelow);
                  bubble.style.top  = top + 'px';
                  bubble.style.left = left + 'px';
                }

                position();
                bubble.style.visibility = '';

                // Two rAFs: the first lets the browser paint the bubble in
                // its pre-transition (invisible) state, the second then
                // flips the class so the opacity/transform change is always
                // picked up as an animated transition, never an instant pop.
                requestAnimationFrame(() => {
                  position();
                  requestAnimationFrame(() => {
                    bubble.classList.add('vis');
                    widget.classList.add('ct-hint-pulse');

                    // Start the idle "bob" loop only once the entrance
                    // transition has actually finished, not the instant
                    // .vis is added. Starting a CSS animation on `transform`
                    // while a transition on `transform` is still mid-flight
                    // makes the browser cut the transition short and snap
                    // to its end state — that was the "laggy"/non-smooth pop.
                    let bobStarted = false;
                    const startBob = () => {
                      if (bobStarted) return;
                      bobStarted = true;
                      bubble.classList.add('ct-hint-bob-active');
                    };
                    bubble.addEventListener('transitionend', function onEnd(e) {
                      if (e.target !== bubble || e.propertyName !== 'transform') return;
                      bubble.removeEventListener('transitionend', onEnd);
                      startBob();
                    });
                    // Safety net in case transitionend never fires (tab
                    // backgrounded, reduced-motion overrides, etc).
                    setTimeout(startBob, 550);
                  });
                });

                window.addEventListener('resize', position);

                bubble.querySelector('#ct-hint-close').addEventListener('click', e => {
                  e.stopPropagation();
                  dismiss(bubble, widget);
                });

                // Interacting with the widget itself (dragging or resizing)
                // counts as "got it" and dismisses the hint immediately.
                widget.addEventListener('pointerdown', () => dismiss(bubble, widget), { once: true });

                // Otherwise fade it out on its own after a few seconds so it
                // never lingers and gets in the way.
                setTimeout(() => dismiss(bubble, widget), 8000);
              }

              const tryShow = () => {
                if (armed) return;
                const el = document.getElementById(DRAG_ID);
                // Wait until the widget itself has finished announcing its
                // own entrance (the .vis class content.js/this module adds
                // once it's ready) before arming the settle timer — showing
                // the hint while the widget is still fading/scaling in was
                // the other half of the "laggy" feel.
                if (!el || !el.classList.contains('vis')) return;
                armed = true;
                observer.disconnect();
                setTimeout(() => showHint(el), SETTLE_DELAY);
              };
              const observer = new MutationObserver(tryShow);
              tryShow();
              if (!armed) {
                observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
              }
            })();

            // ─── One-time "what's new" notice (existing users only) ────────────
            // background.js flags cts_whatsnew_hide = 'pending' when an existing
            // install updates to the version that adds the hide (X) button.
            // Fresh installs are stamped 'done' and never see this. The bubble
            // points at the X, explains where the widget goes (the gauge icon
            // in the top bar), and is marked 'done' as soon as it is dismissed,
            // the X is used, or it has been on screen long enough to be read.
            //
            // QA: in the extension's service-worker console run
            //   chrome.storage.local.set({ cts_whatsnew_hide: 'pending' })
            // then reload a claude.ai tab.
            (async function initWhatsNew() {
              const KEY = 'cts_whatsnew_hide';
              const WIDGET_ID = 'ct-toolbar-quota';
              const SETTLE_DELAY = 600;
              const VISIBLE_SECONDS = 15; // visible-tab seconds before it fades on its own
              const GAP = 10;

              const readState = () => {
                try { return JSON.parse(document.documentElement.dataset.ctsstorage || '{}'); }
                catch (_) { return {}; }
              };

              // Wait for the bridge's storage snapshot (it lands asynchronously).
              const t0 = Date.now();
              while (document.documentElement.dataset.ctsstorage === undefined) {
                if (Date.now() - t0 > 2000) return; // fail closed: never nag on a guess
                await new Promise(r => setTimeout(r, 30));
              }
              const st = readState();
              if (st[KEY] !== 'pending') return;

              // Same courtesy as the hint: stay out of the way of the welcome splash.
              if (st.cts_show_welcome === true) return;

              const markDone = () => {
                try { document.dispatchEvent(new CustomEvent('cts:storage:set', { detail: { [KEY]: 'done' } })); } catch (_) {}
              };

              let shown = false;

              function show(widget) {
                if (shown) return;
                shown = true;

                const hideBtn = widget.querySelector('#ct-hide-btn');
                const bubble = document.createElement('div');
                bubble.id = 'ct-whatsnew';
                bubble.setAttribute('role', 'status');
                bubble.innerHTML = `
                <div id="ct-whatsnew-arrow"></div>
                <div id="ct-whatsnew-close" role="button" aria-label="Dismiss">\u2715</div>
                <div id="ct-whatsnew-title"><span id="ct-whatsnew-badge">${withFallback('whatsNewBadge', 'New')}</span>${withFallback('whatsNewTitle', 'You can now hide the widget')}</div>
                <div id="ct-whatsnew-body">${withFallback('whatsNewBody', 'Tap \u2715 to tuck it away. Bring it back anytime from the gauge icon in the top bar.')}</div>
                `;
                bubble.style.visibility = 'hidden';
                document.body.appendChild(bubble);

                const arrow = bubble.querySelector('#ct-whatsnew-arrow');
                function position() {
                  const r = widget.getBoundingClientRect();
                  const bw = bubble.offsetWidth || 240;
                  const bh = bubble.offsetHeight || 80;
                  const fitsBelow = r.bottom + GAP + bh + 8 <= window.innerHeight;
                  const top = fitsBelow ? r.bottom + GAP : r.top - GAP - bh;
                  const left = Math.max(8, Math.min(r.right - bw, window.innerWidth - bw - 8));
                  bubble.classList.toggle('ct-whatsnew-above', !fitsBelow);
                  bubble.style.top = top + 'px';
                  bubble.style.left = left + 'px';
                  // Aim the arrow at the X button itself.
                  if (hideBtn) {
                    const b = hideBtn.getBoundingClientRect();
                    const ax = Math.max(10, Math.min(bw - 24, (b.left + b.width / 2) - left - 6.5));
                    arrow.style.right = 'auto';
                    arrow.style.left = ax + 'px';
                  }
                }
                position();
                bubble.style.visibility = '';
                if (hideBtn) hideBtn.classList.add('ct-whatsnew-pulse');

                // Two rAFs so the entrance always animates instead of popping.
                requestAnimationFrame(() => {
                  position();
                  requestAnimationFrame(() => bubble.classList.add('vis'));
                });

                let gone = false;
                let visibleFor = 0;
                const ticker = setInterval(() => {
                  if (document.visibilityState !== 'visible') return;
                  position(); // the widget can be dragged or resized while we are up
                  if (++visibleFor >= VISIBLE_SECONDS) dismiss();
                }, 1000);

                function dismiss() {
                  if (gone) return;
                  gone = true;
                  clearInterval(ticker);
                  window.removeEventListener('resize', position);
                  document.removeEventListener('click', onDocClick, true);
                  bubble.classList.remove('vis');
                  if (hideBtn) hideBtn.classList.remove('ct-whatsnew-pulse');
                  markDone();
                  setTimeout(() => bubble.remove(), 400);
                }

                // Using the X is the best possible "got it".
                function onDocClick(e) {
                  if (e.target.closest && e.target.closest('#ct-hide-btn')) dismiss();
                }
                document.addEventListener('click', onDocClick, true);
                window.addEventListener('resize', position);
                bubble.querySelector('#ct-whatsnew-close').addEventListener('click', e => {
                  e.stopPropagation();
                  dismiss();
                });
              }

              const tryShow = () => {
                const el = document.getElementById(WIDGET_ID);
                if (!el || !el.classList.contains('vis')) return;
                if (document.visibilityState !== 'visible') return;
                // Welcome splash (if any) is still up: wait.
                if (document.documentElement.dataset.ctsWelcome === 'active') return;
                observer.disconnect();
                clearInterval(poll);
                // Already hidden (they found the X some other way): nothing to teach.
                if (isWidgetHidden()) { markDone(); return; }
                setTimeout(() => {
                  const w = document.getElementById(WIDGET_ID);
                  if (w && !isWidgetHidden()) show(w); else if (w) markDone();
                }, SETTLE_DELAY);
              };
              const observer = new MutationObserver(tryShow);
              observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
              // Visibility / welcome changes don't mutate the widget, so poll lightly too.
              const poll = setInterval(tryShow, 700);
              tryShow();
            })();
      },

      // Called once a real usage reading has landed (see quota.js syncQuotaUI).
      // Clears the loading state and paints whatever the true values are,
      // including a genuine 0% for an account with no active window yet.
      markReady() {
        document.querySelectorAll('[data-ct-loading]').forEach(el => el.removeAttribute('data-ct-loading'));
        ['5h', '7d'].forEach(w => {
          const util = w === '5h' ? window.CTS.current5hUtil : window.CTS.current7dUtil;
          this.updateQuotaBars(w, util || 0, window.CTS.targetTimestamps[w]);
        });
      },

      // Stop animating if the first reading never arrives (offline, blocked
      // request). The next real reading still clears it via markReady().
      settleLoading() {
        document.querySelectorAll('[data-ct-loading="1"]').forEach(el => el.setAttribute('data-ct-loading', 'idle'));
      },

      buildQuotaContainer() {
        const el = document.createElement('div');
        el.id = 'ct-quota';
        if (isLoadingFirstReading()) el.setAttribute('data-ct-loading', '1');
        el.innerHTML = `
        <div class="ct-quota-row">
        <div class="ct-quota-header" data-ct-tip="${tipAttr('quota5hTip')}">
        <span>${i18n('quota5hLabel')}</span>
        </div>
        <div class="ct-progress-wrap">
        <div class="ct-progress-bg"><div id="ct-fill-5h" class="ct-progress-fill"></div></div>
        <span class="ct-bar-pct" id="ct-bar-pct-5h">\u2014</span>
        </div>
        <div class="ct-quota-footer"><span>${i18n('quotaResetsIn')}</span><span id="ct-tr5h">\u2014</span></div>
        </div>
        <div class="ct-quota-row">
        <div class="ct-quota-header" data-ct-tip="${tipAttr('quota7dTip')}">
        <span>${i18n('quota7dLabel')}</span>
        </div>
        <div class="ct-progress-wrap">
        <div class="ct-progress-bg"><div id="ct-fill-7d" class="ct-progress-fill"></div></div>
        <span class="ct-bar-pct" id="ct-bar-pct-7d">\u2014</span>
        </div>
        <div class="ct-quota-footer"><span>${i18n('quotaResetsIn')}</span><span id="ct-tr7d">\u2014</span></div>
        </div>
        `;
        return el;
      },

      buildComposerRow() {
        const row = document.createElement('div');
        row.id = 'ct-row';
        row.innerHTML = `
        <div id="ct-row-inner">
        <div id="ct-row-left">
        <div class="ct-rq" id="ct-p-5h">
        <span class="ct-rq-label">5h</span>
        <div class="ct-rq-bar"><div class="ct-rq-fill" id="ct-p-5h-fill"></div></div>
        <span class="ct-rq-pct" id="ct-p-5h-pct">\u2014</span>
        <span class="ct-rq-reset" id="ct-p-5h-t"></span>
        </div>
        <div class="ct-rq" id="ct-p-7d">
        <span class="ct-rq-label">7d</span>
        <div class="ct-rq-bar"><div class="ct-rq-fill" id="ct-p-7d-fill"></div></div>
        <span class="ct-rq-pct" id="ct-p-7d-pct">\u2014</span>
        <span class="ct-rq-reset" id="ct-p-7d-t"></span>
        </div>
        </div>
        <div id="ct-row-right"></div>
        </div>
        `;

        return row;
      },

      buildGhost() {
        const g = document.createElement('div');
        g.id = 'ct-ghost';
        g.innerHTML = `
        <div class="ct-ghost-item" id="ct-g-turns" style="display:none">${i18n('ghostTurns')}&nbsp;<b id="ct-g-tv">0</b></div>
        <div class="ct-ghost-item" id="ct-g-cost"  style="display:none">${i18n('ghostCost')}&nbsp;<b id="ct-g-cv">\u2014</b></div>
        <div class="ct-ghost-item" id="ct-g-lat"   style="display:none">${i18n('ghostLatency')}&nbsp;<b id="ct-g-lv">\u2014</b></div>
        `;
        return g;
      },

      updateQuotaBars(win, pct, ts) {
        // Claude isn't sharing numbers with this account: quota.js owns the
        // dashes; never paint a 0% over them.
        if (window.CTS.quotaMode === 'none') { if (window.CTS_Quota && window.CTS_Quota.applyUnavailable) window.CTS_Quota.applyUnavailable(); return; }
        // Not told yet: a dash. "0%" is only ever painted for a window we know is at zero.
        const known = window.CTS.known[win];
        if (!known && document.querySelector('[data-ct-loading]')) return;
        if (known) document.querySelectorAll('[data-ct-loading]').forEach(el => el.removeAttribute('data-ct-loading'));
        const width = (known ? pct : 0) + '%', text = known ? pct + '%' : '\u2014';
        const level = pct >= 90 ? 'crit' : pct >= 75 ? 'warn' : 'ok';
        [`ct-fill-${win}`, `ct-tq-fill-${win}`].forEach(id => {
          const el = document.getElementById(id);
          if (el) { el.style.width = width; el.setAttribute('data-ct-level', level); el.toggleAttribute('data-ct-empty', !known); }
        });
        [`ct-bar-pct-${win}`, `ct-tq-pct-${win}`].forEach(id => {
          const el = document.getElementById(id);
          if (el && el.textContent !== text) el.textContent = text;
        });
        if (!known) [`ct-tr${win}`, `ct-tq-tr-${win}`].forEach(id => { const el = document.getElementById(id); if (el) el.textContent = id.startsWith('ct-tr') ? '\u2014' : ''; });
      },

      buildToolbarQuota() {
        const el = document.createElement('div');
        el.id = 'ct-toolbar-quota';
        if (isWidgetHidden()) el.classList.add('ct-widget-hidden');
        if (isLoadingFirstReading()) el.setAttribute('data-ct-loading', '1');
        el.innerHTML = `
        <div id="ct-tq-header">
        <div id="ct-tq-badges">
        <div id="ct-peak" class="offpeak" data-ct-tip="${tipAttr('peakTip')}"><span class="ct-peak-dot"></span><span id="ct-peak-t">${i18n('offPeakText')}</span></div>
        <div id="ct-cache" class="uncached" data-ct-tip="${tipAttr('cacheTip', 'Whether this conversation is using a cached prompt.')}"><span class="ct-peak-dot"></span><span id="ct-cache-t">${withFallback('uncachedText', 'not cached')}</span></div>
        </div>
        <div class="ct-tq-actions">
        <button type="button" id="ct-hide-btn" class="ct-hide-btn" aria-label="${tipAttr('hideWidgetTip', 'Hide')}" data-ct-tip="${tipAttr('hideWidgetTip', 'Hide (reopen from the gauge icon in the top bar)')}">
        <svg viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M3 3L9 9M9 3L3 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
        </svg>
        </button>
        </div>
        </div>
        <span class="ct-tq-sep">\u00b7</span>
        <div class="ct-tq-block" data-ct-tip="${tipAttr('toolbar5hTip')}">
        <span class="ct-tq-label">5h</span>
        <div class="ct-tq-bar">
        <div id="ct-tq-fill-5h" class="ct-tq-fill"></div>
        </div>
        <span class="ct-tq-pct" id="ct-tq-pct-5h">\u2014</span>
        <span class="ct-tq-reset" id="ct-tq-tr-5h"></span>
        </div>
        <span class="ct-tq-sep">\u00b7</span>
        <div class="ct-tq-block" data-ct-tip="${tipAttr('toolbar7dTip')}">
        <span class="ct-tq-label">7d</span>
        <div class="ct-tq-bar"><div id="ct-tq-fill-7d" class="ct-tq-fill"></div></div>
        <span class="ct-tq-pct" id="ct-tq-pct-7d">\u2014</span>
        <span class="ct-tq-reset" id="ct-tq-tr-7d"></span>
        </div>
        <div class="ct-resize-handle" data-corner="tl" title="Drag to resize \u2022 double-click to reset"></div>
        <div class="ct-resize-handle" data-corner="tr" title="Drag to resize \u2022 double-click to reset"></div>
        <div class="ct-resize-handle" data-corner="bl" title="Drag to resize \u2022 double-click to reset"></div>
        <div class="ct-resize-handle" data-corner="br" title="Drag to resize \u2022 double-click to reset"></div>
        `;
        return el;
      },

      renderChips(assistantRow, chipsData, cached) {
        if (!assistantRow || assistantRow.querySelector('.ct-chips')) return;
        const container = document.createElement('div');
        container.className = 'ct-chips';

        if (chipsData.latMs != null) {
          const item = document.createElement('div');
          item.className = 'ct-chip ' + (chipsData.latMs < 800 ? 'fast' : chipsData.latMs > 2000 ? 'slow' : '');
          item.textContent = `${chipsData.latMs}ms`;
          item.setAttribute('data-ct-tip', tipAttr('chipLatTip', 'How long Claude took to start replying.'));
          container.appendChild(item);
        }
        if (chipsData.tps != null) {
          const item = document.createElement('div');
          item.className = 'ct-chip';
          item.textContent = `${chipsData.tps} t/s`;
          item.setAttribute('data-ct-tip', tipAttr('chipSpdTip', 'How fast Claude generated this reply.'));
          container.appendChild(item);
        }
        if (chipsData.quotaPct != null) {
          const item = document.createElement('div');
          item.className = 'ct-chip quota';
          const pctText = chipsData.quotaPct < 1 && chipsData.quotaPct > 0
            ? '<1%'
            : `${Math.round(chipsData.quotaPct)}%`;
          item.textContent = `${pctText} of limit`;
          item.setAttribute('data-ct-tip', tipAttr('msgQuotaTip', 'How much of your usage limit this message used.'));
          container.appendChild(item);
        }
        if (chipsData.outputTok != null) {
          const item = document.createElement('div');
          item.className = 'ct-chip';
          item.textContent = `${chipsData.outputTok} ${i18n('chipOut')}`;
          item.setAttribute('data-ct-tip', tipAttr('chipOutTip', 'How many tokens this reply contains.'));
          container.appendChild(item);
        }
        if (cached) {
          const item = document.createElement('div');
          item.className = 'ct-chip cached';
          item.textContent = `${i18n('chipCached')}`;
          item.setAttribute('data-ct-tip', tipAttr('chipCachedTip', 'This reply reused a cached prompt, so it was cheaper and faster.'));
          container.appendChild(item);
        }
        if (chipsData.stopReason && chipsData.stopReason !== '\u2014' && chipsData.stopReason !== 'end_turn') {
          const item = document.createElement('div');
          item.className = 'ct-chip maxed';
          item.textContent = `${i18n('chipLimitHit')}`;
          item.setAttribute('data-ct-tip', tipAttr('chipMaxedTip', 'Claude stopped early — the reply hit its length limit.'));
          container.appendChild(item);
        }

        // Insert inline into the action bar (copy/retry/thumbs/"time ago"
        // row) instead of below the message body, so it sits next to the
        // timestamp the way Claude's own action bar items do.
        const actionBarBtn = assistantRow.querySelector('[data-testid^="action-bar-"]');
        const timeEl = assistantRow.querySelector('time');
        const actionBarFlex = actionBarBtn ? actionBarBtn.closest('div') : null;

        if (actionBarFlex) {
          container.classList.add('ct-chips-inline');
          if (timeEl && timeEl.parentElement === actionBarFlex) {
            actionBarFlex.insertBefore(container, timeEl);
          } else {
            actionBarFlex.appendChild(container);
          }
          return;
        }

        // Fallback for older/unexpected DOM: append after the row.
        assistantRow.insertAdjacentElement('afterend', container);
      },

    };

})();
