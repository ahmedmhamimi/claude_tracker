# Dev notes

TokenLens is a usage monitor for claude.ai. Since 6.5 it does a few things and has no settings screen, no
plans and no database.

| What | Where on the page | Code |
|---|---|---|
| 5h / 7d usage | sidebar box, floating card, composer row, toolbar popup | `usage-core.js`, `network.js`, `quota.js`, `ui.js`, `popup.*` |
| Stats per reply, chat dates | under replies, sidebar | `content.js`, `session.js` |
| Save this chat (Markdown / PDF / Text / JSON) | top bar, left of Share, chat pages only | `save.js`, `exporter.js`, `exporters.js`, `pdf.js` |
| Continue in a new chat | composer row, and one toast when a chat is about 80% full | `handoff-ui.js`, `handoff.js`, `composer.js` |
| Hide or recolour a surface | the surface's own hover "⋯" | `inline-controls.js` |
| Vamimi Audience line | sidebar, toolbar popup | `audience.js`, `audience-core.js` |

**Removed in 6.5:** Search, History, Save all, Settings, TokenLens Pro (trial, Gumroad license, paywall, the
"visit VamimiAI to unlock" trade) and everything about Diagrams. Every remaining feature is free.
`background.js` `clearLeftovers()` deletes their data on update, including the IndexedDB `tokenlens`, which
held a search index of chat text.

## iso-*.js files are generated copies
Chrome injects a given file only once per page, even when it appears in both a MAIN-world
and an ISOLATED-world content script entry. safe.js, features.js, endpoints.js, messages.js
and shared.js are needed in BOTH worlds, so the ISOLATED entries load byte-identical copies
named iso-<name>.js. After editing one of those five files, refresh the copies:

    for f in safe features endpoints messages shared; do cp $f.js iso-$f.js; done

## Load order (manifest.json)
1. bridge.js                       ISOLATED, document_start
2. iso-safe, iso-features, bridge2 ISOLATED, document_start
3. safe ... content.js             MAIN, document_start (hooks.js after state.js; rpc-main.js after network.js)
4. messages ... boot.js            ISOLATED, document_idle (boot.js must stay last)

## Account switching (network.js)
resetAccountState() wipes numbers, headers, timers and backoff when the org changes or the
user signs out. Usage requests started under an older "epoch" are discarded when they finish.

## Usage readings (usage-core.js decides, network.js fetches, quota.js / ui.js show)
**No answer is not zero.** `CTS.known[win]` says whether anyone has told us a window's number; if not, every surface
shows a dash. Never write 0 for "unknown", on screen or in storage (null there).

| Source | Scale | Notes |
|---|---|---|
| `GET /usage` | percent, 1 = 1% | the authority on paid plans. **On Free every field is null** (since Aug 2026) |
| `message_limit` in a `/completion` or `/retry_completion` reply | fraction, reset in unix s | the only source on Free. `exceeded_limit` means 100% even below 1 |
| `StreamTimeline` (newer interface, Connect + protobuf) | fraction | no public schema: windows are found by shape, not by field number |
| JSON body of a refused message | fraction | the same windows, sometimes as JSON inside a string |

- The 6.4 bug: a Free reply said 42%, the reconcile asked `/usage`, got null, and painted 0%. A blank `/usage`
  now changes nothing; a number stays until its own window ends (then 0% is true) or a newer one arrives.
- Before the first reply on Free the box says that the numbers come with the next one (`CTS._blank`).
- Within one window the stream only counts up: the timeline replays old replies after a reload.
- Only the organization being chatted in counts (`lastActiveOrg` cookie, or a chat request). Requests to a second
  organization used to look like an account switch and wiped the numbers. `cts_by_org` keeps the last numbers of 5 accounts.
- Third-party write-up of the formats: https://claude-monitor.com/claude-usage-limits-sse-to-protobuf
- Reset countdowns use server time from the `Date` header (`CTS.clockSkewMs`).
- A reading is shared with every other claude.ai tab of the same account over `BroadcastChannel('cts-usage-v1')`.

**Accounts Claude sends no numbers for (`CTS.quotaMode`, network.js).** `unknown` until evidence, `live` once any
real number arrives, `none` when a reply finished cleanly and, 6 s later, a forced `/usage` answer also had no
numbers (a failed request is not evidence; 404 counts). `none` is persisted per org as `cts_quota_none`, shows
dashes, polls every 5 min, and tells the person once a week per account (`notice.js`).
QA: `chrome.storage.local.set({ cts_quota_none: { org: '<org id>', at: Date.now() } })` + reload.

## Surfaces (ui.js `applyPrefs`, inline-controls.js)
`settings.ui.*` has one switch per surface and `theme.*` the bar colour; the hover "⋯" writes them. The MAIN world
applies them as `<html data-ct-off="...">` + CSS, never by removing nodes, so self-healing injection does not fight
them. A hidden surface leaves a dashed "Show …" chip (`.cts-ghost`) in its place: with no settings screen, that chip
is the only way back, so never hide a surface without one.

The usage widgets carry a flex-shrink/min-width guard so that opening an artifact panel cannot squeeze them.

**Overlap (content.js `keepClear`).** The box is first in the sidebar, where claude.ai and other extensions float small
controls. Every 2 s it looks for a small foreign element over its first line; seen twice, the box pads itself down
until clear, and back when it is gone.

## Vamimi Audience (audience.js, audience-core.js)
A QR code and link that build an email list. The line in the sidebar asks a question many people can say yes to and
changes about weekly: 2 days shown, 5 quiet, next pitch. Quiet for 14 days after a visit and 30 after "Not now"; "Don't show
these again" is for good. It never opens by itself. Pitches, timing and the reasons: top of `audience-core.js`.

Rules, from the Chrome Web Store's ads and Limited Use policies: never choose who sees it, or what it says, from
chats or usage; always say who makes it; always removable; never unlock anything in exchange for a visit.

Visits carry `utm_source=tokenlens` and `utm_campaign=<sidebar|popup|shared>_<made|list|launch|talk|shop>`.
To see the line at once: `chrome.storage.local.set({ cts_days: ['a', 'b', 'c'], cts_aud: { i: 0 } })`, then reload
(`i` picks the pitch).
