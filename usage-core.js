/**
 * What a usage number is, and which one to believe (pure: no DOM, no chrome.*,
 * no network). claude.ai says how much is used in three places:
 *
 *   /usage            GET /api/organizations/<org>/usage. Percent (0-100). On
 *                     Free accounts every field is null (since August 2026).
 *   reply stream      the 'message_limit' event of a /completion response.
 *                     Fraction (0-1), reset in unix seconds. The only source on Free.
 *   timeline stream   the newer interface: Connect frames holding protobuf, no
 *                     public schema. Same numbers as the reply stream.
 *
 * A reading is { util: 0..1, reset: unix seconds | null }, per window '5h' / '7d'.
 *
 * THE RULE behind "the bar went back to zero": no answer is not zero. A null,
 * a blank or a failed answer never replaces a number whose window is still
 * open, and a window nobody has told us about is unknown (a dash), not 0%.
 *
 * - CTS_Usage.fromUsage(json) -> {blank, windows}: blank = this answer says nothing about the account
 * - CTS_Usage.fromLimits(value) -> windows|null: finds {windows: {'5h', '7d'}} anywhere in an event or error body
 * - CTS_Usage.choose(held, next, src, now) -> reading|null: the reading to show, or null to keep what is shown
 * - CTS_Usage.frames() -> {push(bytes) -> payload[]}: splits a Connect stream into its uncompressed payloads
 * - CTS_Usage.fromFrame(payload) -> windows|null: the limit windows inside one protobuf payload
 */

