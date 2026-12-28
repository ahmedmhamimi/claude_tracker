/**
 * Save this chat (ISOLATED): one conversation as Markdown, Text, JSON or PDF
 * (built directly by pdf.js, no print dialog). Attachments and images are not
 * exported (names only).
 *
 * - CTS_Exporter.currentChatId() -> string|null
 * - CTS_Exporter.fetchConv(id) -> Promise<{status, json, error}>: the raw conversation
 * - CTS_Exporter.exportOne(id, format) -> Promise<{ok, name?, error?}>: format 'txt'|'md'|'json'|'pdf'
 * - CTS_Exporter.labels() -> object: localized role/attachment labels
 *
 * @requires safe.js, conversation.js, exporters.js, pdf.js, ui-kit.js, bridge2.js
 */

(function () {
  'use strict';

  const Safe = window.CTS_Safe, Conv = window.CTS_Conversation, E = window.CTS_Export, UI = window.CTS_UI;
  const MIME = { txt: 'text/plain', md: 'text/markdown', json: 'application/json', pdf: 'application/pdf' };
  const EXT_FN = { txt: E.toTxt, md: E.toMarkdown };

  const labels = () => ({ user: UI.T('roleYou'), assistant: UI.T('roleClaude'), attachment: UI.T('lblAttachment'), artifact: UI.T('lblArtifact'), notExported: UI.T('lblNotExported') });
  const currentChatId = () => { const m = /^\/chat\/([A-Za-z0-9-]{8,64})/.exec(location.pathname); return m ? m[1] : null; };

  function download(name, data, mime) {
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.rel = 'noopener'; a.style.display = 'none';
    document.documentElement.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 15000);
  }

  function render(conv, ext) {
    if (ext === 'json') return E.toJson(conv);
    return EXT_FN[ext](conv, labels());
  }

  // The MAIN world holds claude.ai's session, so it makes the request (rpc-main.js).
  const fetchConv = id => window.CTS_Bus.request('fetch-conv', { convId: id }, 30000);

  async function fetchNormalized(id) {
    const r = await fetchConv(id);
    if (r.status !== 200 || !r.json) return { error: r.status === 404 ? 'not-found' : r.status === 429 ? 'rate' : 'fetch-failed', status: r.status };
    const conv = Conv.normalize(r.json, { id });
    return { conv };
  }

  async function exportOne(id, format) {
    const f = await fetchNormalized(id);
    if (f.error) return { ok: false, error: f.error };
    const conv = f.conv;
    if (format === 'pdf') {
      try {
        const bytes = await window.CTS_Pdf.build(conv, labels());
        const pname = E.fileName(conv, 'pdf', new Set());
        download(pname, bytes, 'application/pdf');
        return { ok: true, name: pname };
      } catch (err) { Safe.run('export', () => { throw err; }); return { ok: false, error: 'pdf-failed' }; }
    }
    const name = E.fileName(conv, format, new Set());
    download(name, render(conv, format), MIME[format]);
    return { ok: true, name };
  }

  window.CTS_Exporter = { currentChatId, fetchConv, exportOne, labels };
})();