(function (root) {
  'use strict';

  const WINS = ['5h', '7d'];
  const isNum = v => typeof v === 'number' && isFinite(v);

  function toSeconds(v) {
    if (typeof v === 'string') v = /^\d+(\.\d+)?$/.test(v) ? Number(v) : Date.parse(v) / 1000;
    if (!isNum(v)) return null;
    if (v > 1e12) v /= 1000;                       // milliseconds
    return v > 1e9 ? Math.floor(v) : null;         // anything smaller is not a date
  }
  const clamp = v => Math.max(0, Math.min(1, v));

  // ─── /usage ───────────────────────────────────────────────────────────────
  function fromUsage(json) {
    const windows = {};
    let telling = false;
    [['5h', 'five_hour'], ['7d', 'seven_day']].forEach(([win, key]) => {
      const w = json && json[key];
      if (!w || !isNum(w.utilization) || w.utilization < 0) return;
      windows[win] = { util: clamp(w.utilization / 100), reset: toSeconds(w.resets_at || w.resetsAt) };
      if (w.utilization > 0 || windows[win].reset) telling = true;
    });
    // Only nulls, or bare zeros with no reset time: true for an account that
    // never sent a message, and also what an account gets that is told nothing.
    return { blank: !telling, windows };
  }

  // ─── message_limit events and refusals ────────────────────────────────────
  function fromLimits(value, depth) {
    depth = depth || 0;
    if (depth > 6 || value == null) return null;
    if (typeof value === 'string') {
      if (value.length > 200000 || !/"5h|"7d|\\"5h|\\"7d/.test(value)) return null;
      try { return fromLimits(JSON.parse(value), depth + 1); } catch (_) { return null; }
    }
    if (typeof value !== 'object') return null;
    const ws = value.windows;
    if (ws && typeof ws === 'object' && (ws['5h'] || ws['7d'])) {
      const out = {};
      WINS.forEach(win => {
        const w = ws[win];
        if (!w || typeof w !== 'object') return;
        const over = /exceeded/i.test(String(w.status || ''));
        // A window that is out says so even when its number is below 1.
        if (!over && !isNum(w.utilization)) return;
        out[win] = { util: over ? 1 : clamp(w.utilization > 1.5 ? w.utilization / 100 : w.utilization), reset: toSeconds(w.resets_at), over };
      });
      return Object.keys(out).length ? out : null;
    }
    for (const k of Object.keys(value).slice(0, 60)) {
      const hit = fromLimits(value[k], depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  // ─── Which reading wins ───────────────────────────────────────────────────
  // held: {known, util, reset} on screen. src: 'usage' | 'stream'.
  const SAME = 120;                                // resets of one window differ by about a second
  function choose(held, next, src, now) {
    if (!next) return null;
    if (next.reset && next.reset <= now) return null;                       // about a window that is over
    const open = !!(held && held.known && held.reset && held.reset > now);
    if (src === 'usage') return next;                                       // blank answers never get this far
    // The timeline replays earlier replies after a reload: within one window use only
    // grows. A different reset time that is still ahead is a changed window: believe it.
    if (open && next.reset && Math.abs(next.reset - held.reset) <= SAME && next.util < held.util) return null;
    if (open && !next.reset) return next.util < held.util ? null : { util: next.util, reset: held.reset, over: next.over };
    return next;
  }

  // ─── Connect frames ───────────────────────────────────────────────────────
  // 1 flag byte (0 plain, 1 compressed, 2 end of stream), 4 bytes length (big
  // endian), payload. The limits come in small plain frames; the rest is skipped.
  const MAX_FRAME = 256 * 1024;
  function frames() {
    const head = new Uint8Array(5);
    let headLen = 0, left = 0, body = null, at = 0;
    return {
      push(chunk) {
        const out = [];
        let i = 0;
        while (i < chunk.length) {
          if (headLen < 5) {
            head[headLen++] = chunk[i++];
            if (headLen < 5) continue;
            left = head[1] * 0x1000000 + (head[2] << 16) + (head[3] << 8) + head[4];
            body = head[0] === 0 && left <= MAX_FRAME ? new Uint8Array(left) : null;
            at = 0;
          }
          const n = Math.min(left, chunk.length - i);
          if (body) { body.set(chunk.subarray(i, i + n), at); at += n; }
          i += n; left -= n;
          if (left === 0) { if (body) out.push(body); headLen = 0; body = null; }
        }
        return out;
      },
    };
  }

  // One protobuf message -> its fields, or null when the bytes are not one.
  function fields(b) {
    const out = [];
    let i = 0;
    const varint = () => {
      let v = 0, mul = 1;
      for (let n = 0; n < 10; n++) {
        if (i >= b.length) return null;
        const x = b[i++];
        v += (x & 127) * mul; mul *= 128;
        if (x < 128) return v;
      }
      return null;
    };
    while (i < b.length) {
      const tag = varint();
      if (tag == null || tag < 8) return null;
      const no = Math.floor(tag / 8), type = tag % 8;
      if (type === 0) { const v = varint(); if (v == null) return null; out.push({ no, type, v }); }
      else if (type === 1) { if (i + 8 > b.length) return null; out.push({ no, type, v: new DataView(b.buffer, b.byteOffset + i, 8).getFloat64(0, true) }); i += 8; }
      else if (type === 5) { if (i + 4 > b.length) return null; i += 4; }
      else if (type === 2) { const n = varint(); if (n == null || i + n > b.length) return null; out.push({ no, type, v: b.subarray(i, i + n) }); i += n; }
      else return null;
    }
    return out;
  }
  const label = b => (b.length === 2 ? String.fromCharCode(b[0], b[1]) : '');

  // Field numbers may change without notice, so a window is found by its shape:
  // a message holding the label "5h" / "7d" and, beside it, a message with a
  // plausible reset time and a double from 0 to 1.
  function windowIn(b, depth) {
    const got = { reset: null, util: null };
    (function walk(bytes, d) {
      const fs = fields(bytes);
      if (!fs || d > 4) return;
      fs.forEach(f => {
        if (f.type === 1 && got.util == null && f.v >= 0 && f.v <= 1.5) got.util = clamp(f.v);
        else if (f.type === 0 && got.reset == null && f.v > 1.6e9 && f.v < 4.1e9) got.reset = f.v;
        else if (f.type === 2) walk(f.v, d + 1);
      });
    })(b, depth);
    // proto3 leaves a zero out: a reset time with no number beside it is 0%.
    return got.reset ? { util: got.util == null ? 0 : got.util, reset: got.reset, over: false } : null;
  }

  function fromFrame(payload) {
    let near = false;
    for (let i = 0; i + 2 < payload.length && !near; i++) {
      near = payload[i] === 2 && ((payload[i + 1] === 53 && payload[i + 2] === 104) || (payload[i + 1] === 55 && payload[i + 2] === 100));
    }
    if (!near) return null;
    const out = {};
    (function walk(bytes, depth) {
      const fs = depth < 8 ? fields(bytes) : null;
      if (!fs) return;
      const name = fs.filter(f => f.type === 2).map(f => label(f.v)).find(s => WINS.includes(s));
      if (name && !out[name]) {
        const rest = fs.filter(f => f.type === 2 && label(f.v) !== name);
        for (const f of rest) { const w = windowIn(f.v, 0); if (w) { out[name] = w; return; } }
      }
      fs.forEach(f => { if (f.type === 2) walk(f.v, depth + 1); });
    })(payload, 0);
    return Object.keys(out).length ? out : null;
  }

  const api = { WINS, fromUsage, fromLimits, choose, frames, fromFrame, toSeconds };
  root.CTS_Usage = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
