/**
 * dsh-plugin-btw — browser half.
 *
 * `/btw <question>` typed into the composer opens a centered overlay card and
 * streams an answer that is computed from the session's *completed* turns only.
 * Nothing about the exchange enters the conversation: the line is claimed by a
 * `/` trigger source (so the composer never sends it as a message) and the answer
 * arrives over the plugin's own `/api/btw.ask` route. The exchanges themselves
 * are persisted by the host in `storages/btw/<sessionId>.jsonl`, so this module
 * *loads* a thread rather than owning it: reopen the card after a refresh and the
 * history is still there, page by page, all the way back.
 *
 * One registration, two gestures, a chip between them, and two selection shortcuts:
 *
 * - a selection inside the answer floats a `追问` pill under it. Picking it
 *   closes the card and seeds the composer with a claimed `/随问` chip plus the
 *   host's own quote capsule, focused with the caret after it. Nothing is sent:
 *   the next Enter belongs to the user, who can append a question outside the
 *   capsule (the passage itself is atomic) or remove the capsule entirely. On
 *   submit the quote is expanded back to its plain text, so the question stays
 *   what it was before the capsule existed. A persisted chip is rebuilt on
 *   reload through the source's `matchClaim`.
 *
 * - in the main conversation the host owns the selection pill (its `引用文本`
 *   action). This module appends a `随问` action to that pill through the
 *   public `conversation.chat.selection-actions` child slot. It runs the same
 *   seed against that conversation's own composer and still sends nothing. A
 *   refusal leaves the host's selection and pill alone and raises a transient
 *   notice; hosts without the child slot simply never show the action.
 *
 * - a `/` trigger *source* owns every `/btw` line. A submitted line arrives in
 *   `matchEnter` with the whole trimmed draft, so it can be claimed with
 *   `'handled'` and never sent as a message: bare `/btw` reopens the last
 *   exchange, `/btw <question>` starts the request.
 * - the same source owns the `/` menu row through `candidates()`, and a pick
 *   installs a *command claim*. The composer turns the typed `/bt` into the
 *   shell's own command chip reading `/随问`, the way `/goal` becomes `/目标`
 *   (`claim.token` is both the chip's face and the spelling the draft carries).
 *   Picking runs nothing: `Tab` or a click only fills the chip in, and the
 *   `Enter` after it hands the text behind the chip to the claim's `submit` —
 *   a question when there is text, the newest exchange when there is none.
 *   A *contribution* cannot express that split: its `ui.run` is the menu's
 *   execute hook, so accepting `/bt` with `Tab` would run the command.
 *   Deleting the chip leaves its literal `/随问` text behind; that spelling is
 *   deliberately not ours, so it goes out as an ordinary message.
 *
 * Keyboard: `Esc` closes from anywhere; after clicking the card, `[` / `]` walk
 * the thread. `Tab`, `Space` and printable keys typed into the composer are never
 * taken by the card — an overlay that eats Tab breaks slash-command completion,
 * and one that eats Space breaks the question itself. Copying is the footer
 * button's job only: a bare `c` was invisible (nothing said whether it worked)
 * and a bare `x` cleared the thread with no confirmation, so both are gone.
 */

/**
 * Everything below runs inside this IIFE on purpose. The host concatenates
 * every plugin bundle into one combo script, so a top-level `const` here shares
 * a scope with every other plugin's top-level declarations. `PLUGIN_ID` and
 * `CSS` are common enough that a duplicate declaration makes the whole combo
 * script a SyntaxError, and then *every* plugin in the batch fails to register
 * (the page never boots).
 */
;(() => {
/**
 * Module factory id: it MUST equal `package.json`'s `name`. The client module
 * system matches `__ModuleLoader__.load({ id })` against the package name the
 * Loader mounted; any other value leaves this whole client half unregistered
 * (`already executed without registering …`) and the plugin silently loses its
 * UI. `scripts/module-id-check.mjs` enforces the equality in the `syntax` CI
 * job.
 */
const PLUGIN_ID = '@pipefactory/dsh-plugin-btw'

/** Host route; document-relative like every other app route in the shell. */
const ASK_ROUTE = '/api/btw.ask'

/** Route serving pages of the persisted record file. */
const HISTORY_ROUTE = '/api/btw.history'

/**
 * Read-only route for one record's superseded answers.
 *
 * The page routes carry only `attemptCount`; the old answer texts are fetched
 * for the one record the reader is flipping through, on demand.
 */
const ATTEMPTS_ROUTE = '/api/btw.attempts'

/**
 * Route that marks (or unmarks) one record as the end of its segment.
 *
 * A tail is a property of the record itself, not a line between two records: the
 * question that closes a subject owns the boundary, which is what lets the matrix
 * draw the gap after that bar and the model stop replaying everything before it.
 */
const TAIL_ROUTE = '/api/btw.tail'

/**
 * Route that writes one exchange to a markdown file in the OS temp directory.
 *
 * The browser cannot write there itself, so the host does it and hands back the
 * path and file name; the same bytes then become a `File` the composer attaches.
 */
const EXPORT_ROUTE = '/api/btw.export'

/** Global side-question defaults: follow the Session, or one pinned route. */
const SETTINGS_ROUTE = '/api/btw.settings'

/** Provider/model catalog for the gear menu. */
const MODELS_ROUTE = '/api/btw.models'

/** How long the export button keeps a result glyph before falling back. */
const EXPORT_FEEDBACK_MS = 1500

/**
 * How long the export button must be held for the gesture to mean "download"
 * instead of the click that attaches the file. 500ms is the platform long-press
 * convention; the visual bar starts a little later so an ordinary click never
 * flashes it.
 */
const HOLD_MS = 500

/** How long after pointerdown the hold progress becomes visible. */
const HOLD_ARM_MS = 120

/** How far the pointer may drift before the hold counts as cancelled. */
const HOLD_MOVE_PX = 8

/** Gap between the selection's last line and the floating `追问` pill. */
const FOLLOW_GAP_PX = 8

/**
 * Block-level tags whose boundaries survive as line breaks when a selection is
 * projected back to text. The answer is markdown, so nearly everything that
 * matters arrives as HTML; keeping the list explicit is what stops two
 * neighbouring paragraphs from fusing into one sentence.
 */
const FOLLOW_BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
  'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL',
])

/** Table cells are separated by a tab, rows by a line break. */
const FOLLOW_CELL_TAGS = new Set(['TD', 'TH'])

/**
 * Renderer chrome that must never become part of a quoted question: KaTeX's
 * hidden MathML copy, screen-reader-only labels, framework markers, and the
 * code block's own copy button. Selecting a formula or a code fence otherwise
 * doubles the math or smuggles 「复制」 into the composer.
 */
const FOLLOW_EXCLUDED = [
  '.katex-mathml',
  '.sr-only',
  '[hidden]',
  '[data-text-interaction-exclude]',
  '[aria-hidden="true"]:not(.katex-html)',
  'button',
].join(', ')

/**
 * How many records one page holds. The card loads the newest page first and asks
 * for the previous one only when the reader walks past its oldest entry, so a
 * session with thousands of exchanges still opens instantly.
 */
const PAGE_SIZE = 200

/** Overlay entry id; a fresh id adds to the layer instead of replacing a cell. */
const OVERLAY_ID = 'btw.card'

/** Style tag marker, so a reload never stacks duplicates. */
const STYLE_TAG = 'dsh-plugin-btw/css'

/**
 * The spelling a picked `/btw` claims. It is both the chip's face (the shell
 * renders `claim.token.trimEnd()`) and the text the composer keeps in the draft,
 * so the question typed behind the chip is everything after this prefix. Chinese
 * matches the shell's own claim tokens (`/goal` claims `/目标`); the trailing
 * space is the argument separator the chip edit inserts.
 */
const CLAIM_TOKEN = '/随问 '

/**
 * Mirrors of the host's image ceilings, used only to refuse the obvious cases
 * before a round trip. The route re-checks with the real, mount-time limits —
 * these two numbers are the composer's quick answer, not the enforcement point.
 */
const MAX_IMAGE_ITEMS = 20
const MAX_IMAGE_BYTES = 200 * 1024 * 1024

/** Mirrors the store's attempts cap, so the in-memory count never overshoots. */
const RETRY_ATTEMPTS_LIMIT = 5

/** Button feedback states: idle, success, failure, and a downloaded hold. */
const COPY_IDLE = 'idle'
const COPY_DONE = 'done'
const COPY_FAILED = 'failed'
const DOWNLOADED = 'downloaded'

/** How long the button keeps a result label before falling back to 「复制」. */
const COPY_FEEDBACK_MS = 1500

/**
 * Copy text, reporting whether it actually happened.
 *
 * The Clipboard API is tried first; it rejects in insecure contexts, when the
 * document lacks transient user activation, and when a permission policy denies
 * it. Falling back to the hidden-textarea + `execCommand('copy')` path is what
 * the shell's own copy buttons do, and it is the only path left on browsers that
 * never shipped `navigator.clipboard`. A `false` return is reported to the user
 * instead of being swallowed.
 * @param text - what to copy.
 * @returns true when some path reported success.
 */
const copyText = async (text) => {
  try {
    if (typeof navigator?.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Denied or unavailable: fall through to the legacy path.
  }
  const exec = typeof document.execCommand === 'function' ? document.execCommand.bind(document) : undefined
  if (exec === undefined) return false
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.left = '-9999px'
    document.body.appendChild(area)
    area.select()
    try {
      return exec('copy')
    } finally {
      area.remove()
    }
  } catch {
    return false
  }
}

/**
 * Project one answer-area selection back to the text a reader actually sees.
 *
 * `Range.toString()` would keep renderer chrome and fuse block boundaries, so
 * the fragment is cloned, the chrome is removed, and the clone is walked once
 * with explicit block/cell separators. The result is what the composer gets:
 * line breaks between paragraphs and list items, tabs between table cells, and
 * no hidden math or copy-button labels.
 * @param range - selection range inside the card's answer body.
 * @returns normalized, trimmed visible text (possibly empty).
 */
const answerTextOf = (range) => {
  const holder = document.createElement('div')
  holder.append(range.cloneContents())
  for (const node of holder.querySelectorAll(FOLLOW_EXCLUDED)) node.remove()
  let text = ''
  const walk = (node) => {
    if (node.nodeType === 3) {
      text += node.data
      return
    }
    if (node.nodeType !== 1) return
    if (node.tagName === 'BR') {
      text += '\n'
      return
    }
    const block = FOLLOW_BLOCK_TAGS.has(node.tagName)
    const cell = FOLLOW_CELL_TAGS.has(node.tagName)
    if (block) text += '\n'
    for (const child of node.childNodes) walk(child)
    if (cell) text += '\t'
    else if (block) text += '\n'
  }
  for (const child of holder.childNodes) walk(child)
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/**
 * Theme-following styles. Every colour, radius and shadow comes from the shell's
 * `--dsw-*` token table (`@deepseek-ai/dsh-client-ui-theme`): the tokens are
 * declared on `body` and re-resolved by the browser, so light/dark switches and
 * third-party themes are followed with no JS subscription and no re-render.
 *
 * The card borrows the *floating-surface* material (`--dsw-specific-menu`, the
 * family shell menus use — translucent plus backdrop blur) rather than a solid
 * settings card: a side question is a light layer over the conversation, not a
 * modal. No scrim, and clicking outside leaves it open on purpose — the answer
 * must not vanish on a stray click.
 *
 * Fallbacks are for the one case where the token sheets never loaded (a broken
 * shell bundle); they use CSS system colours (`Canvas`, `CanvasText`,
 * `GrayText`) so even then the card follows the OS scheme instead of pinning a
 * dark palette — which is exactly how this card used to fail in light mode.
 */
const CSS = `
.btw-layer{position:fixed;inset:0;z-index:40;display:flex;align-items:flex-start;justify-content:center;pointer-events:none;padding:8vh 16px 16px;box-sizing:border-box}
.btw-stack{display:flex;flex-direction:column;gap:10px;width:min(760px,100%)}
.btw-card{box-sizing:border-box;pointer-events:auto;width:100%;max-height:78vh;display:flex;flex-direction:column;gap:10px;padding:16px 18px;border-radius:var(--dsw-radius-lg,14px);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-specific-menu,Canvas);-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,none);backdrop-filter:var(--dsw-menu-backdrop-filter,none);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:var(--dsw-elevation-panel,0 12px 32px rgba(0,0,0,.22));font-size:13px;line-height:1.6}
/* Action failures (export, upload, tail write) surface in their own panel under
   the card instead of inside the answer area: they are about the button, not
   about what the model said, and an inline line there reads as part of the
   answer. It stays until it is dismissed — a failure that disappears on its own
   is one the reader may never see. */
.btw-err{pointer-events:auto;display:flex;align-items:flex-start;gap:10px;padding:9px 10px 9px 12px;border-radius:var(--dsw-radius-md,12px);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 38%,transparent);border-left:3px solid var(--dsw-alias-state-error-primary,#ec1313);background:var(--dsw-alias-bg-layer-2,Canvas);box-shadow:var(--dsw-elevation-soft,0 6px 18px rgba(0,0,0,.16));color:var(--dsw-alias-label-primary,CanvasText)}
.btw-err .btw-err-title{flex:none;font-size:12px;font-weight:600;line-height:1.5;color:var(--dsw-alias-state-error-primary,#ec1313);white-space:nowrap}
.btw-err .btw-err-body{flex:1 1 auto;min-width:0;font-size:12px;line-height:1.5;word-break:break-word}
.btw-err .btw-err-close{flex:none;width:18px;height:18px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary,GrayText);cursor:pointer;font:inherit;font-size:13px;line-height:1}
.btw-err .btw-err-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));color:var(--dsw-alias-label-primary,CanvasText)}
.btw-head{display:flex;align-items:center;gap:8px;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-head .btw-spacer{flex:1}
/* The gear is the one settings entry left in the header: it sets defaults for
   future asks. The model that produced *this* answer lives in the version
   strip below, next to the version it belongs to. */
.btw-gear{position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,GrayText);cursor:pointer;transition:background-color 140ms ease,color 140ms ease}
.btw-gear:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));color:var(--dsw-alias-label-primary,CanvasText)}
.btw-gear-set::after{content:"";position:absolute;top:1px;right:1px;width:4px;height:4px;border-radius:50%;background:var(--dsw-alias-state-business-primary,#4176e6);box-shadow:0 0 0 1.5px var(--dsw-specific-menu,Canvas)}
/* The answer version strip. It sits between the question and the scrolling
   answer: the count and the model byline are on every record; a record with
   more than one version adds the transport keys. The keys are real icons (16px
   medium chevrons) so a disabled pair stays legible; one structural cue only —
   a hairline on each side, no box. */
.btw-versions{display:flex;align-items:center;min-height:24px;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-vnav{display:flex;flex:none;align-items:center;gap:2px}
.btw-vbtn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#555);font:inherit;line-height:1;cursor:pointer;transition:background-color 140ms ease,color 140ms ease}
.btw-vbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));color:var(--dsw-alias-label-primary,CanvasText)}
.btw-vbtn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}
.btw-vbtn[aria-disabled="true"]{opacity:.35;cursor:default}
.btw-vbtn[aria-disabled="true"]:hover{background:transparent;color:var(--dsw-alias-label-secondary,#555)}
.btw-vrule{flex:1 1 0;min-width:0;height:1px;background:var(--dsw-alias-border-l3,rgba(128,128,128,.35));opacity:.9;margin:0 10px}
.btw-vcenter{display:flex;align-items:center;gap:6px;min-width:0;flex:0 1 auto;white-space:nowrap}
.btw-vcount{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-vcount b{font-weight:600;color:var(--dsw-alias-label-secondary,#555)}
.btw-vdot{flex:none;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-vmodel{min-width:0;max-width:240px;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-tertiary,GrayText)}
@media (max-width:520px){.btw-vrule{margin:0 6px}.btw-vmodel{max-width:160px}}
.btw-warning{margin-top:-2px;font-size:11px;line-height:1.5;color:var(--dsw-alias-state-warn-label,#b45309)}
/* The menu is portaled into the card's own overlay layer, so it shares that
   layer's stacking context instead of competing with it from <body>. */
.btw-menu{box-sizing:border-box;pointer-events:auto;position:fixed;z-index:1300;display:flex;flex-direction:column;gap:2px;overflow:auto;padding:5px;border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,Canvas);box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.24));color:var(--dsw-alias-label-primary,CanvasText);font-size:12px;line-height:1.45}
.btw-menu-caption{padding:4px 7px 6px;font-size:10px;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-menu-error{margin:0 0 4px;padding:6px 7px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.06));color:var(--dsw-alias-state-error-primary,#d92b2b);font-size:11px}
.btw-menu-cell{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:5px 7px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.btw-menu-cell:hover:not([disabled]):not([aria-disabled="true"]){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.btw-menu-cell[disabled],.btw-menu-cell[aria-disabled="true"]{opacity:.45;cursor:default}
.btw-menu-cell-label{flex:none;color:var(--dsw-alias-label-secondary,#555)}
.btw-menu-cell-value{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right}
.btw-menu-chevron{flex:none;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-menu-option{display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:5px 7px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.btw-menu-option:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.btw-menu-option[disabled]{opacity:.5;cursor:default}
.btw-menu-option-copy{display:flex;flex:1;flex-direction:column;min-width:0}
.btw-menu-option-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.btw-menu-option-sub{font-size:10px;color:var(--dsw-alias-label-tertiary,GrayText);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.btw-menu-check{flex:none;color:var(--dsw-alias-state-business-primary,#4176e6)}
.btw-menu-search{box-sizing:border-box;width:100%;margin:2px 0 4px;padding:5px 7px;border:0;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:inherit;font:inherit;outline:none}
.btw-menu-group{display:flex;flex-direction:column}
.btw-menu-group-label{padding:5px 7px 2px;font-size:10px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-menu-status{padding:7px;color:var(--dsw-alias-label-tertiary,GrayText);font-size:11px}
.btw-menu-warning{padding:5px 7px;color:var(--dsw-alias-state-warn-label,#b45309);font-size:11px}
.btw-menu-follow{border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:0;margin-bottom:2px}
.btw-question{display:flex;justify-content:flex-end}
.btw-question .btw-bubble{max-width:84%;font-weight:600;font-size:14px;line-height:1.45;white-space:pre-wrap;word-break:break-word;padding:8px 12px;border-radius:12px 12px 4px 12px;background:var(--dsw-specific-bubble,#eef5ff);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
/* Attached material rides under the question, in the same right-aligned column:
   it belongs to that question, not to the answer. One chip per attachment with
   its name and size spelled out — the composer draws them as icons, and an icon
   does not survive into a paragraph of prose that gets copied or exported. */
.btw-attachments{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}
.btw-chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:2px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-secondary,#555);font-size:11px;line-height:1.7}
.btw-chip-image{border-style:dashed}
.btw-chip-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:280px}
.btw-chip-meta{flex:none;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-body{overflow:auto;min-height:48px;max-height:56vh;padding-right:4px}
.btw-answer{white-space:pre-wrap;word-break:break-word}
/* The platform renderer sizes itself from --dsw-font-markdown-base, and that
   token is already computed on body (it inlines --dsh-content-font-size at
   declaration time), so overriding the source variable down here changes
   nothing. Override the derived token itself to keep the card at 13px. */
.btw-md{--dsw-font-markdown-base:400 13px/1.62 var(--dsw-font-family,system-ui);min-width:0}
.btw-md > :first-child{margin-top:0}
.btw-md > :last-child{margin-bottom:0}
.btw-thinking{color:var(--dsw-alias-label-tertiary,GrayText);font-style:italic}
.btw-error{color:var(--dsw-alias-state-error-primary,#d92b2b);white-space:pre-wrap;word-break:break-word}
.btw-empty{color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-note{margin-top:2px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,GrayText)}
.btw-foot{display:flex;align-items:center;gap:12px;font-size:11px;color:var(--dsw-alias-label-tertiary,GrayText);border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));padding-top:8px}
.btw-foot button{pointer-events:auto;font:inherit;font-size:11px;padding:2px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:transparent;color:inherit;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
.btw-foot button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15))}
.btw-foot .btw-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}
.btw-foot .btw-actions button{flex:1 1 0;min-width:72px;text-align:center}
.btw-foot button.btw-copy-ok{background:var(--dsw-static-green-500-a12,rgba(34,197,94,.12));border-color:var(--dsw-alias-state-success-primary,#22c55e);color:var(--dsw-alias-label-primary,CanvasText);font-weight:600;animation:btw-pop 180ms ease-out}
.btw-foot button.btw-copy-ok .btw-mark{color:var(--dsw-alias-state-success-primary,#22c55e)}
.btw-foot button.btw-copy-ok:hover{background:var(--dsw-static-green-500-a12,rgba(34,197,94,.12))}
.btw-foot button.btw-copy-failed{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.05));border-color:var(--dsw-alias-state-error-primary,#d92b2b);color:var(--dsw-alias-state-error-primary,#d92b2b);font-weight:600;animation:btw-pop 180ms ease-out}
.btw-foot button.btw-copy-failed:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.05))}
.btw-foot button.btw-export{position:relative;overflow:hidden;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
.btw-foot button.btw-export.btw-hold::after{content:'';position:absolute;left:0;right:0;bottom:0;height:2px;background:currentColor;opacity:.45;transform-origin:left;transform:scaleX(0);pointer-events:none;animation:btw-hold ${HOLD_MS - HOLD_ARM_MS}ms linear ${HOLD_ARM_MS}ms forwards}
.btw-foot button.btw-export-ok{background:var(--dsw-static-green-500-a12,rgba(34,197,94,.12));border-color:var(--dsw-alias-state-success-primary,#22c55e);color:var(--dsw-alias-label-primary,CanvasText);font-weight:600;animation:btw-pop 180ms ease-out}
.btw-foot button.btw-export-ok .btw-mark{color:var(--dsw-alias-state-success-primary,#22c55e)}
.btw-foot button.btw-export-ok:hover{background:var(--dsw-static-green-500-a12,rgba(34,197,94,.12))}
.btw-foot button.btw-export-failed{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.05));border-color:var(--dsw-alias-state-error-primary,#d92b2b);color:var(--dsw-alias-state-error-primary,#d92b2b);font-weight:600;animation:btw-pop 180ms ease-out}
.btw-foot button.btw-export-failed:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.05))}
.btw-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.btw-foot .btw-spacer{flex:1}
.btw-foot .btw-hint{color:var(--dsw-alias-label-tertiary,GrayText)}
/* The selection follow-up pill. It is not part of the card: the answer body is
   a scrolling box, and a pill anchored to a line inside it would be clipped.
   It borrows the shell's floating-action material (the same tokens the chat
   area's own selection action uses), so it reads as a transient gesture rather
   than a second card control. */
.btw-follow{position:fixed;z-index:1200;box-sizing:border-box;pointer-events:auto;padding:5px 10px;border:0;border-radius:999px;background:var(--dsw-alias-button-floating-fill,var(--dsw-alias-bg-layer-2,Canvas));box-shadow:var(--dsw-elevation-panel,0 6px 18px rgba(0,0,0,.16));color:var(--dsw-alias-label-primary,CanvasText);font:var(--dsw-font-xs-13,13px/1.4 var(--dsw-font-family,system-ui));cursor:pointer;user-select:none;-webkit-user-select:none;transition:background-color 140ms ease}
.btw-follow:hover{background:var(--dsw-alias-button-floating-hover,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15)))}
.btw-follow:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}
.btw-card:focus{outline:none}
/* The main conversation's selection pill belongs to the host; this is only
   the secondary action appended inside it. Its metrics copy the host's own
   action so "引用文本" and "随问" read as one control. */
.btw-selection-action{padding:5px 10px;border:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:var(--dsw-font-xs-13,13px/1.4 var(--dsw-font-family,system-ui));white-space:nowrap;cursor:pointer}
.btw-selection-action:focus-visible{background:var(--dsw-alias-button-floating-hover,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15)))}
@media (hover:hover){.btw-selection-action:hover{background:var(--dsw-alias-button-floating-hover,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15)))}}
/* Fallback notice for a host whose primitives do not export Toast. A host
   that ships the supported selection slot renders its own top-centre banner;
   this one keeps the same copy, lifetime and click-through behaviour. */
.btw-notice{position:fixed;z-index:1300;top:12px;left:50%;transform:translateX(-50%);max-width:min(520px,calc(100vw - 32px));box-sizing:border-box;padding:8px 12px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.24));font-size:13px;line-height:1.5;text-align:center;pointer-events:none;animation:btw-pop 180ms ease-out}
.btw-foot button[disabled]{opacity:.35;cursor:default}
.btw-foot button[disabled]:hover{background:transparent}
.btw-caret{display:inline-block;width:7px;height:13px;margin-left:2px;vertical-align:-2px;background:currentColor;opacity:.7;animation:btw-blink 1s steps(2,start) infinite}
/* The matrix: one bar per exchange, in order, filling the card's width. Bars are
   all the same colour and size — this strip is a position map, not a chart, so
   nothing here encodes anything but "the n-th question". Only the current bar is
   filled with the label colour: that is the one thing the reader has to find.
   Segments are separated by a gap plus a hairline standing where the tail is, and
   the tail is expressed once (line) rather than twice (line + highlight). */
.btw-strip{position:relative;display:block}
.btw-track{display:flex;align-items:center;gap:4px;overflow-x:auto;overflow-y:hidden;padding:2px 0;scrollbar-width:none}
.btw-track::-webkit-scrollbar{display:none}
.btw-bar{flex:0 0 auto;width:16px;height:24px;padding:0;border:0;border-radius:2px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));cursor:pointer;transition:background-color 140ms ease}
.btw-bar:hover{background:var(--dsw-alias-border-l3,rgba(128,128,128,.35))}
.btw-bar.btw-bar-current{background:var(--dsw-alias-label-primary,CanvasText)}
.btw-bar.btw-bar-current:hover{background:var(--dsw-alias-label-primary,CanvasText)}
.btw-gap{flex:0 0 auto;width:12px;align-self:center;display:flex;align-items:center;justify-content:center}
.btw-gap::before{content:"";width:1px;height:24px;background:var(--dsw-alias-border-l3,rgba(128,128,128,.35))}
.btw-strip.btw-strip-empty{border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:2px;height:24px;box-sizing:border-box}
.btw-tip{position:absolute;z-index:2;top:calc(100% + 4px);max-width:280px;padding:6px 8px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-alias-bg-layer-2,Canvas);box-shadow:var(--dsw-elevation-soft,0 6px 18px rgba(0,0,0,.16));color:var(--dsw-alias-label-primary,CanvasText);font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word;pointer-events:none}
.btw-tip .btw-tip-meta{display:block;margin-top:2px;color:var(--dsw-alias-label-tertiary,GrayText);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.btw-foot button.btw-tail-on{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 14%,transparent);border-color:var(--dsw-alias-state-business-primary,#4176e6);color:var(--dsw-alias-label-primary,CanvasText);font-weight:600;animation:btw-pop 180ms ease-out}
.btw-foot button.btw-tail-on:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 22%,transparent)}
@keyframes btw-blink{to{visibility:hidden}}
@keyframes btw-pop{0%{transform:scale(.96)}60%{transform:scale(1.03)}100%{transform:scale(1)}}
@keyframes btw-hold{to{transform:scaleX(1)}}
@media (prefers-reduced-motion:reduce){.btw-foot button.btw-export.btw-hold::after{animation:none;transform:scaleX(.7);opacity:.3}}
`

window.__ModuleLoader__.load({
  id: PLUGIN_ID,
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement

    /**
     * The host's tooltip primitive, when it ships one.
     *
     * Test for absence, not `typeof`: an export may be a `React.memo(...)`
     * object rather than a function — the exact trap `MarkdownText` fell into.
     */
    const Tooltip = primitives?.Tooltip

    /** Hover delay; the shell pauses the same amount before showing a tooltip. */
    const TIP_DELAY_MS = 500

    /** Long menu descriptions wrap instead of running across the card. */
    const TIP_MAX_WIDTH = 320

    /** Refusal notice hold; the host Toast adds its own one-second fade. */
    const NOTICE_HOLD_MS = 3000
    /** The fallback notice has no host stylesheet, so it waits out a fade itself. */
    const NOTICE_FADE_MS = 1000
    /** The plugin's key inside the host's conversation selection pill. */
    const SELECTION_ACTION_ID = 'btw.selection'

    /**
     * Put a tooltip on one button without adding a DOM wrapper.
     *
     * `Tooltip` clones its child and merges handlers/ref, so the button keeps
     * its flex slot and its `ref` (the gear menu is anchored to that node).
     * The hidden text is what a screen reader hears as the description:
     * `Tooltip` only puts its bubble in the DOM while open, so without it the
     * explanation would exist for the mouse but not for assistive tech. On a
     * host without `Tooltip`, fall back to the native `title`, which carries
     * both the hover tooltip and the description.
     * @param props - label, preferred side, and the button element to wrap.
     * @returns the button, wrapped in a tooltip when the host provides one.
     */
    function WithTip(props) {
      const id = React.useId()
      const button = props.children
      if (Tooltip === undefined || Tooltip === null) {
        return React.cloneElement(button, { title: props.label })
      }
      const prior = button.props['aria-describedby']
      return h(React.Fragment, null,
        h('span', { id, hidden: true }, props.label),
        h(Tooltip, {
          label: props.label,
          side: props.side ?? 'top',
          delayMs: TIP_DELAY_MS,
          focusDelayMs: 0,
          portal: true,
          maxWidth: TIP_MAX_WIDTH,
          // A transiently disabled button fires no pointer events; turning the
          // tooltip off too keeps that state free of a bubble even on browsers
          // that do dispatch events for disabled controls.
          disabled: button.props.disabled === true,
        }, React.cloneElement(button, {
          'aria-describedby': prior === undefined ? id : `${prior} ${id}`,
        })))
    }

    /* ------------------------------------------------------------------ */
    /* Thread state: paged from the record file, per session.             */
    /* ------------------------------------------------------------------ */

    /**
     * Loaded records and paging state per session.
     *
     * `items` is oldest-first, so the newest exchange is the last entry; `index`
     * in the snapshot counts back from it. `hasOlder` says whether the file holds
     * records older than `items[0]`, which only becomes reachable by walking to
     * the oldest loaded entry.
     * @type {Map<string, {items: Array<object>, hasOlder: boolean, loaded: boolean, loading: (Promise<object>|null), loadingOlder: boolean, live: number}>}
     */
    const states = new Map()

    /**
     * Live requests, one per session. Asking again in the same session
     * supersedes that session's request; other sessions keep streaming.
     * @type {Map<string, { controller: AbortController, exchange: object }>}
     */
    const activeBySession = new Map()

    /**
     * Plugin context, captured when the card is installed.
     *
     * Module-level helpers (export, composer plumbing) need services at call
     * time, and the card component cannot receive the context as a prop: the
     * overlay slot renders it with no arguments.
     */
    let pluginCtx = undefined

    const initialSnapshot = (sessionId = '') => ({
      open: false,
      sessionId,
      index: 0,
      total: 0,
      hasOlder: false,
      question: '',
      attachments: [],
      answer: '',
      phase: 'idle',
      error: '',
      model: '',
      provider: '',
      effort: '',
      warning: '',
      errorCode: '',
      attemptCount: 0,
      attemptsLoaded: false,
      versionIndex: 0,
      versionCount: 1,
      versionFailed: false,
      retrying: false,
      tail: false,
      tailing: false,
      strip: [],
      exporting: false,
      actionError: null,
      notice: null,
      // Which exchange the card is currently looking at: the newest one, a
      // durable record by id, or (for an in-memory pending exchange) an offset
      // back from the newest. Keeping the id lets a record stay put when a
      // background answer arrives while the reader is away.
      cursor: { mode: 'newest' },
    })

    /**
     * Per-session card state. The rendered card reads one immutable snapshot:
     * the card of the session currently displayed in the main conversation
     * (or, on an older host without the visibility signals, the most recently
     * opened card). Writes for hidden sessions update their record silently so
     * their background streams stay current without waking React.
     * @type {Map<string, object>}
     */
    const cards = new Map()

    /** Most recently opened card, used only when the host cannot report visibility. */
    let lastOpenedSessionId = ''

    /** Session whose card is currently allowed to be on screen; '' means none. */
    let shownSessionId = ''

    /** Whether the host visibility signals were available at the last check. */
    let bound = false

    let noticeSeq = 0
    let notice = null
    const listeners = new Set()

    /**
     * Card record of one session, created on first use.
     * @param sessionId - addressed session.
     * @returns the mutable state record.
     */
    const cardOf = (sessionId) => {
      let card = cards.get(sessionId)
      if (card === undefined) {
        card = initialSnapshot(sessionId)
        cards.set(sessionId, card)
      }
      return card
    }

    const emptySnapshot = () => ({ ...initialSnapshot(''), notice })
    let snapshot = emptySnapshot()

    /** Notify React subscribers. */
    const emit = () => {
      for (const listener of [...listeners]) listener()
    }

    /** Recompute the immutable snapshot shown to the mounted card. */
    const rebuildShown = () => {
      snapshot = shownSessionId === ''
        ? emptySnapshot()
        : { ...cardOf(shownSessionId), notice }
    }

    /**
     * Write a patch into one session's card. Only the shown session's snapshot
     * changes (and notifies); hidden sessions keep their state for later.
     * @param sessionId - addressed session.
     * @param patch - fields to merge into that card's record.
     */
    const publishCard = (sessionId, patch) => {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const next = { ...cardOf(sessionId), ...patch, sessionId }
      cards.set(sessionId, next)
      if (sessionId === shownSessionId) {
        snapshot = { ...next, notice }
        emit()
      }
    }

    /**
     * Swap which session is on screen. Leaving a session clears the transient
     * notice so a Toast never travels to the next card.
     * @param next - session id, or '' for none.
     */
    const showSession = (next) => {
      if (next === shownSessionId) return
      shownSessionId = next
      notice = null
      rebuildShown()
      emit()
    }

    /** Publish one transient notice (global Toast), replacing any previous one. */
    const setNotice = (next) => {
      notice = next
      snapshot = { ...snapshot, notice }
      emit()
    }

    /** Subscribe for `useSyncExternalStore`. */
    const subscribe = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    /** Read the current snapshot. */
    const readSnapshot = () => snapshot

    /**
     * Show one transient refusal notice, replacing any previous one. The seq
     * keys the Toast so showing the same text twice restarts its lifetime.
     * @param text - resolved notice copy.
     */
    const showNotice = (text) => {
      noticeSeq += 1
      setNotice({ seq: noticeSeq, text })
    }

    /** Retire a notice only if it is still the one that Toast was showing. */
    const clearNotice = (seq) => {
      if (notice !== null && notice !== undefined && notice.seq === seq) setNotice(null)
    }

    /**
     * Paging state of one session, created on demand.
     * @param sessionId - addressed session.
     * @returns the mutable state record.
     */
    const stateOf = (sessionId) => {
      let state = states.get(sessionId)
      if (state === undefined) {
        state = {
          items: [],
          hasOlder: false,
          loaded: false,
          loading: null,
          loadingOlder: false,
           live: 0,
        }
        states.set(sessionId, state)
      }
      return state
    }

    /**
     * Loaded exchanges of one session, oldest first.
     * @param sessionId - addressed session.
     * @returns the mutable exchange list.
     */
    const threadOf = (sessionId) => stateOf(sessionId).items

    /**
     * Localized byte count, matching what the route prints in its refusals.
     * @param bytes - size in bytes, of unknown shape.
     * @returns the label.
     */
    const attachmentSize = (bytes) => {
      const value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      return `${(value / (1024 * 1024)).toFixed(1)} MB`
    }

    /**
     * One-line chip label for an attachment summary entry.
     * @param item - normalized `{ kind, name, bytes, mediaType? }`.
     * @returns the label.
     */
    const attachmentLabel = (item) => {
      if (item.kind === 'image') {
        const type = typeof item.mediaType === 'string' && item.mediaType !== ''
          ? item.mediaType.replace(/^image\//u, '').toUpperCase()
          : '图片'
        return `图片 ${item.name}（${type}，${attachmentSize(item.bytes)}）`
      }
      return `文件 ${item.name}（${attachmentSize(item.bytes)}）`
    }

    /**
     * The `## 附件` appendix for a downloaded markdown file.
     *
     * This mirrors `attachmentAppendix` in `lib/index.js`, which composes the
     * same section for the `%TEMP%` copy of a short press. The client bundle is
     * one self-contained factory and cannot import the host module, so the two
     * implementations must stay text-for-text identical; change both or the
     * downloaded file and the exported file disagree. Sizes go through
     * `attachmentSize`, which renders exactly like the host's `formatBytes`.
     * @param items - the card's normalized attachment summary.
     * @returns the section, or '' when the record has no attachments.
     */
    const attachmentAppendix = (items) => {
      if (!Array.isArray(items) || items.length === 0) return ''
      const lines = items.map((item) => {
        if (item.kind === 'image') {
          const dimensions = item.width === undefined ? '' : `${item.width} × ${item.height}，`
          return `- 图片 ${item.name}（${dimensions}${item.mediaType ?? 'image'}，${attachmentSize(item.bytes)}）`
        }
        return `- 文件 ${item.name}（${attachmentSize(item.bytes)}）`
      })
      return ['## 附件', '', ...lines].join('\n')
    }

    /**
     * Keep only the fields a chip needs from a record's attachment summary.
     *
     * The record is the source of truth (the route writes name, size, media type
     * and dimensions there); a line written before attachments existed has no
     * field at all, which has to read as "none" rather than as an error.
     * @param raw - a record's `attachments`, of unknown shape.
     * @returns normalized entries, oldest first.
     */
    const normalizeAttachments = (raw) => {
      if (!Array.isArray(raw)) return []
      const list = []
      for (const entry of raw) {
        if (entry === null || typeof entry !== 'object') continue
        const kind = entry.kind === 'image' ? 'image' : entry.kind === 'file' ? 'file' : ''
        if (kind === '') continue
        const item = {
          kind,
          name: typeof entry.name === 'string' && entry.name !== ''
            ? entry.name
            : kind === 'image' ? '图片' : '文件',
          bytes: typeof entry.bytes === 'number' && entry.bytes >= 0 ? entry.bytes : 0,
        }
        if (typeof entry.mediaType === 'string' && entry.mediaType !== '') item.mediaType = entry.mediaType
        if (typeof entry.attachmentId === 'string' && entry.attachmentId !== '') item.attachmentId = entry.attachmentId
        if (kind === 'image' && typeof entry.width === 'number' && entry.width > 0) {
          item.width = entry.width
          item.height = typeof entry.height === 'number' ? entry.height : 0
        }
        list.push(item)
      }
      return list
    }

    /**
     * Summarize what the composer handed to `submit`, for the card that opens
     * while the answer streams. A file receipt carries no name — the route's
     * `model` frame replaces these placeholders with the real summary.
     * @param attachments - the composer's `SubmitAttachment[]`.
     * @returns normalized entries.
     */
    const summarizeSubmitted = (attachments) => {
      const list = []
      for (const entry of attachments) {
        if (entry?.type === 'image') {
          const data = typeof entry.data === 'string' ? entry.data : ''
          list.push({
            kind: 'image',
            name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : '图片',
            ...typeof entry.mediaType === 'string' && entry.mediaType !== ''
              ? { mediaType: entry.mediaType }
              : {},
            bytes: Math.floor((data.length * 3) / 4),
          })
        } else if (entry?.type === 'file') {
          list.push({ kind: 'file', name: '文件', bytes: 0 })
        }
      }
      return list
    }

    /**
     * Shape one composer attachment into the route's request entry.
     * @param attachment - a `SubmitAttachment`.
     * @returns `{ kind:'image', mediaType, data, name? }` or `{ kind:'file', receiptId }`.
     */
    const toRequestAttachment = (attachment) => {
      if (attachment?.type === 'image') {
        return {
          kind: 'image',
          mediaType: typeof attachment.mediaType === 'string' ? attachment.mediaType : '',
          data: typeof attachment.data === 'string' ? attachment.data : '',
          ...typeof attachment.name === 'string' && attachment.name !== ''
            ? { name: attachment.name }
            : {},
        }
      }
      return {
        kind: 'file',
        receiptId: typeof attachment?.receiptId === 'string' ? attachment.receiptId : '',
      }
    }

    /**
     * Refuse what the route would refuse anyway, without a round trip: too many
     * images, or an obviously oversized batch.
     * @param attachments - the composer's `SubmitAttachment[]`.
     * @returns the refusal sentence, or '' when the batch looks acceptable.
     */
    const roughAttachmentRefusal = (attachments) => {
      const images = attachments.filter((entry) => entry?.type === 'image')
      if (images.length > MAX_IMAGE_ITEMS) return `随问：一次最多 ${MAX_IMAGE_ITEMS} 张图片。`
      let bytes = 0
      for (const image of images) {
        bytes += Math.floor((String(image.data ?? '').length * 3) / 4)
      }
      if (bytes > MAX_IMAGE_BYTES) return `随问：图片合计超过 ${attachmentSize(MAX_IMAGE_BYTES)}。`
      return ''
    }

    /**
     * Drop an exchange that never reached the route.
     *
     * A refused submit must leave no trace: the card would otherwise show a red
     * entry for a question that was never asked, and the composer still holds the
     * draft the user has to fix.
     * @param state - the session's paging state.
     * @param sessionId - addressed session.
     * @param exchange - the pending exchange to remove.
     */
    const discardPending = (state, sessionId, exchange) => {
      const position = state.items.indexOf(exchange)
      if (position >= 0) state.items.splice(position, 1)
      if (state.live > 0) state.live -= 1
      const card = cardOf(sessionId)
      if (!card.open) return
      if (state.items.length === 0) {
        publishCard(sessionId, { open: false })
        return
      }
      const index = currentIndexOf(sessionId)
      publishCard(sessionId, { ...viewOf(sessionId, index) })
    }

    /**
     * Shape one record from the store into an exchange the card renders.
     * @param record - `{ id, question, answer, error, provider, model, effort, at, tail, attachments }`.
     * @returns the exchange.
     */
    const toExchange = (record) => ({
      id: typeof record?.id === 'string' ? record.id : '',
      question: typeof record?.question === 'string' ? record.question : '',
      answer: typeof record?.answer === 'string' ? record.answer : '',
      error: typeof record?.error === 'string' ? record.error : '',
      model: typeof record?.model === 'string' ? record.model : '',
      provider: typeof record?.provider === 'string' ? record.provider : '',
      effort: typeof record?.effort === 'string' ? record.effort : '',
      at: typeof record?.at === 'string' ? record.at : '',
      // The summary of what was attached, never the bytes: a record written
      // before 0.6.0 has no such field and reads as "no attachments".
      attachments: normalizeAttachments(record?.attachments),
      // A tail is a fact about the record, stored on it; it survives a refresh
      // because it is in the file, not because the card remembered it.
      tail: record?.tail === true,
      // How many superseded answers the record keeps. The page sends only the
      // count; the texts arrive on demand when the reader flips a version.
      attemptCount: Number.isInteger(record?.attemptCount)
        ? record.attemptCount
        : Array.isArray(record?.attempts) ? record.attempts.length : 0,
      // Superseded answers, oldest first, and whether they have been fetched.
      // Empty until `/api/btw.attempts` answers; `attemptCount` keeps the strip
      // honest in the meantime.
      attempts: [],
      attemptsLoaded: false,
      // 0-based index into `[...attempts, current]`. Undefined means "the
      // current answer"; the snapshot resolves it to the newest version.
      versionIndex: undefined,
      // A retry in flight is page-local: the store only ever holds the current
      // answer. A record read from the file is not mid-retry.
      retrying: false,
      // A line read from the file is finished by definition: whoever wrote it
      // waited for the stream to end. Without this flag an empty answer would
      // read back as "正在作答…", a stream that is not running anymore.
      live: false,
    })

    /**
     * Whether an exchange has no record in the file yet.
     *
     * Everything the card shows comes from one of two places: the file (which
     * assigns ids) or the answer still in flight (which has none). Both can be in
     * the list at once, so the difference has to be one predicate rather than an
     * inline string comparison — an in-flight entry has no `id` key at all.
     * @param entry - an exchange.
     * @returns true when the host has not written it yet.
     */
    const isPending = (entry) => !(typeof entry?.id === 'string' && entry.id !== '')

    /**
     * The matrix: every loaded exchange as one bar, oldest first.
     *
     * `tail` rides along so the strip can stand a hairline after that bar; the
     * question and time ride along for the hover card. Both are cheap strings
     * already in memory, and copying them here keeps the render function from
     * reading mutable state while it paints.
     * @param thread - loaded exchanges, oldest first.
     * @returns one entry per exchange.
     */
    const stripOf = (thread) => thread.map((exchange) => ({
      id: exchange.id,
      question: exchange.question,
      at: exchange.at,
      tail: exchange.tail === true,
    }))

    /**
     * Project one exchange into the card snapshot.
     *
     * The segment boundary lives on the record that closes it (`tail`), so the
     * card only has to know whether *this* exchange is a tail; the matrix reads
     * the flag off every bar and draws the gap after it.
     * @param sessionId - addressed session.
     * @param index - 0 = newest exchange.
     * @returns the snapshot patch describing that exchange.
     */
    const viewOf = (sessionId, index) => {
      const state = stateOf(sessionId)
      const thread = state.items
      const exchange = thread[thread.length - 1 - index]
      const strip = stripOf(thread)
      if (exchange === undefined) {
        return {
          sessionId,
          index: 0,
          total: thread.length,
          hasOlder: state.hasOlder,
          question: '',
          attachments: [],
          answer: '',
          phase: 'idle',
          error: '',
          model: '',
          provider: '',
          effort: '',
          warning: '',
          errorCode: '',
          attemptCount: 0,
          attemptsLoaded: false,
          versionIndex: 0,
          versionCount: 1,
          versionFailed: false,
          retrying: false,
          tail: false,
          strip,
        }
      }
      // A record holds its superseded answers oldest-first; the current answer
      // is the last version. `versionIndex` is 0-based into that list and lives
      // on the exchange, so walking the matrix and coming back keeps the version
      // the reader picked, while any page adoption (retry/tail/reload) rebuilds
      // the exchange and falls back to the current answer.
      const attempts = Array.isArray(exchange.attempts) ? exchange.attempts : []
      const loaded = exchange.attemptsLoaded === true
      const versionCount = loaded
        ? attempts.length + 1
        : Math.max(1, (Number.isInteger(exchange.attemptCount) ? exchange.attemptCount : 0) + 1)
      const versionIndex = Math.max(0, Math.min(
        Number.isInteger(exchange.versionIndex) ? exchange.versionIndex : versionCount - 1,
        versionCount - 1,
      ))
      const isCurrent = versionIndex === versionCount - 1
      const current = {
        answer: exchange.answer,
        error: exchange.error,
        provider: exchange.provider,
        model: exchange.model,
        effort: exchange.effort,
      }
      const selected = versionIndex < attempts.length ? attempts[versionIndex] : current
      return {
        sessionId,
        index: Math.min(index, thread.length - 1),
        total: thread.length,
        hasOlder: state.hasOlder,
        question: exchange.question,
        attachments: Array.isArray(exchange.attachments) ? exchange.attachments : [],
        answer: selected.answer,
        // `live` is authoritative while a stream runs; inferring "done" from a
        // non-empty answer turned a re-projection of a streaming retry into a
        // finished one and exposed 重试 mid-stream. An older static answer is
        // never streaming, even if the record itself is being rewritten.
        phase: selected.error !== ''
          ? 'error'
          : isCurrent && exchange.live === true ? 'streaming' : 'done',
        error: selected.error,
        model: selected.model,
        provider: selected.provider,
        effort: selected.effort,
        // The current record's warning/error code describe the model that is
        // answering now; an older version did not produce them, so it must not
        // show the current 设置 entry either.
        warning: isCurrent ? exchange.warning ?? '' : '',
        errorCode: isCurrent ? exchange.errorCode ?? '' : '',
        attemptCount: Number.isInteger(exchange.attemptCount) ? exchange.attemptCount : 0,
        attemptsLoaded: loaded,
        versionIndex,
        versionCount,
        // Only an older failed attempt disables copy/export. A current failed
        // record keeps 0.9.0's "copy the question only" behavior.
        versionFailed: !isCurrent && selected.error !== '',
        retrying: exchange.retrying === true,
        tail: exchange.tail === true,
        strip,
      }
    }

    /**
     * Resolve a session card's cursor to a numeric index from the newest record.
     * The newest mode follows whatever is newest when it is read, so a
     * background answer arriving while the reader is away becomes the new
     * newest. Record mode anchors to the durable id and falls back to the last
     * known offset when that record is no longer in the loaded window.
     * @param sessionId - addressed session.
     * @param card - the session's card record.
     * @returns 0-based distance from the newest loaded record.
     */
    const cursorIndexOf = (sessionId, card) => {
      const state = stateOf(sessionId)
      const total = state.items.length
      if (total === 0) return 0
      const cursor = card?.cursor
      if (cursor?.mode === 'id' && typeof cursor.id === 'string') {
        const position = state.items.findIndex((entry) => entry.id === cursor.id)
        if (position >= 0) return total - 1 - position
      }
      if (cursor?.mode === 'offset' || cursor?.mode === 'id') {
        const fallback = Number.isInteger(cursor.index) ? cursor.index : 0
        return Math.max(0, Math.min(fallback, total - 1))
      }
      return 0
    }

    /** Current numeric position of one session's card. */
    const currentIndexOf = (sessionId) => cursorIndexOf(sessionId, cardOf(sessionId))

    /**
     * Show one exchange of a session on its card and anchor the cursor there.
     * Index 0 follows the newest record; older durable records anchor by id.
     * @param sessionId - addressed session.
     * @param index - 0-based distance from the newest loaded record.
     */
    const selectRecord = (sessionId, index) => {
      const state = stateOf(sessionId)
      if (state.items.length === 0) {
        publishCard(sessionId, { open: true, ...viewOf(sessionId, 0), cursor: { mode: 'newest' } })
        return
      }
      const clamped = Math.max(0, Math.min(index, state.items.length - 1))
      const exchange = state.items[state.items.length - 1 - clamped]
      const cursor = clamped === 0
        ? { mode: 'newest' }
        : exchange !== undefined && !isPending(exchange)
          ? { mode: 'id', id: exchange.id, index: clamped }
          : { mode: 'offset', index: clamped }
      publishCard(sessionId, { open: true, ...viewOf(sessionId, clamped), cursor })
    }

    /**
     * Text for the header pill: the model, plus the reasoning effort when the
     * session sets one.
     * @param view - current card snapshot.
     * @returns the pill label, or an empty string when the model is unknown.
     */
    const modelLabel = (view) => {
      if (typeof view.model !== 'string' || view.model === '') return ''
      return view.effort === '' || view.effort === undefined ? view.model : `${view.model} · ${view.effort}`
    }

    /**
     * One sentence explaining what the footer's 重试 will do to this exchange.
     *
     * The same button serves a clean answer and a failed one; the sentence says
     * which state it is acting on, how many earlier answers the record keeps,
     * and whether the attachments can ride along. A record written before
     * `attachmentId` existed says so instead of promising a replay it cannot do.
     * @param view - current card snapshot.
     * @returns the tooltip text.
     */
    const retryTip = (view) => {
      const count = Number.isInteger(view.attemptCount) ? view.attemptCount : 0
      const attachments = Array.isArray(view.attachments) ? view.attachments : []
      const hasAttachments = attachments.length > 0
      const replayable = hasAttachments
        && attachments.every((item) => typeof item?.attachmentId === 'string' && item.attachmentId !== '')
      const viewingOld = view.versionCount > 1 && view.versionIndex < view.versionCount - 1
      const parts = [viewingOld
        ? '当前显示的是旧版；重试会重新生成当前答案，成功后跳到最新'
        : view.phase === 'error'
          ? '用同一个问题再生成一次；成功后会覆盖这条失败记录'
          : '用同一个问题重新生成答案；新答案会覆盖当前答案，旧答案保留在记录里']
      if (count > 0) parts.push(`已重新生成 ${count} 次`)
      if (hasAttachments) {
        parts.push(replayable ? '附件会一起重发' : '旧记录：本次重试不会重发附件')
      }
      return parts.join('；')
    }

    /**
     * Wall-clock stamp for the hover card, e.g. `11-26 12:41`.
     *
     * The stored value is UTC ISO; the reader's own clock is what makes "when was
     * this asked" legible, so it is formatted in local time and kept short — the
     * hover card is a hint, not a record viewer.
     * @param at - ISO timestamp from the record.
     * @returns the short local stamp, or an empty string when unreadable.
     */
    const stampOf = (at) => {
      const when = new Date(at)
      if (Number.isNaN(when.getTime())) return ''
      const pad = (value) => String(value).padStart(2, '0')
      return `${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`
    }

    /* ------------------------------------------------------------------ */
    /* Host calls                                                          */
    /* ------------------------------------------------------------------ */

    /**
     * Close one session's live request, if it has one. Other sessions keep
     * streaming and their card state is untouched.
     * @param sessionId - addressed session.
     * @param reason - abort reason for the fetch controller.
     */
    const stopActive = (sessionId, reason = 'aborted') => {
      const running = activeBySession.get(sessionId)
      if (running === undefined) return
      activeBySession.delete(sessionId)
      try {
        running?.controller?.abort(reason)
      } catch {
        // Already settled.
      }
    }

    /**
     * Close every live request. Used by connection reset and plugin disposal.
     * @param reason - abort reason for the fetch controllers.
     */
    const stopAllActive = (reason = 'aborted') => {
      for (const sessionId of [...activeBySession.keys()]) stopActive(sessionId, reason)
    }

    /**
     * Fetch one page of a session's record file.
     * @param sessionId - addressed session.
     * @param before - how many of the newest records the caller already holds.
     * @returns `{ records, hasOlder }`, records oldest first.
     */
    const fetchPage = async (sessionId, before) => {
      const response = await fetch(new URL(HISTORY_ROUTE, document.baseURI).href, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
        body: JSON.stringify({ sessionId, before, limit: PAGE_SIZE }),
      })
      if (!response.ok) throw await readErrorBody(response)
      const payload = await response.json()
      const records = Array.isArray(payload?.records) ? payload.records.map(toExchange) : []
      return { records, hasOlder: payload?.hasOlder === true }
    }

    /**
     * Mark (or unmark) one record as the end of its segment.
     *
     * The flag is painted before the request goes out. The store is still the
     * truth — the host answers with the re-read page and that page replaces what
     * is on screen — but waiting for it before repainting makes the click look
     * dead: the round trip is ~10ms on an idle page and seconds whenever the
     * browser is busy rendering a streaming answer, and either way there is
     * nothing to see until it returns. Flipping locally first costs one frame.
     * @param sessionId - addressed session.
     * @param id - record id the bar was drawn from.
     * @param next - true to close the segment after that record, false to reopen it.
     * @returns whether the file changed.
     */
    const toggleTail = async (sessionId, id, next) => {
      if (id === '') return false
      const state = stateOf(sessionId)
      const position = state.items.findIndex((entry) => entry.id === id)
      if (position < 0) return false
      // A record being rewritten is about to change under this write; let the
      // retry finish first.
      if (state.items[position].retrying === true) return false
      const was = state.items[position].tail === true
      /** Repaint the card if it is the one on screen, else just the marks. */
      const repaint = (patch) => {
        if (cardOf(sessionId).open) {
          const index = currentIndexOf(sessionId)
          publishCard(sessionId, { ...viewOf(sessionId, index), ...patch })
          return
        }
        publishCard(sessionId, patch)
      }
      const mark = (value) => state.items.map((entry, i) => (i === position ? { ...entry, tail: value } : entry))
      state.items = mark(next)
      repaint({ tailing: true })
      try {
        const response = await fetch(new URL(TAIL_ROUTE, document.baseURI).href, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
          body: JSON.stringify({ sessionId, id, tail: next }),
        })
        if (!response.ok) throw await readErrorBody(response)
        const payload = await response.json()
        const page = payload?.page
        if (page !== undefined && page !== null) {
          const pending = state.items.filter(isPending)
          state.items = [...(Array.isArray(page.records) ? page.records.map(toExchange) : []), ...pending]
          state.hasOlder = page.hasOlder === true
          state.loaded = true
        }
      } catch (error) {
        state.items = mark(was)
        repaint({ tailing: false, actionError: { title: '段尾失败', detail: messageOf(error) } })
        return false
      }
      repaint({ tailing: false, actionError: null })
      return true
    }

    /* ------------------------------------------------------------------ */
    /* Export to a markdown file + composer attachment                     */
    /* ------------------------------------------------------------------ */

    /**
     * Draft attachment ids this card put in the composer, per exchange.
     *
     * The same exchange can be exported again after an edit, and the composer
     * must end up with one file card, not two — so the previous ids are removed
     * before the new ones go in. Keyed by Session and record, not by position,
     * because positions shift as soon as another exchange is written.
     * @type {Map<string, Array<object>>}
     */
    const attachedIds = new Map()

    /**
     * Stable key for one exchange's attachment slot.
     * @param sessionId - addressed session.
     * @param exchange - the exchange being exported.
     * @returns the key.
     */
    const attachKeyOf = (sessionId, exchange) => `${sessionId}:${exchange.id === '' ? `q:${exchange.question}` : exchange.id}`

    /**
     * Write the shown exchange to a markdown file and attach it to the composer.
     *
     * Two products, one gesture: the host writes `<tmp>/btw-<session>-<n>.md`
     * (the copy the reader can carry away) and the same bytes become a `File`
     * that is attached to this session's draft (the copy the model can read —
     * a path in the temp directory is meaningless to it). The draft text is left
     * alone: attaching is preparing a message, not sending one.
     * @param ctx - plugin context.
     * @param sessionId - addressed session.
     * @param index - 0 = newest exchange.
     * @param shown - the version currently on screen: `question`, `answer`,
     *   `version` (1-based) and `total`. The export writes this version, not
     *   whatever the record's current answer happens to be.
     * @returns whether the file was written and attached.
     */
    const exportFile = async (ctx, sessionId, index, shown) => {
      if (cardOf(sessionId).exporting === true) return false
      const state = stateOf(sessionId)
      const position = state.items.length - 1 - index
      const exchange = state.items[position]
      if (exchange === undefined) return false
      // The exchange is being rewritten; exporting its cleared slot would write
      // the question with no answer.
      if (exchange.retrying === true) return false
      const question = typeof shown?.question === 'string' ? shown.question : exchange.question
      const answer = typeof shown?.answer === 'string' ? shown.answer : exchange.answer
      if (question === '' && answer === '') return false
      // Same shape the copy button uses, so the file and the clipboard agree.
      const markdown = answer === '' ? `${question}\n` : `${question}\n\n${answer}\n`
      const version = Number.isInteger(shown?.version) ? shown.version : 0
      const total = Number.isInteger(shown?.total) ? shown.total : 0
      const key = attachKeyOf(sessionId, exchange)
      publishCard(sessionId, { exporting: true, actionError: null })
      try {
        const response = await fetch(new URL(EXPORT_ROUTE, document.baseURI).href, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
          // The record id is what lets the route find the exchange's attachment
          // summary for the appendix; `index` still names the file, while
          // `version`/`total` add the `-v<k>` suffix for a non-current answer.
          body: JSON.stringify({ sessionId, index: position, markdown, id: exchange.id, version, total }),
        })
        if (!response.ok) throw await readErrorBody(response)
        const payload = await response.json()
        const name = typeof payload?.name === 'string' && payload.name !== ''
          ? payload.name
          : `btw-${position + 1}.md`

        const conversation = serviceOf(ctx, 'conversation')
        const binding = serviceOf(ctx, 'sessions')?.binding?.(sessionId)
        const input = binding === undefined ? undefined : conversation?.input?.for?.(binding.ctx)
        if (input === undefined) throw new Error('挂不上附件：找不到当前会话的输入框')
        const drafts = conversation?.createDrafts?.(sessionId, [new File([markdown], name, { type: 'text/markdown' })], false)
        const ids = Array.isArray(drafts) ? drafts.map((draft) => draft?.id).filter((id) => id !== undefined) : []
        if (ids.length === 0) throw new Error('挂不上附件：草稿创建失败')
        for (const previous of attachedIds.get(key) ?? []) input.removeAttachment?.(previous)
        input.addAttachments(ids)
        attachedIds.set(key, ids)
      } catch (error) {
        publishCard(sessionId, { exporting: false, actionError: { title: '附件失败', detail: messageOf(error) } })
        return false
      }
      publishCard(sessionId, { exporting: false })
      return true
    }

    /**
     * Load the newest page of a session's records, once.
     *
     * An unreadable store degrades to an empty thread: the card still answers new
     * questions, it just cannot look back. An exchange already started from this
     * page is kept at the newest end, because it is in memory only until the host
     * appends its line.
     * @param sessionId - addressed session.
     * @returns the session's paging state.
     */
    const ensureLoaded = async (sessionId) => {
      const state = stateOf(sessionId)
      if (state.loaded) return state
      if (state.loading !== null) return state.loading
      state.loading = (async () => {
        try {
          const page = await fetchPage(sessionId, 0)
          const pending = state.items.filter(isPending)
          state.items = [...page.records, ...pending]
          state.hasOlder = page.hasOlder
        } catch {
          state.hasOlder = false
        } finally {
          state.loaded = true
          state.loading = null
        }
        return state
      })()
      return state.loading
    }

    /**
     * Load the page before the oldest loaded record.
     * @param sessionId - addressed session.
     * @returns whether anything was added.
     */
    const loadOlder = async (sessionId) => {
      const state = stateOf(sessionId)
      if (!state.hasOlder || state.loadingOlder) return false
      state.loadingOlder = true
      try {
        // Records only reach the file once the host finishes an exchange, so the
        // in-memory ones are not in the file yet and must not offset the page.
        const before = Math.max(0, state.items.length - state.live)
        const page = await fetchPage(sessionId, before)
        state.items = [...page.records, ...state.items]
        state.hasOlder = page.hasOlder
        return page.records.length > 0
      } catch {
        return false
      } finally {
        state.loadingOlder = false
      }
    }

    /**
     * Move the card by `step` exchanges: `+1` walks back into older ones.
     *
     * Walking past the oldest loaded record pulls the previous page in first, so
     * `[` and 「上一条」 keep working however far back the reader goes.
     * @param sessionId - addressed session.
     * @param step - how many exchanges to move (positive = older).
     */
    const go = async (sessionId, step) => {
      const state = stateOf(sessionId)
      let index = currentIndexOf(sessionId) + step
      if (index > state.items.length - 1 && state.hasOlder) {
        const grew = await loadOlder(sessionId)
        if (!grew) return
      }
      if (index < 0 || index > state.items.length - 1) return
      selectRecord(sessionId, index)
    }

    /**
     * Step the shown record through its answer versions.
     *
     * `first`/`last` jump to the oldest/current version, `prev`/`next` move one.
     * The old answer texts are fetched on the first move; a failed read surfaces
     * under the card and leaves the shown answer untouched. The card is not
     * allowed to move while a retry, export or tail write is in flight: those
     * rewrite the very fields the version view reads.
     * @param sessionId - addressed session.
     * @param op - `first`, `prev`, `next` or `last`.
     */
    const stepVersion = async (sessionId, op) => {
      const card = cardOf(sessionId)
      if (card.open !== true) return
      if (card.retrying === true || card.exporting === true || card.tailing === true) return
      const state = stateOf(sessionId)
      const exchange = state.items[state.items.length - 1 - currentIndexOf(sessionId)]
      if (exchange === undefined || !(exchange.attemptCount > 0)) return
      if (exchange.attemptsLoaded !== true) {
        try {
          await ensureAttempts(sessionId, exchange)
        } catch (error) {
          publishCard(sessionId, { actionError: { title: '版本读取失败', detail: messageOf(error) } })
          return
        }
      }
      // The reader may have walked to another record while the read was in
      // flight; never paint a version into whatever is showing now. A retry may
      // also have started while we waited; its slot is not a version to step.
      const live = cardOf(sessionId)
      if (live.open !== true) return
      const liveIndex = currentIndexOf(sessionId)
      if (state.items[state.items.length - 1 - liveIndex] !== exchange) return
      if (live.retrying === true || live.exporting === true || live.tailing === true) return
      const count = Array.isArray(exchange.attempts) ? exchange.attempts.length + 1 : 1
      if (count <= 1) return
      const current = Math.max(0, Math.min(
        Number.isInteger(exchange.versionIndex) ? exchange.versionIndex : count - 1,
        count - 1,
      ))
      const target = op === 'first' ? 0
        : op === 'last' ? count - 1
          : current + (op === 'next' ? 1 : -1)
      if (target < 0 || target > count - 1 || target === current) return
      exchange.versionIndex = target
      publishCard(sessionId, { ...viewOf(sessionId, liveIndex), actionError: null })
    }

    /**
     * Ask the host one side question and stream the answer into the card.
     *
     * `attachments` are the composer's `SubmitAttachment`s for this submission.
     * In `gate` mode the returned promise resolves as soon as the route's status
     * is known, and a refusal removes the pending exchange again: the claim's
     * `submit` has to answer the composer *now* (does the draft survive?), and a
     * question the route rejected must not appear in the card as a red exchange.
     * In card mode the promise is ignored and a failure surfaces in the card
     * exactly as before.
     * @param sessionId - session whose completed turns are the context.
     * @param question - the side question.
     * @param attachments - composer attachments to carry; empty for a plain ask.
     * @param mode - `'card'` (show failures in the card) or `'gate'` (return them).
     * @returns `{ ok: true }` or `{ ok: false, text, code }`.
     */
    const ask = async (sessionId, question, attachments = [], mode = 'card', followUpOf = '') => {
      stopActive(sessionId, 'superseded')

      const state = await ensureLoaded(sessionId)
      const carried = Array.isArray(attachments) ? attachments : []
      const exchange = {
        question,
        answer: '',
        error: '',
        model: '',
        provider: '',
        effort: '',
        warning: '',
        errorCode: '',
        at: '',
        live: true,
        attemptCount: 0,
        retrying: false,
        attachments: summarizeSubmitted(carried),
        attempts: [],
        attemptsLoaded: false,
        versionIndex: undefined,
      }
      state.items.push(exchange)
      // The host writes this exchange's line when the stream ends; until then the
      // file is one line shorter than the array.
      state.live += 1

      publishCard(sessionId, { open: true, ...viewOf(sessionId, 0), cursor: { mode: 'newest' } })
      rememberOpened(sessionId)

      const controller = new AbortController()
      activeBySession.set(sessionId, { controller, exchange })

      // Resolved exactly once. The promise ignores later resolutions, so the
      // stream can keep running after a gate has already answered the composer.
      let settle
      const settlement = new Promise((resolve) => { settle = resolve })

      const run = async () => {
        try {
          const response = await fetch(new URL(ASK_ROUTE, document.baseURI).href, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json; charset=utf-8', accept: 'text/event-stream' },
            // No history in the body: the route reads the previous exchanges from
            // the record file, so a follow-up still finds its referent after a
            // refresh, and there is exactly one source of truth for what was asked.
            // Attachments ride along only when there are some, so a plain question
            // keeps the exact body shape it has always had.
            body: JSON.stringify({
              sessionId,
              question,
              ...followUpOf === '' ? {} : { followUpOf },
              ...carried.length === 0 ? {} : { attachments: carried.map(toRequestAttachment) },
            }),
            signal: controller.signal,
          })

          if (!response.ok || response.body === null) {
            throw await readErrorBody(response)
          }

          // The route accepted the request: from here on the answer belongs to the
          // card and the composer may let go of the draft.
          settle({ ok: true })

          await pump(response.body, (frame) => {
            if (frame.type === 'model') {
              // Which model answered: reported by the route because the client
              // cannot infer it, and it may differ from the session's earlier turns.
              exchange.model = typeof frame.model === 'string' ? frame.model : ''
              exchange.provider = typeof frame.provider === 'string' ? frame.provider : ''
              exchange.effort = typeof frame.effort === 'string' ? frame.effort : ''
              exchange.warning = typeof frame.warning === 'string' ? frame.warning : ''
              // The route knows the file names behind the receipts; the composer
              // only handed over ids. Its summary replaces the placeholder chips.
              if (Array.isArray(frame.attachments?.items) && frame.attachments.items.length > 0) {
                exchange.attachments = normalizeAttachments(frame.attachments.items)
              }
              if (isShown(sessionId, exchange)) {
                publishCard(sessionId, {
                  model: exchange.model,
                  provider: exchange.provider,
                  effort: exchange.effort,
                  warning: exchange.warning,
                  attachments: exchange.attachments,
                })
              }
            } else if (frame.type === 'delta') {
              exchange.answer += frame.text
              if (isShown(sessionId, exchange)) {
                publishCard(sessionId, { answer: exchange.answer, phase: 'streaming' })
              }
            } else if (frame.type === 'reasoning') {
              // Reasoning is not shown; it is not part of the answer.
            } else if (frame.type === 'error') {
              throw new Error(frame.message)
            } else if (frame.type === 'done' && frame.reason?.kind === 'error') {
              // The runtime reports a failed call inside the finish reason, so a
              // stream can end "cleanly" with no answer and no error frame.
              const detail = frame.reason?.failure?.message
              throw new Error(typeof detail === 'string' && detail !== '' ? detail : '随问失败，请重试')
            }
          })

          exchange.live = false
          if (isShown(sessionId, exchange)) {
            publishCard(sessionId, { phase: 'done' })
          }
        } catch (error) {
          if (controller.signal.aborted) {
            settle({ ok: false, text: '随问被新的请求取代了' })
            return
          }
          if (mode === 'gate') {
            // The route refused before streaming: take the card back to what it
            // showed, and hand the sentence to the composer, which keeps the draft
            // and its attachments so the user can fix them.
            discardPending(state, sessionId, exchange)
            settle({
              ok: false,
              text: messageOf(error),
              code: typeof error?.code === 'string' ? error.code : '',
            })
            return
          }
          exchange.error = messageOf(error)
          exchange.errorCode = typeof error?.code === 'string' ? error.code : ''
          exchange.live = false
          settle({ ok: false, text: exchange.error, code: exchange.errorCode })
          if (isShown(sessionId, exchange)) {
            publishCard(sessionId, { phase: 'error', error: exchange.error, errorCode: exchange.errorCode })
          }
        } finally {
          exchange.live = false
          if (activeBySession.get(sessionId)?.controller === controller) activeBySession.delete(sessionId)
          // The host appends this exchange's line when the stream ends, and only the
          // file knows the id it gave that line. Re-read the newest page so the bar
          // this exchange just added can be clicked and marked like any other.
          void adoptWritten(sessionId)
        }
      }

      void run()
      return settlement
    }

    /**
     * Re-read the newest page so in-memory exchanges take the ids the host wrote.
     *
     * A live exchange has no id until the host appends it, and the tail key needs
     * one; adopting the written page (and keeping anything the file does not hold
     * yet) is cheaper and more truthful than inventing an id the file would not
     * recognise. A record that never reached the file — the host logs a warning and
     * keeps answering — stays in the card as a pending entry instead of vanishing.
     * @param sessionId - addressed session.
     * @param liveId - the record id the just-finished stream wrote, when known.
     */
    const adoptWritten = async (sessionId, liveId = '') => {
      const state = stateOf(sessionId)
      let page
      try {
        page = await fetchPage(sessionId, 0)
      } catch {
        return
      }
      const newest = page.records[page.records.length - 1]
      // The file cannot carry the transient "this effort was downgraded" note or
      // the error code that drives the 设置 button; keep them on the record the
      // dialog is about to show, so a warning does not vanish when the stream ends.
      // A retry writes an existing id (not the newest row when the reader walked
      // back), so the target is the record with that id, not simply the last page.
      const live = liveId === ''
        ? state.items[state.items.length - 1]
        : state.items.find((entry) => entry.id === liveId)
      const target = liveId === ''
        ? newest
        : page.records.find((record) => record.id === liveId)
      if (target !== undefined && live !== undefined
        && target.question === live.question && target.answer === live.answer) {
        if (typeof live.warning === 'string' && live.warning !== '') target.warning = live.warning
        if (typeof live.errorCode === 'string' && live.errorCode !== '') target.errorCode = live.errorCode
      }
      const pending = state.items.filter((entry) => {
        if (!isPending(entry)) return false
        const written = newest !== undefined
          && newest.question === entry.question
          && newest.answer === entry.answer
        return !written
      })
      state.items = [...page.records, ...pending]
      state.hasOlder = page.hasOlder
      if (cardOf(sessionId).open) {
        const index = currentIndexOf(sessionId)
        publishCard(sessionId, { ...viewOf(sessionId, index) })
      }
    }

    /**
     * Old answers being read, keyed by `sessionId:recordId`.
     *
     * A burst of clicks on the version keys must not turn into a burst of reads;
     * sharing one promise per record keeps it to one round trip and one publish.
     * @type {Map<string, Promise<object>>}
     */
    const attemptsInFlight = new Map()

    /**
     * Read one record's superseded answers, once.
     *
     * The page routes only send `attemptCount`; this is the on-demand call that
     * brings the old texts over. The response's `current` is reconciled onto the
     * record (another tab may have retried since this page loaded), so `a` and
     * `attempts` stay one truth; the selected version itself is left alone and
     * only clamped by `viewOf`.
     * @param sessionId - addressed session.
     * @param exchange - the exchange whose record is wanted.
     * @returns whether the attempts are now loaded; throws on a read failure.
     */
    const ensureAttempts = async (sessionId, exchange) => {
      const id = typeof exchange?.id === 'string' ? exchange.id : ''
      if (id === '') return false
      if (exchange.attemptsLoaded === true) return true
      const key = `${sessionId}:${id}`
      const running = attemptsInFlight.get(key)
      if (running !== undefined) {
        await running
        return exchange.attemptsLoaded === true
      }
      const read = (async () => {
        const response = await fetch(new URL(ATTEMPTS_ROUTE, document.baseURI).href, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
          body: JSON.stringify({ sessionId, id }),
        })
        if (!response.ok) throw await readErrorBody(response)
        return response.json()
      })()
      attemptsInFlight.set(key, read)
      try {
        const payload = await read
        // `adoptWritten` may have replaced the exchange while this was in
        // flight; apply to whatever now owns the id, not the stale object.
        const state = stateOf(sessionId)
        const target = state.items.find((entry) => entry.id === id) ?? exchange
        // The record is being rewritten by a retry; a list read now may predate
        // the answer that is about to land. Leave the cache unloaded and let the
        // post-retry effect read again.
        if (target.retrying === true) return false
        const rawAttempts = Array.isArray(payload?.attempts) ? payload.attempts : []
        target.attempts = rawAttempts.map((attempt) => ({
          answer: typeof attempt?.a === 'string' ? attempt.a : '',
          error: typeof attempt?.error === 'string' ? attempt.error : '',
          provider: typeof attempt?.provider === 'string' ? attempt.provider : '',
          model: typeof attempt?.model === 'string' ? attempt.model : '',
          effort: typeof attempt?.effort === 'string' ? attempt.effort : '',
        }))
        target.attemptsLoaded = true
        target.attemptCount = target.attempts.length
        const current = payload?.current
        if (current !== null && typeof current === 'object' && target.retrying !== true) {
          if (typeof current.answer === 'string') target.answer = current.answer
          if (typeof current.error === 'string') target.error = current.error
          if (typeof current.provider === 'string') target.provider = current.provider
          if (typeof current.model === 'string') target.model = current.model
          if (typeof current.effort === 'string') target.effort = current.effort
        }
        if (cardOf(sessionId).open) {
          const index = currentIndexOf(sessionId)
          const position = state.items.length - 1 - index
          if (state.items[position] === target) publishCard(sessionId, { ...viewOf(sessionId, index) })
        }
        return true
      } finally {
        attemptsInFlight.delete(key)
      }
    }

    /**
     * Read an SSE body frame by frame.
     * @param body - response body stream.
     * @param visit - called for every decoded frame.
     */
    const pump = async (body, visit) => {
      const reader = body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const raw = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          boundary = buffer.indexOf('\n\n')
          const line = raw.trim()
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '') continue
          let frame
          try {
            frame = JSON.parse(payload)
          } catch {
            continue
          }
          visit(frame)
        }
      }
    }

    /**
     * Turn a non-stream error response into an Error carrying the host's code.
     *
     * The code is what lets the card offer "设置" instead of a bare retry when
     * the chosen model vanished; the message stays the Chinese sentence the
     * host wrote.
     * @param response - the failed response.
     * @returns an Error with an optional `code`.
     */
    const readErrorBody = async (response) => {
      let text = ''
      try {
        text = await response.text()
      } catch {
        // Fall through to the status-based message.
      }
      const raw = text.trim()
      let message = raw
      let code = ''
      try {
        const parsed = JSON.parse(raw)
        if (typeof parsed?.error === 'string' && parsed.error !== '') message = parsed.error
        if (typeof parsed?.code === 'string' && parsed.code !== '') code = parsed.code
      } catch {
        // Not JSON: keep the raw body as the message.
      }
      const error = new Error(message === '' ? `HTTP ${response.status}` : message)
      if (code !== '') error.code = code
      return error
    }

    /** Read one JSON host response, folding the error shape into an Error. */
    const readJson = async (response) => {
      if (!response.ok) throw await readErrorBody(response)
      return response.json()
    }

    /** GET the global side-question defaults. */
    const getSettings = async () => readJson(await fetch(
      new URL(SETTINGS_ROUTE, document.baseURI).href,
      { credentials: 'include', headers: { accept: 'application/json' } },
    ))

    /** POST one settings object; resolves to the settings the host stored. */
    const putSettings = async (settings) => readJson(await fetch(
      new URL(SETTINGS_ROUTE, document.baseURI).href,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
        body: JSON.stringify(settings),
      },
    ))

    /** GET the provider/model catalog, annotated with the Session's selection. */
    const getModels = async (sessionId) => readJson(await fetch(
      `${new URL(MODELS_ROUTE, document.baseURI).href}?sessionId=${encodeURIComponent(sessionId)}`,
      { credentials: 'include', headers: { accept: 'application/json' } },
    ))

    /** Printable form of an unknown thrown value. */
    const messageOf = (error) => {
      if (error instanceof Error) return error.message
      if (typeof error === 'string') return error
      return String(error)
    }

    /* ------------------------------------------------------------------ */
    /* Composer plumbing                                                   */
    /* ------------------------------------------------------------------ */

    /**
     * Read one client service without letting a missing capability throw.
     * @param ctx - plugin context.
     * @param name - service name.
     * @returns the service, or undefined.
     */
    const serviceOf = (ctx, name) => {
      try {
        return ctx.get(name)
      } catch {
        return undefined
      }
    }

    /**
     * Decide which session's card may be on screen.
     *
     * New hosts expose the main conversation's session on
     * `uiSession.adapter.current` and the central panel on
     * `layout.panelInfo`; the card is visible only while the Conversation is
     * the active panel. Old hosts missing either signal fall back to the
     * legacy behavior: the most recently opened card stays on screen across
     * session switches.
     * @param ctx - plugin context.
     */
    const recomputeVisibility = (ctx) => {
      if (ctx === undefined || ctx === null) return
      const current = serviceOf(ctx, 'uiSession')?.adapter?.current
      const panelInfo = serviceOf(ctx, 'layout')?.panelInfo
      if (typeof current?.getSnapshot === 'function' && typeof current?.subscribe === 'function'
        && typeof panelInfo?.getSnapshot === 'function' && typeof panelInfo?.subscribe === 'function') {
        try {
          const panel = panelInfo.getSnapshot()
          const key = current.getSnapshot()?.key
          bound = true
          showSession(panel !== null && panel !== undefined && panel.activePanelId === null
            && typeof key === 'string' && key !== '' ? key : '')
          return
        } catch {
          // Malformed host projection: fall through to the legacy behavior.
        }
      }
      bound = false
      showSession(lastOpenedSessionId)
    }

    /**
     * Remember which card was opened most recently; on a host without the
     * visibility signals this is the card the root overlay shows.
     * @param sessionId - addressed session.
     */
    const rememberOpened = (sessionId) => {
      lastOpenedSessionId = sessionId
      if (!bound) recomputeVisibility(pluginCtx)
    }

    /**
     * Forget one session: abort its live request and drop its card and thread
     * cache. Called when the session is archived or leaves the list.
     * @param sessionId - addressed session.
     */
    const dropSession = (sessionId) => {
      stopActive(sessionId, 'session-gone')
      cards.delete(sessionId)
      states.delete(sessionId)
      if (lastOpenedSessionId === sessionId) lastOpenedSessionId = ''
      if (shownSessionId === sessionId) {
        shownSessionId = ''
        rebuildShown()
        emit()
        recomputeVisibility(pluginCtx)
      }
    }

    /**
     * Clear the composer draft of one session after the source claimed the line.
     * Deferred to a macrotask on purpose: submitting a line that still has the
     * slash popup open dismisses the popup in the same turn, and a synchronous
     * write gets overwritten by that dismissal. The deferred write then compares
     * before clearing — if the draft no longer holds the line that was
     * submitted, the user has already started typing the next thing and their
     * words win. Persisting afterwards keeps the stored draft in step, or the
     * cleared line comes back on the next load.
     * @param ctx - plugin context.
     * @param sessionId - addressed session.
     * @param line - the submitted line, compared before clearing.
     */
    const clearDraft = (ctx, sessionId, line) => {
      const write = () => {
        try {
          const binding = serviceOf(ctx, 'sessions')?.binding?.(sessionId)
          if (binding === undefined) return
          const input = serviceOf(ctx, 'conversation')?.input?.for?.(binding.ctx)
          if (input === undefined) return
          const draft = input.state?.getSnapshot?.()?.draft
          if (typeof draft === 'string' && draft.trim() !== '' && draft.trim() !== String(line ?? '').trim()) return
          input.setDraft?.('')
          input.persistDraft?.()
        } catch {
          // A composer that cannot be cleared is not worth failing the gesture.
        }
      }
      if (typeof setTimeout === 'function') setTimeout(write, 0)
      else write()
    }

    /**
     * Parse one composer line as a `/btw` line.
     * @param line - the trimmed draft.
     * @returns `{question}` with the trailing text, `{question: ''}` for a bare
     *   `/btw`, or undefined when the line is not ours.
     */
    const parseLine = (line) => {
      if (typeof line !== 'string') return undefined
      if (!line.startsWith('/btw')) return undefined
      const rest = line.slice(4)
      if (rest !== '' && !/^\s/.test(rest)) return undefined
      return { question: rest.trim() }
    }

    /**
     * Put a bare `/btw ` in the composer so the next keystroke is the question
     * itself. Only used when there is no exchange to show: with a card to open,
     * a submitted line must stay submitted. A draft that still holds other text
     * is left alone — the user's own words outrank our convenience.
     * @param ctx - plugin context.
     * @param sessionId - addressed session.
     */
    const seedDraft = (ctx, sessionId) => {
      const write = () => {
        try {
          const binding = serviceOf(ctx, 'sessions')?.binding?.(sessionId)
          if (binding === undefined) return
          const input = serviceOf(ctx, 'conversation')?.input?.for?.(binding.ctx)
          if (input === undefined) return
          const draft = input.state?.getSnapshot?.()?.draft
          if (typeof draft === 'string' && draft.trim() !== '' && draft.trim() !== '/btw') return
          input.setDraft?.('/btw ')
          input.persistDraft?.()
        } catch {
          // A composer that cannot be seeded is not worth failing the gesture.
        }
      }
      // The clear that precedes this runs on its own macrotask, and queueing the
      // seed behind it keeps the two writes in the order the user's gesture
      // implies: clear, then (only without history) seed.
      if (typeof setTimeout === 'function') setTimeout(write, 0)
      else write()
    }

    /**
     * Bring the card back on the newest exchange, or on the empty state when the
     * session has nothing to show yet. Only when the card is closed: re-showing it
     * would yank a reader back to the newest exchange just because they asked for
     * the panel again.
     * @param sessionId - addressed session.
     */
    const showCard = async (sessionId) => {
      await ensureLoaded(sessionId)
      if (!cardOf(sessionId).open) {
        publishCard(sessionId, { open: true, ...viewOf(sessionId, 0), actionError: null, cursor: { mode: 'newest' } })
        rememberOpened(sessionId)
      }
    }

    /**
     * Finish a submitted bare `/btw`. With at least one recorded exchange behind
     * it, the card comes back showing the newest one and the composer stays empty:
     * the line was submitted, so refilling it would keep the just-sent `/btw`
     * sitting in the box. With nothing recorded yet, there is no card to open, and
     * a ready `/btw ` in the composer is the useful outcome — the next keystroke
     * becomes the question. "Recorded" is a question for the file, not for this
     * page's memory: a refresh forgets the memory, the store does not.
     * A picked `/bt` does *not* come here — the source hands the composer a claim
     * instead, so `Tab` fills a chip in and the `Enter` behind it runs `submit`.
     * @param ctx - plugin context.
     * @param session - the addressed client session.
     */
    const finishBareBtw = async (ctx, session) => {
      const sessionId = session?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') return
      await ensureLoaded(sessionId)
      if (threadOf(sessionId).length === 0) {
        seedDraft(ctx, sessionId)
        return
      }
      if (!cardOf(sessionId).open) {
        publishCard(sessionId, { open: true, ...viewOf(sessionId, 0), actionError: null, cursor: { mode: 'newest' } })
        rememberOpened(sessionId)
      }
    }

    /**
     * The host's Markdown projection of one quote node: every line prefixed
     * with `> `. Mirrors `formatQuoteText` in the host's primitives; it is only
     * used to verify a quote span and to recognise a remembered seed when the
     * host's semantic draft snapshot is unavailable.
     * @param text - selected text without quote markers.
     * @returns one `> `-prefixed line per normalised input line.
     */
    const formatQuoteProjection = (text) => String(text).replace(/\r\n?/gu, '\n').split('\n')
      .map((line) => `> ${line}`).join('\n')

    /**
     * The host hands `claim.submit` everything behind the command token, read
     * from the clipboard projection. This mirrors its `argsAfter` so the
     * snapshot and the submitted args can be aligned before quote spans are
     * expanded.
     * @param draft - clipboard projection of the whole draft.
     * @param token - claimed command spelling including its separator.
     * @returns the argument text behind the token.
     */
    const argsBehindToken = (draft, token) => {
      const text = String(draft).trimStart()
      if (text.startsWith(token)) return text.slice(token.length)
      const base = token.trimEnd()
      if (!text.startsWith(base)) return ''
      const rest = text.slice(base.length)
      return /^\s/u.test(rest) ? rest.slice(1) : rest
    }

    /**
     * Resolve one session's live input facade without letting a missing
     * service throw.
     * @param ctx - plugin context.
     * @param sessionId - addressed session.
     * @returns the input facade, or undefined.
     */
    const inputForSession = (ctx, sessionId) => {
      const binding = serviceOf(ctx, 'sessions')?.binding?.(sessionId)
      if (binding === undefined) return undefined
      return serviceOf(ctx, 'conversation')?.input?.for?.(binding.ctx)
    }

    /**
     * Raw passages this page installed as host quote nodes, per session. The
     * host's `draftSnapshot.quotes` is the primary source when the submission
     * reads the semantic draft; this memory is only the fallback for a host
     * that does not expose that getter (or a facade that no longer carries it),
     * where an exact projection-prefix match recovers the plain text before a
     * refresh. It is cleared when a plain seed is used or a submit succeeds.
     * @type {Map<string, string>}
     */
    const seededPassages = new Map()

    /**
     * Which record a seeded `追问` draft came from, per Session.
     *
     * `/随问` is a fixed command token, so a claim rebuilt from a restored
     * draft cannot tell whether the draft was seeded by the card's `追问`.
     * The origin id rides beside the draft in sessionStorage (memory only when
     * storage is unavailable) until the claimed submission consumes it, another
     * seed replaces the draft, or a fresh `/随问` pick discards it.
     * @type {Map<string, string>}
     */
    const followUpSeeds = new Map()
    const followUpKey = (sessionId) => `btw:follow-up:${sessionId}`
    const rememberFollowUp = (sessionId, recordId) => {
      if (typeof sessionId !== 'string' || sessionId === ''
        || typeof recordId !== 'string' || recordId === '') return
      followUpSeeds.set(sessionId, recordId)
      try {
        window.sessionStorage?.setItem(followUpKey(sessionId), recordId)
      } catch {
        // Storage may be denied; the in-memory marker still covers this page.
      }
    }
    const pendingFollowUp = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return ''
      const remembered = followUpSeeds.get(sessionId)
      if (typeof remembered === 'string' && remembered !== '') return remembered
      try {
        const stored = window.sessionStorage?.getItem(followUpKey(sessionId))
        if (typeof stored === 'string' && stored !== '') {
          followUpSeeds.set(sessionId, stored)
          return stored
        }
      } catch {
        // Unavailable storage means nothing was persisted.
      }
      return ''
    }
    const forgetFollowUp = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return
      followUpSeeds.delete(sessionId)
      try {
        window.sessionStorage?.removeItem(followUpKey(sessionId))
      } catch {
        // Nothing to remove when storage is unavailable.
      }
    }

    /**
     * Read the host's semantic draft snapshot off the input facade. The getter
     * exists on the DSH 0.3.0-rc.2 shell but is not part of the `SessionInput`
     * type; it is optional here and every failure means "not available".
     * @param input - session input facade.
     * @returns the snapshot, or undefined.
     */
    const semanticDraftOf = (input) => {
      try {
        const snapshot = input?.draftSnapshot
        if (snapshot !== null && typeof snapshot === 'object' && typeof snapshot.text === 'string') return snapshot
      } catch {
        // An older or changed host without the getter falls through.
      }
      return undefined
    }

    /**
     * Recover the plain-text question from what the host passes to `submit`.
     *
     * The host projects every quote node as Markdown (`> text`) in the draft
     * string and appends a space after the node. The primary path expands the
     * exact quote spans reported by `draftSnapshot.quotes`; the fallback
     * replaces a remembered seed's exact projection prefix; otherwise the args
     * are used untouched. Nothing here strips a `>` the user typed themselves.
     * @param ctx - plugin context.
     * @param sessionId - addressed session.
     * @param args - host-provided argument text behind the claim token.
     * @returns the plain-text question, trimmed.
     */
    const plainQuestionOf = (ctx, sessionId, args) => {
      const rawArgs = typeof args === 'string' ? args : ''
      let input
      try {
        input = inputForSession(ctx, sessionId)
      } catch {
        input = undefined
      }
      const snapshot = semanticDraftOf(input)
      if (snapshot !== undefined) {
        const quotes = Array.isArray(snapshot.quotes) ? snapshot.quotes : []
        if (quotes.length > 0) {
          const raw = argsBehindToken(snapshot.text, CLAIM_TOKEN)
          const rawStart = snapshot.text.length - raw.length
          const spans = []
          for (const quote of quotes) {
            if (quote === null || typeof quote !== 'object') continue
            if (typeof quote.text !== 'string' || !Number.isInteger(quote.offset)
              || !Number.isInteger(quote.length) || quote.length <= 0) continue
            const start = quote.offset - rawStart
            const end = start + quote.length
            if (start < 0 || end > raw.length) continue
            // Only a span that really is a quote projection is replaced.
            if (snapshot.text.slice(quote.offset, quote.offset + quote.length) !== formatQuoteProjection(quote.text)) continue
            spans.push({ start, end, text: quote.text })
          }
          spans.sort((left, right) => left.start - right.start)
          if (spans.length > 0) {
            let plain = ''
            let cursor = 0
            for (const span of spans) {
              if (span.start < cursor) continue
              plain += raw.slice(cursor, span.start) + span.text
              cursor = span.end
            }
            plain += raw.slice(cursor)
            return plain.trim()
          }
        }
        return rawArgs.trim()
      }
      const seeded = seededPassages.get(sessionId)
      if (typeof seeded === 'string') {
        const projection = formatQuoteProjection(seeded)
        const candidate = rawArgs.trimStart()
        if (candidate.startsWith(projection)) {
          return (seeded + candidate.slice(projection.length)).trim()
        }
      }
      return rawArgs.trim()
    }

    /**
     * Build the claim a pick installs. The composer keeps `CLAIM_TOKEN` in the
     * draft and hands everything behind it — plus whatever is attached to the
     * composer — to `submit` when `Enter` arrives, so this is where a chip turns
     * into a question (with its attachments), and where an empty chip turns into
     * "show me the last one". A success outcome is what clears the composer
     * (`commit-draft`); an `error` outcome is what keeps the draft and its
     * attachments intact for the user to fix, so every refusal is returned as
     * one rather than thrown away.
     *
     * `attachments: true` is load-bearing: the host refuses an attachment-bearing
     * submit for a claim that does not declare it, before this plugin ever runs.
     * For the same reason `submit` is async — the route decides whether a big or
     * unreadable attachment is acceptable, and that answer has to reach the
     * composer before the draft is cleared.
     * A draft seeded from a selection carries the host's quote capsule, whose
     * clipboard projection is Markdown. `plainQuestionOf` expands it back to
     * the selected text before the question is sent, so the request, the
     * history entry and the card keep the exact plain-text semantics a typed
     * `/随问` line has always had.
     * @param session - the addressed client session.
     * @param followUpOf - record id this seeded draft continues; only the
     *   card's `追问` passes one. Forwarded to the route when the draft is sent.
     * @returns the command claim.
     */
    const claimFor = (session, followUpOf = '') => ({
      name: 'btw',
      token: CLAIM_TOKEN,
      hint: '直接写问题，回车发送；可以挂附件；留空回车看上一次',
      attachments: true,
      submit: async (args, _actx, attachments) => {
        const sessionId = session?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') {
          return { kind: 'error', text: '随问：找不到当前会话' }
        }
        const question = plainQuestionOf(pluginCtx, sessionId, args)
        const carried = Array.isArray(attachments) ? attachments : []
        if (question === '') {
          // Attachments without a question are not a request: saying "look at
          // this" with no words is exactly what the card would have to guess at.
          if (carried.length > 0) return { kind: 'error', text: '随问：先写问题，附件已保留' }
          seededPassages.delete(sessionId)
          forgetFollowUp(sessionId)
          void showCard(sessionId)
          return { kind: 'success' }
        }
        if (carried.length === 0) {
          seededPassages.delete(sessionId)
          forgetFollowUp(sessionId)
          void ask(sessionId, question, [], 'card', followUpOf)
          return { kind: 'success' }
        }
        const refusal = roughAttachmentRefusal(carried)
        if (refusal !== '') return { kind: 'error', text: refusal }
        const outcome = await ask(sessionId, question, carried, 'gate', followUpOf)
        if (outcome.ok === true) {
          seededPassages.delete(sessionId)
          forgetFollowUp(sessionId)
          return { kind: 'success' }
        }
        return { kind: 'error', text: outcome.text === '' ? '随问：附件没有发送成功' : outcome.text }
      },
    })

    /**
     * Hand a selected passage back to the composer as a claimed `/随问` draft
     * carrying the host's own quote capsule.
     *
     * The gesture is "put these words in front of me", not "send them": the
     * card closes afterwards, the composer takes focus, and the caret is moved
     * past the capsule so the next keystroke appends outside it. `insertQuote`
     * installs the host's atomic QuoteNode (and one trailing space); it only
     * accepts a plain-phase editor, so a bare `/随问` or `/btw` draft is cleared
     * first. `beginCommand` then inserts the chip and its separator at offset 0
     * without consuming the quote. When the host has no `insertQuote`, refuses
     * it, or will not take the chip afterwards, the 0.13.0 plain-text seed
     * remains the fallback. A quote without its `/随问` chip is never left
     * behind: Enter would post it to the main conversation as an ordinary
     * message.
     *
     * `focus()` restores the editor's caret right after the inserted chip, so a
     * DOM range covering the end of the composer is installed on the next task
     * and adopted by the editor; typing then appends after the capsule instead of
     * landing in front of it. Only standard DOM calls and the public `focus`
     * verb are involved.
     *
     * A refusal is returned as data so each entry can surface it where the
     * reader is looking: the card keeps its action-error panel, while the
     * conversation's selection pill raises a transient notice and keeps the
     * selection. A draft that still holds someone else's words is never replaced.
     * @param ctx - plugin context.
     * @param sessionId - addressed session.
     * @param text - selected visible text.
     * @param verb - the entry's verb in refusal copy (`追问` or `随问`).
     * @param origin - record the card's `追问` pill was used on (empty for the
     *   other entries, or when the record has no durable id yet).
     * @returns `{ ok: true }` when the composer accepted the seed, else the
     *   refusal detail (an empty detail means there was nothing to seed).
     */
    const seedFollowUp = (ctx, sessionId, text, verb = '追问', origin = '') => {
      const refuse = (detail) => ({ ok: false, detail })
      const seeded = typeof text === 'string' ? text.trim() : ''
      if (seeded === '') return { ok: false, detail: '' }
      // Only the card's own `追问` pill opens a chain; the main conversation's
      // `随问` and a pill on a record without a durable id stay ordinary asks.
      const seedFollowUpOf = verb === '追问' && typeof origin === 'string' ? origin : ''
      const rememberSeed = () => {
        if (seedFollowUpOf !== '') rememberFollowUp(sessionId, seedFollowUpOf)
        else forgetFollowUp(sessionId)
      }
      try {
        const binding = serviceOf(ctx, 'sessions')?.binding?.(sessionId)
        if (binding === undefined) return refuse('找不到这个会话的输入框，先回到这个会话再试。')
        const input = serviceOf(ctx, 'conversation')?.input?.for?.(binding.ctx)
        if (input === undefined) return refuse('找不到这个会话的输入框，先回到这个会话再试。')
        const state = input.state?.getSnapshot?.()
        const phase = state?.phase
        if (typeof phase === 'string' && phase !== 'plain' && phase !== 'claimed') {
          return refuse(`输入框正在发送，等它完成再${verb}。`)
        }
        if ((state?.attachmentIds?.length ?? 0) > 0) {
          return refuse(`输入框里还挂着附件，先发掉或移除再${verb}。`)
        }
        const draft = typeof state?.draft === 'string' ? state.draft.trim() : ''
        const bare = draft === ''
          || draft === CLAIM_TOKEN.trimEnd()
          || draft === '/btw'
        if (!bare) return refuse(`输入框里已经有草稿，先清空再${verb}。`)

        /**
         * Put the caret after the passage. `focus()` restores the editor's own
         * selection, which sits right after the inserted chip; choosing the end
         * of the composer as a DOM range then lets the editor adopt it, so the
         * next keystroke appends instead of landing before the quote. The extra
         * task lets the focus restoration settle before the range is installed.
         */
        const settleCaret = () => {
          input.focus?.()
          if (typeof setTimeout !== 'function') return
          setTimeout(() => {
            try {
              const active = document.activeElement
              const host = active !== null && active.isContentEditable === true
                ? active
                : active?.closest?.('[contenteditable="true"]') ?? null
              if (host === null) return
              const range = document.createRange()
              range.selectNodeContents(host)
              range.collapse(false)
              const selection = window.getSelection?.()
              selection?.removeAllRanges?.()
              selection?.addRange?.(range)
            } catch {
              // Focus still landed in the composer; the reader can click.
            }
          }, 0)
        }

        /**
         * The 0.13.0 plain-text seed, also the fallback when the host cannot
         * install a quote capsule. `beginCommand` wants the revision produced
         * by the write, and a zero-width span at offset 0 lets the host insert
         * the chip and its separator without consuming the text.
         */
        const seedPlain = () => {
          seededPassages.delete(sessionId)
          input.setDraft?.(seeded)
          if (typeof setTimeout !== 'function') {
            forgetFollowUp(sessionId)
            return { ok: true }
          }
          setTimeout(() => {
            try {
              const current = input.state?.getSnapshot?.()
              // Someone typed between the write and this macrotask: their words win.
              if (typeof current?.draft !== 'string' || current.draft.trim() !== seeded) return
              const applied = input.beginCommand?.(claimFor({ sessionId }, seedFollowUpOf), {
                start: 0,
                end: 0,
                draftRev: current.draftRev,
              })
              if (applied !== true) {
                // The chip could not be rebuilt, but a `/btw` line still reaches
                // the same claim on Enter — and leaves the caret at the end.
                // A direct `/btw` cannot carry a follow-up origin.
                forgetFollowUp(sessionId)
                input.setDraft?.(`/btw ${seeded}`)
                input.focus?.()
                return
              }
              rememberSeed()
              settleCaret()
            } catch {
              // The composer went away between the two writes; the draft is stored.
            }
          }, 0)
          return { ok: true }
        }

        // Capsule first. A bare claimed `/随问` chip is not plain-phase, and
        // `insertQuote` refuses anything but plain: clear the allowed bare
        // draft so the host can install the quote node.
        if (draft !== '') input.setDraft?.('')
        let quoted = false
        if (typeof input.insertQuote === 'function') {
          try {
            quoted = input.insertQuote(seeded) === true
          } catch {
            quoted = false
          }
        }
        if (!quoted) return seedPlain()
        const afterQuote = input.state?.getSnapshot?.()
        const applied = typeof afterQuote?.draftRev === 'number'
          && input.beginCommand?.(claimFor({ sessionId }, seedFollowUpOf), {
            start: 0,
            end: 0,
            draftRev: afterQuote.draftRev,
          }) === true
        if (!applied) {
          // Never leave a bare quote node behind: without the command chip
          // Enter would send it to the main conversation as a user message.
          try {
            input.setDraft?.('')
          } catch {
            // The plain-text seed below overwrites the draft anyway.
          }
          return seedPlain()
        }
        seededPassages.set(sessionId, seeded.replace(/\r\n?/gu, '\n'))
        rememberSeed()
        settleCaret()
        return { ok: true }
      } catch {
        return refuse('输入框没有接受这段文字。')
      }
    }

    /**
     * Close one session's card and drop its action error. Other sessions'
     * cards keep their own open state and version selection.
     * @param sessionId - the session whose card closes.
     */
    const closeCurrentCard = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const card = cardOf(sessionId)
      if (!card.open) return
      const state = stateOf(sessionId)
      const exchange = state.items[state.items.length - 1 - currentIndexOf(sessionId)]
      if (exchange !== undefined) exchange.versionIndex = undefined
      publishCard(sessionId, { open: false, actionError: null })
    }

    /**
     * Secondary action inside the host's conversation selection pill.
     *
     * The host owns the selection, its pill and its lifecycle. This component
     * only reads the passage, seeds that conversation's own composer through
     * the same path as the card's `追问`, and keeps the selection when the
     * composer refuses. It never sends: the next Enter belongs to the user.
     * @param props - host-provided selection callbacks and session scope.
     * @returns the `随问` button.
     */
    function SelectionAskAction(props) {
      const { readText, clearSelection, dismiss, sessionId } = props
      return h('button', {
        type: 'button',
        className: 'btw-selection-action',
        'data-btw-selection-ask': '',
        'aria-label': '随问：把选中的文字带进输入框（不发送）',
        title: '把选中的文字带进输入框发起随问（不发送）',
        onPointerDown: (event) => {
          // mousedown would collapse the host selection and could unmount the
          // button before its click fires.
          event.preventDefault()
        },
        onClick: () => {
          let text = null
          try {
            text = typeof readText === 'function' ? readText() : null
          } catch {
            text = null
          }
          if (typeof text !== 'string' || text.trim() === '') {
            if (typeof dismiss === 'function') dismiss()
            return
          }
          const result = seedFollowUp(pluginCtx, sessionId, text, '随问')
          if (!result.ok) {
            if (result.detail !== '') showNotice(`随问没有执行：${result.detail}`)
            return
          }
          if (typeof clearSelection === 'function') clearSelection()
          if (typeof dismiss === 'function') dismiss()
          closeCurrentCard(sessionId)
        },
      }, '随问')
    }

    /**
     * Transient refusal banner. The host's primitives Toast owns the look,
     * placement, role="alert" and click-through pointer model; a host without
     * that export gets the same copy and lifetime from a local fallback.
     * @param props.notice - `{ seq, text }` from the snapshot.
     * @returns the notice element.
     */
    function Notice(props) {
      const notice = props.notice
      const HostToast = primitives?.Toast
      if (HostToast === undefined || HostToast === null) {
        return h(NoticeFallback, { key: notice.seq, notice })
      }
      const Warning = primitives?.IconWarningOutlineRegular
      return h(HostToast, {
        key: notice.seq,
        text: notice.text,
        ...(Warning === undefined || Warning === null ? {} : { icon: h(Warning, { size: 16 }) }),
        holdMs: NOTICE_HOLD_MS,
        onDone: () => clearNotice(notice.seq),
      })
    }

    /** Notice used only when the host does not export `Toast`. */
    function NoticeFallback(props) {
      const notice = props.notice
      React.useEffect(() => {
        const timer = setTimeout(() => clearNotice(notice.seq), NOTICE_HOLD_MS + NOTICE_FADE_MS)
        return () => clearTimeout(timer)
      }, [notice.seq])
      return h('div', { className: 'btw-notice', role: 'alert' }, notice.text)
    }

    /* ------------------------------------------------------------------ */
    /* Card                                                                */
    /* ------------------------------------------------------------------ */

    /**
     * Whether a key event belongs to a text field rather than to the overlay.
     * The overlay is click-through and never steals focus, so the composer stays
     * authoritative for typing; only `Escape` is taken from it.
     * @param target - the event target.
     * @returns true when the target is an editable element.
     */
    const isTypingTarget = (target) => {
      if (target === null || typeof target !== 'object') return false
      if (target.isContentEditable === true) return true
      const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
    }

    /**
     * The edit box a key event belongs to, walking up from an inner node.
     * `activeElement` is usually the contenteditable host, but a slash-menu
     * chip can put the focus on a child; the event target then has no
     * `isContentEditable` of its own.
     * @param node - event target or active element.
     * @returns the editable element, or null.
     */
    const editableOf = (node) => {
      let current = node
      while (current !== null && typeof current === 'object') {
        if (current.isContentEditable === true) return current
        const tag = typeof current.tagName === 'string' ? current.tagName.toUpperCase() : ''
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return current
        current = current.parentElement ?? null
      }
      return null
    }

    /**
     * Whether an editable element holds no usable text. A contenteditable that
     * only contains a <br> or a zero-width space reads as empty; that is the
     * state in which the composer's ←/→ have nothing to move.
     * @param element - a contenteditable, input, textarea or select.
     * @returns true when there is no text to edit.
     */
    const editableEmpty = (element) => {
      const raw = typeof element.value === 'string' ? element.value : (element.textContent ?? '')
      return String(raw).replace(/[\s\u200b]+/gu, '') === ''
    }

    /** Localized labels for the markdown renderer's code blocks. */
    const MARKDOWN_LABELS = {
      code: {
        copyLabel: '复制',
        copiedLabel: '已复制',
        toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消换行' },
      },
      footnotes: '脚注',
    }

    /**
     * Root-overlay gate. Renders one card only for the session currently
     * displayed in the main Conversation (or the legacy most-recently-opened
     * card on old hosts). Keying the view by session id makes every transient
     * component state — menu, search, copy/export feedback, selection pill,
     * hover tip, scroll position — reset when the shown session changes, while
     * the per-session card record and thread stay in the module store.
     * @returns the card element, a notice, or null.
     */
    function BtwCard() {
      const view = React.useSyncExternalStore(subscribe, readSnapshot, readSnapshot)
      if (view.open && view.sessionId !== '') return h(BtwCardView, { key: view.sessionId })
      return view.notice === null || view.notice === undefined ? null : h(Notice, { notice: view.notice })
    }

    /**
     * One session's overlay card. Subscribes to the module store; renders the
     * notice while the card is closed.
     * @returns the card element or null.
     */
    function BtwCardView() {
      const view = React.useSyncExternalStore(subscribe, readSnapshot, readSnapshot)
      // Copy feedback lives in component state, not the module store: it is
      // per-card decoration that must not wake other subscribers.
      const [copyState, setCopyState] = React.useState(COPY_IDLE)
      const copyTimer = React.useRef(0)
      // Export feedback is its own state: the two buttons can be reporting at
      // once (copy 已复制 while export is still uploading), and one shared state
      // would make each erase the other.
      const [exportState, setExportState] = React.useState(COPY_IDLE)
      const exportTimer = React.useRef(0)
      // Long press is a second gesture on the export button. The timer and its
      // origin live in refs so an answer streaming in at 60fps cannot reset a
      // press that is already in progress; `holding` is cosmetic only. The
      // latest snapshot is kept in a ref because the 500ms timer fires from the
      // closure of the render that started the press, and a streaming answer
      // changes between the two.
      const [holding, setHolding] = React.useState(false)
      const [downloadName, setDownloadName] = React.useState('')
      const holdTimer = React.useRef(0)
      const holdOrigin = React.useRef(null)
      const holdCleanup = React.useRef(null)
      const holdFired = React.useRef(false)
      const cancelSwallow = React.useRef(false)
      // A click is swallowed only inside a short window after a fired/cancelled
      // hold: the click follows pointerup synchronously, but a stale flag must
      // never eat an unrelated keyboard activation later.
      const suppressClickUntil = React.useRef(0)
      const viewRef = React.useRef(view)
      const downloadUrl = React.useRef('')
      React.useEffect(() => {
        viewRef.current = view
      })
      React.useEffect(() => () => {
        window.clearTimeout(copyTimer.current)
        window.clearTimeout(exportTimer.current)
        window.clearTimeout(holdTimer.current)
        holdCleanup.current?.()
        holdCleanup.current = null
        if (downloadUrl.current !== '') URL.revokeObjectURL(downloadUrl.current)
        downloadUrl.current = ''
      }, [])
      // Hover card for the matrix: `{ position, left }`, or null when no bar is
      // hovered. Kept in component state so hovering never republishes the store.
      const [tip, setTip] = React.useState(null)
      const trackRef = React.useRef(null)
      // The answer scroll box: switching version (or record) starts the new
      // answer at the top instead of wherever the previous one was scrolled to.
      const bodyRef = React.useRef(null)
      // Selection follow-up: `{ text, rect }` for the pill, and its DOM node.
      // Component state, not the module snapshot: a selection is per-open-card
      // decoration and must not wake every other subscriber.
      const [follow, setFollow] = React.useState(null)
      const followRef = React.useRef(null)
      const followFrame = React.useRef(0)
      const followPointer = React.useRef(false)

      // Place the pill before paint: measured after render, then fixed under the
      // selection's last line (or above it when the viewport ran out of room).
      React.useLayoutEffect(() => {
        const el = followRef.current
        if (follow === null || el === null) return
        const width = el.offsetWidth
        const height = el.offsetHeight
        const left = Math.max(8, Math.min(
          follow.rect.left + follow.rect.width / 2 - width / 2,
          window.innerWidth - width - 8,
        ))
        let top = follow.rect.bottom + FOLLOW_GAP_PX
        if (top + height > window.innerHeight - 8
          && follow.rect.top - FOLLOW_GAP_PX - height >= 8) {
          top = follow.rect.top - FOLLOW_GAP_PX - height
        }
        el.style.left = `${left}px`
        el.style.top = `${top}px`
        el.style.visibility = 'visible'
      }, [follow])

      // Watch the answer body for a real selection. Pointer bookkeeping keeps
      // the drag itself from flashing the pill (it appears on release), while
      // selectionchange still covers long-press/touch and double-click.
      React.useEffect(() => {
        if (!view.open) return undefined
        const body = bodyRef.current
        if (body === null) return undefined
        const doc = body.ownerDocument
        const read = () => {
          const live = viewRef.current
          if (!live.open || live.phase === 'streaming' || live.retrying === true) return null
          const selection = doc.getSelection?.()
          if (selection === null || selection === undefined
            || selection.rangeCount !== 1 || selection.isCollapsed) return null
          const range = selection.getRangeAt(0)
          const elementOf = (node) => (node instanceof Element ? node : node.parentElement)
          const start = elementOf(range.startContainer)
          const end = elementOf(range.endContainer)
          if (start === null || end === null || !body.contains(start) || !body.contains(end)) return null
          const blocked = 'button, [data-text-interaction-exclude], .katex-mathml, .sr-only'
          if (start.closest(blocked) !== null || end.closest(blocked) !== null) return null
          let text = ''
          try {
            text = answerTextOf(range)
          } catch {
            // A detached fragment is not a passage worth quoting.
            return null
          }
          if (text === '') return null
          const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0)
          const rect = rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect()
          if (rect.width === 0 && rect.height === 0) return null
          return { text, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom } }
        }
        const refresh = () => {
          const next = read()
          setFollow((previous) => {
            if (next === null) return null
            if (previous !== null && previous.text === next.text
              && previous.rect.left === next.rect.left && previous.rect.top === next.rect.top) {
              return previous
            }
            return next
          })
        }
        const schedule = () => {
          if (typeof window.requestAnimationFrame !== 'function') {
            refresh()
            return
          }
          if (followFrame.current !== 0) return
          followFrame.current = window.requestAnimationFrame(() => {
            followFrame.current = 0
            refresh()
          })
        }
        const onPointerDown = (event) => {
          if (followRef.current !== null && followRef.current.contains(event.target)) return
          followPointer.current = true
          setFollow(null)
        }
        const onPointerUp = (event) => {
          followPointer.current = false
          if (followRef.current !== null && followRef.current.contains(event.target)) return
          schedule()
        }
        const onSelectionChange = () => {
          if (followPointer.current) return
          if (followRef.current !== null && followRef.current.contains(doc.activeElement)) return
          schedule()
        }
        const dismiss = () => {
          if (followFrame.current !== 0) {
            window.cancelAnimationFrame(followFrame.current)
            followFrame.current = 0
          }
          setFollow(null)
        }
        doc.addEventListener('pointerdown', onPointerDown, true)
        doc.addEventListener('pointerup', onPointerUp)
        doc.addEventListener('selectionchange', onSelectionChange)
        doc.addEventListener('scroll', dismiss, true)
        window.addEventListener('resize', dismiss)
        window.addEventListener('blur', dismiss)
        return () => {
          doc.removeEventListener('pointerdown', onPointerDown, true)
          doc.removeEventListener('pointerup', onPointerUp)
          doc.removeEventListener('selectionchange', onSelectionChange)
          doc.removeEventListener('scroll', dismiss, true)
          window.removeEventListener('resize', dismiss)
          window.removeEventListener('blur', dismiss)
          if (followFrame.current !== 0) {
            window.cancelAnimationFrame(followFrame.current)
            followFrame.current = 0
          }
          setFollow(null)
        }
      }, [view.open])

      // A different exchange/version (or a closed card) invalidates the passage.
      React.useEffect(() => {
        setFollow(null)
      }, [view.sessionId, view.index, view.versionIndex, view.open])

      // Side-question defaults live on the host, one global preference shared by
      // every Session and every browser. The card keeps a copy for the gear's
      // dot and labels; the host remains the authority for each question.
      const [settings, setSettings] = React.useState(null)
      const [menuOpen, setMenuOpen] = React.useState(false)
      const [pane, setPane] = React.useState('root')
      const [catalog, setCatalog] = React.useState(null)
      const [catalogLoading, setCatalogLoading] = React.useState(false)
      const [catalogError, setCatalogError] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [menuError, setMenuError] = React.useState('')
      const [menuStyle, setMenuStyle] = React.useState({ position: 'fixed', left: 12, top: 12, width: 320 })
      const layerRef = React.useRef(null)
      const gearRef = React.useRef(null)
      const menuRef = React.useRef(null)

      // Keep the dot honest after a refresh or after the menu changes the value.
      React.useEffect(() => {
        if (!view.open) return undefined
        let cancelled = false
        void getSettings()
          .then((next) => { if (!cancelled) setSettings(next) })
          .catch(() => {})
        return () => { cancelled = true }
      }, [view.open, view.sessionId])

      /** Anchor the menu under the gear; flip above it when the card is low. */
      const placeMenu = () => {
        const anchor = gearRef.current
        if (anchor === null) return
        const rect = anchor.getBoundingClientRect()
        const width = Math.max(260, Math.min(320, window.innerWidth - 24))
        const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))
        const below = window.innerHeight - rect.bottom - 16
        const above = rect.top - 16
        const openUp = below < 260 && above > below
        const maxHeight = Math.max(160, Math.min(360, openUp ? above : below))
        setMenuStyle(openUp
          ? { position: 'fixed', left, bottom: Math.max(12, window.innerHeight - rect.top + 8), width, maxHeight }
          : { position: 'fixed', left, top: rect.bottom + 8, width, maxHeight })
      }

      React.useLayoutEffect(() => {
        if (!menuOpen) return undefined
        placeMenu()
        const onResize = () => placeMenu()
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [menuOpen])

      // The menu is portaled outside the card, so opening it must hand it the
      // keyboard explicitly; otherwise Arrow keys would still reach the card.
      React.useLayoutEffect(() => {
        if (!menuOpen) return
        const first = menuRef.current?.querySelector(
          'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled])',
        )
        if (typeof first?.focus === 'function') first.focus()
      }, [menuOpen, pane])

      React.useEffect(() => {
        if (!menuOpen) return undefined
        const onPointerDown = (event) => {
          if (gearRef.current?.contains(event.target) === true) return
          if (menuRef.current?.contains(event.target) === true) return
          setMenuOpen(false)
          setPane('root')
        }
        document.addEventListener('mousedown', onPointerDown)
        return () => document.removeEventListener('mousedown', onPointerDown)
      }, [menuOpen])

      // A new exchange is a new question; the menu is about the next one.
      React.useEffect(() => {
        setMenuOpen(false)
        setPane('root')
        setMenuError('')
      }, [view.index])

      // Closing the card unmounts the portal; drop the menu state so reopening
      // the card never restores a stale pane.
      React.useEffect(() => {
        if (view.open) return
        setMenuOpen(false)
        setPane('root')
        setMenuError('')
      }, [view.open])

      const closeMenu = () => {
        setMenuOpen(false)
        setPane('root')
        setMenuError('')
        setSaving(false)
      }

      const openMenu = () => {
        if (menuOpen) {
          closeMenu()
          return
        }
        setFollow(null)
        setMenuOpen(true)
        setPane('root')
        setQuery('')
        setMenuError('')
        setCatalogError('')
        setCatalogLoading(true)
        void Promise.all([getSettings(), getModels(view.sessionId)])
          .then(([nextSettings, nextCatalog]) => {
            setSettings(nextSettings)
            setCatalog(nextCatalog)
          })
          .catch((error) => setCatalogError(messageOf(error)))
          .finally(() => setCatalogLoading(false))
      }

      /** Persist one preference. Model picks stay in the menu; the rest close it. */
      const save = (next, closeAfter) => {
        if (saving) return
        setSaving(true)
        setMenuError('')
        void putSettings(next)
          .then((stored) => {
            setSettings(stored)
            setSaving(false)
            if (closeAfter) closeMenu()
            else {
              setPane('root')
              setQuery('')
            }
          })
          .catch((error) => {
            setSaving(false)
            setMenuError(messageOf(error))
          })
      }

      const chooseModel = (group, model) => {
        const previousEffort = settings?.mode === 'model' ? settings.reasoningEffort : undefined
        const efforts = model.reasoning?.efforts ?? []
        const keep = previousEffort !== undefined && efforts.some((effort) => effort.id === previousEffort)
          ? previousEffort
          : undefined
        save({
          mode: 'model',
          provider: group.id,
          model: model.id,
          ...keep === undefined ? {} : { reasoningEffort: keep },
        }, false)
      }

      const chooseEffort = (effort) => {
        if (settings?.mode !== 'model') return
        save({
          mode: 'model',
          provider: settings.provider,
          model: settings.model,
          ...effort === '' || effort === undefined ? {} : { reasoningEffort: effort },
        }, true)
      }

      const chooseFollow = () => save({ mode: 'follow' }, true)

      const backOut = () => {
        if (pane !== 'root') setPane('root')
        else closeMenu()
      }

      const onMenuKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          backOut()
          return
        }
        if (event.key === 'Tab') {
          // Keep Tab inside the portaled menu: Tab commits the focused row,
          // Shift+Tab backs out one level — the same contract as the composer.
          event.preventDefault()
          if (event.shiftKey) {
            backOut()
            return
          }
          const active = document.activeElement
          if (active?.tagName === 'BUTTON' && active.getAttribute('aria-disabled') === 'true') {
            // A disabled-with-reason row cannot commit; advance past it instead
            // of leaving Tab dead on the same button.
            const candidates = Array.from(menuRef.current?.querySelectorAll(
              'button[role="menuitem"]:not([disabled]):not([aria-disabled="true"]), button[role="menuitemradio"]:not([disabled]):not([aria-disabled="true"])',
            ) ?? [])
            const after = candidates.find((item) => active.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING)
            if (after !== undefined) after.focus()
            else backOut()
            return
          }
          if (active?.tagName === 'BUTTON') active.click()
          else menuRef.current?.querySelector('button:not([disabled]):not([aria-disabled="true"])')?.focus()
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        const items = Array.from(menuRef.current?.querySelectorAll(
          'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled])',
        ) ?? [])
        if (items.length === 0) return
        event.preventDefault()
        const at = items.indexOf(document.activeElement)
        const step = event.key === 'ArrowDown' ? 1 : -1
        const next = at === -1 ? (step === 1 ? 0 : items.length - 1) : (at + step + items.length) % items.length
        items[next]?.focus()
      }

      const selectedGroup = settings?.mode === 'model'
        ? catalog?.groups?.find((group) => group.id === settings.provider)
        : undefined
      const selectedModel = settings?.mode === 'model'
        ? selectedGroup?.models?.find((model) => model.id === settings.model)
        : undefined
      const selectedModelName = settings?.mode === 'model'
        ? selectedModel?.name ?? settings.model
        : '跟随会话'
      // An omitted effort means "whatever the model defaults to"; show the name
      // that will actually run, not a vague 默认, once the catalog is loaded.
      const effectiveEffort = settings?.mode === 'model'
        ? settings.reasoningEffort ?? selectedModel?.reasoning?.defaultEffort
        : undefined
      const selectedEffortName = settings?.mode === 'model'
        ? selectedModel?.reasoning?.efforts?.find((effort) => effort.id === effectiveEffort)?.name ?? '默认'
        : '跟随会话'
      const showEffort = settings?.mode !== 'model'
        || selectedModel === undefined
        || selectedModel.reasoning !== undefined
      const totalModels = catalog?.groups?.reduce((sum, group) => sum + group.models.length, 0) ?? 0
      const showSearch = totalModels > 4
      const visibleGroups = (catalog?.groups ?? []).map((group) => {
        const needle = query.trim().toLowerCase()
        return {
          ...group,
          models: needle === ''
            ? group.models
            : group.models.filter((model) => model.name.toLowerCase().includes(needle)
              || model.id.toLowerCase().includes(needle)),
        }
      }).filter((group) => group.models.length > 0)
      const currentEffort = effectiveEffort ?? ''
      const effortChoices = selectedModel?.reasoning === undefined
        ? []
        : [
            ...selectedModel.reasoning.defaultEffort === undefined
              ? [{ id: '', name: '默认' }]
              : [],
            ...selectedModel.reasoning.efforts,
          ]
      const check = h(primitives.IconCheckOutlineRegular, { className: 'btw-menu-check' })
      const chevron = h(primitives.IconChevronRightOutlineRegular, { className: 'btw-menu-chevron' })

      const menu = menuOpen && typeof document !== 'undefined'
        ? createPortal(h('div', {
            ref: menuRef,
            className: 'btw-menu',
            style: menuStyle,
            role: 'menu',
            'aria-label': '随问默认模型',
            onKeyDown: onMenuKeyDown,
          },
            h('div', { className: 'btw-menu-caption' }, '随问默认 · 全局 · 下一条生效'),
            typeof menuError === 'string' && menuError !== ''
              ? h('div', { className: 'btw-menu-error' }, menuError)
              : null,
            typeof catalogError === 'string' && catalogError !== ''
              ? h('div', { className: 'btw-menu-error' }, catalogError)
              : null,
            pane === 'root'
              ? [
                  h(WithTip, {
                    key: 'model-cell',
                    side: 'left',
                    label: '设置随问默认模型（全局，下一条生效）',
                  }, h('button', {
                    type: 'button',
                    role: 'menuitem',
                    className: 'btw-menu-cell',
                    onClick: () => setPane('model'),
                  },
                    h('span', { className: 'btw-menu-cell-label' }, '模型'),
                    h('span', { className: 'btw-menu-cell-value' }, selectedModelName),
                    chevron)),
                  showEffort
                    ? h(WithTip, {
                        key: 'effort-cell',
                        side: 'left',
                        label: settings?.mode === 'model'
                          ? '设置随问的思考强度（只影响之后的随问）'
                          : '跟随会话时使用会话当前的思考强度；先选一个固定模型再设置',
                      }, h('button', {
                        type: 'button',
                        role: 'menuitem',
                        className: 'btw-menu-cell',
                        'aria-disabled': settings?.mode === 'model' ? undefined : 'true',
                        onClick: settings?.mode === 'model' ? () => setPane('effort') : undefined,
                      },
                        h('span', { className: 'btw-menu-cell-label' }, '思考强度'),
                        h('span', { className: 'btw-menu-cell-value' }, selectedEffortName),
                        chevron))
                    : null,
                ]
              : pane === 'model'
                ? [
                    h(WithTip, {
                      key: 'follow',
                      side: 'left',
                      label: '每条随问使用该会话当时的模型与思考强度',
                    }, h('button', {
                      type: 'button',
                      role: 'menuitemradio',
                      'aria-checked': settings?.mode !== 'model',
                      className: 'btw-menu-option btw-menu-follow',
                      disabled: saving,
                      onClick: chooseFollow,
                    },
                      h('span', { className: 'btw-menu-option-copy' },
                        h('span', { className: 'btw-menu-option-name' }, '跟随会话'),
                        h('span', { className: 'btw-menu-option-sub' },
                          catalog?.session === null || catalog?.session === undefined
                            ? '各会话使用自己当前的模型'
                            : `当前：${catalog.session.provider} / ${catalog.session.model}`)),
                      settings?.mode !== 'model' ? check : null)),
                    showSearch
                      ? h('input', {
                          key: 'search',
                          className: 'btw-menu-search',
                          type: 'search',
                          placeholder: '搜索模型…',
                          value: query,
                          onChange: (event) => setQuery(event.target.value),
                        })
                      : null,
                    catalogLoading
                      ? h('div', { key: 'loading', className: 'btw-menu-status' }, '正在加载模型…')
                      : null,
                    ...visibleGroups.map((group) => h('div', {
                      key: `group-${group.id}`,
                      className: 'btw-menu-group',
                    },
                      h('div', { className: 'btw-menu-group-label' }, group.id === 'deepseek-account' ? 'DeepSeek 账号' : group.name),
                      group.models.map((model) => {
                        const selected = settings?.mode === 'model'
                          && settings.provider === group.id
                          && settings.model === model.id
                        return h(WithTip, {
                          key: `model-${group.id}-${model.id}`,
                          side: 'left',
                          label: model.description ?? model.name,
                        }, h('button', {
                          type: 'button',
                          role: 'menuitemradio',
                          'aria-checked': selected,
                          className: 'btw-menu-option',
                          disabled: saving,
                          onClick: () => chooseModel(group, model),
                        },
                          h('span', { className: 'btw-menu-option-copy' },
                            h('span', { className: 'btw-menu-option-name' }, model.name)),
                          selected ? check : null))
                      }))),
                    ...(catalog?.failures ?? []).map((failure) => h('div', {
                      key: `failure-${failure.id}`,
                      className: 'btw-menu-warning',
                    }, `${failure.name} 加载失败：${failure.message}`)),
                    catalogLoading === false && visibleGroups.length === 0
                      ? h('div', { key: 'empty', className: 'btw-menu-status' }, '没有匹配的模型')
                      : null,
                  ]
                : [
                    ...effortChoices.map((effort) => h(WithTip, {
                      key: `effort-${effort.id}`,
                      side: 'left',
                      label: `把随问的思考强度设为「${effort.name}」（下一条生效）`,
                    }, h('button', {
                      type: 'button',
                      role: 'menuitemradio',
                      'aria-checked': currentEffort === effort.id,
                      className: 'btw-menu-option',
                      disabled: saving,
                      onClick: () => chooseEffort(effort.id),
                    },
                      h('span', { className: 'btw-menu-option-copy' },
                        h('span', { className: 'btw-menu-option-name' }, effort.name)),
                      currentEffort === effort.id ? check : null))),
                    effortChoices.length === 0
                      ? h('div', { key: 'no-effort', className: 'btw-menu-status' }, '这个模型没有思考强度')
                      : null,
                  ],
          ), layerRef.current ?? document.body)
        : null

      // Keep the current bar in view: a long record file puts the newest bar far
      // to the right, and an opened card that shows the left end would hide the
      // very position it is on.
      React.useEffect(() => {
        const track = trackRef.current
        if (track === null || !view.open) return
        const bar = track.querySelector('.btw-bar-current')
        if (bar === null || typeof bar.scrollIntoView !== 'function') return
        bar.scrollIntoView({ inline: 'center', block: 'nearest' })
      }, [view.open, view.index, view.sessionId, view.strip.length])

      // The old answer texts are not in the page: pull them once for the record
      // on screen so the first click on a version key does not wait. A failure
      // here is silent — the click retries it and reports why.
      React.useEffect(() => {
        if (!view.open || view.attemptsLoaded || view.attemptCount <= 0 || view.retrying) return
        const state = stateOf(view.sessionId)
        const exchange = state.items[state.items.length - 1 - view.index]
        if (exchange === undefined || exchange.id === '' || exchange.attemptsLoaded) return
        void ensureAttempts(view.sessionId, exchange).catch(() => {})
      }, [view.open, view.sessionId, view.index, view.attemptCount, view.attemptsLoaded, view.retrying])

      // A switched version is a different answer; reading it from the middle of
      // the previous scroll position makes no sense.
      React.useEffect(() => {
        const body = bodyRef.current
        if (body !== null) body.scrollTop = 0
      }, [view.open, view.sessionId, view.index, view.versionIndex])

      /**
       * Copy the shown exchange and report the outcome on the button itself.
       * A silent success is indistinguishable from a silent failure — the exact
       * reason this control was useless before.
       */
      const copy = () => {
        // A retry is rewriting this exchange's answer; copying the empty slot
        // would hand the reader the question and call it the exchange. An older
        // failed version has no answer to copy at all.
        if (view.retrying === true || view.versionFailed === true) return
        const text = view.answer === ''
          ? view.question
          : `${view.question}\n\n${view.answer}`
        if (text === '') return
        void copyText(text).then((ok) => {
          setCopyState(ok ? COPY_DONE : COPY_FAILED)
          window.clearTimeout(copyTimer.current)
          copyTimer.current = window.setTimeout(() => setCopyState(COPY_IDLE), COPY_FEEDBACK_MS)
        })
      }

      /**
       * Write the shown exchange to a markdown file and attach it to the input.
       * The button reports the outcome on itself, exactly like `复制`; a failure
       * also surfaces in the panel under the card, because "did it attach?"
       * needs a sentence, not a glyph.
       */
      const exportMarkdown = () => {
        if (view.exporting === true || view.versionFailed === true) return
        // Export the version on screen, not the record's current answer: the
        // whole point of flipping versions is to carry one of them away.
        void exportFile(pluginCtx, view.sessionId, view.index, {
          question: view.question,
          answer: view.answer,
          version: view.versionIndex + 1,
          total: view.versionCount,
        }).then((ok) => {
          setExportState(ok ? COPY_DONE : COPY_FAILED)
          window.clearTimeout(exportTimer.current)
          exportTimer.current = window.setTimeout(() => setExportState(COPY_IDLE), EXPORT_FEEDBACK_MS)
        })
      }

      /**
       * File name for one exchange's download, matching the host's export name.
       *
       * `view.index` counts from the newest exchange and `view.total` is how many
       * the card has loaded, so `total - index` is the same 1-based position the
       * short press sends to `/api/btw.export`; both gestures therefore name the
       * same exchange the same way. A non-current answer version adds `-v<k>`
       * so two versions of one record do not overwrite each other.
       * @param current - the card snapshot.
       * @returns `btw-<session short id>-<position>[-v<k>].md`.
       */
      const downloadNameOf = (current) => {
        const shortId = typeof current.sessionId === 'string'
          ? current.sessionId.replace(/^session-/, '').slice(0, 8)
          : ''
        const position = Number.isInteger(current.total) && Number.isInteger(current.index)
          ? Math.max(1, current.total - current.index)
          : 1
        const version = Number.isInteger(current.versionIndex) ? current.versionIndex + 1 : 0
        const total = Number.isInteger(current.versionCount) ? current.versionCount : 1
        const suffix = version >= 1 && total >= 2 && version < total ? `-v${version}` : ''
        return `btw-${shortId}-${position}${suffix}.md`
      }

      /**
       * Download the shown exchange as a markdown file.
       *
       * Same bytes a short press leaves in `%TEMP%`: question and answer, plus
       * the `## 附件` appendix when the record has attachments. It goes straight
       * to the browser's download directory — no host round trip, so a stream
       * still being written (or a host half that was never restarted) can still
       * download, and the file is requested inside the gesture. The draft, the
       * composer and `%TEMP%` are not touched.
       */
      const downloadMarkdown = () => {
        const current = viewRef.current
        if (current.retrying === true || current.exporting === true || current.versionFailed === true) return
        const question = current.question
        const answer = current.answer
        if (question === '' && answer === '') return
        const markdown = answer === '' ? `${question}\n` : `${question}\n\n${answer}\n`
        const appendix = attachmentAppendix(current.attachments)
        const body = appendix === '' ? markdown : `${markdown.trimEnd()}\n\n${appendix}\n`
        const name = downloadNameOf(current)
        try {
          const url = URL.createObjectURL(new Blob([body], { type: 'text/markdown' }))
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = name
          anchor.style.display = 'none'
          document.body.append(anchor)
          anchor.click()
          anchor.remove()
          // One copy per card is enough: releasing the previous URL at the next
          // download (and on unmount) keeps memory bounded without racing the
          // browser's own read of the blob the click just started.
          if (downloadUrl.current !== '') URL.revokeObjectURL(downloadUrl.current)
          downloadUrl.current = url
        } catch (error) {
          setExportState(COPY_FAILED)
          window.clearTimeout(exportTimer.current)
          exportTimer.current = window.setTimeout(() => setExportState(COPY_IDLE), EXPORT_FEEDBACK_MS)
          publishCard(view.sessionId, { actionError: { title: '下载失败', detail: messageOf(error) } })
          return
        }
        setDownloadName(name)
        setExportState(DOWNLOADED)
        window.clearTimeout(exportTimer.current)
        exportTimer.current = window.setTimeout(() => {
          setExportState(COPY_IDLE)
          setDownloadName('')
        }, EXPORT_FEEDBACK_MS)
      }

      /** Stop a hold without acting on it; `swallow` also cancels its click. */
      const endHold = (swallow) => {
        window.clearTimeout(holdTimer.current)
        holdTimer.current = 0
        holdOrigin.current = null
        holdCleanup.current?.()
        holdCleanup.current = null
        setHolding(false)
        if (swallow) cancelSwallow.current = true
      }

      /** Turn the hold into a download; the release's click must be swallowed. */
      const fireHold = () => {
        window.clearTimeout(holdTimer.current)
        holdTimer.current = 0
        holdOrigin.current = null
        holdCleanup.current?.()
        holdCleanup.current = null
        setHolding(false)
        holdFired.current = true
        downloadMarkdown()
      }

      /**
       * Begin the long-press timer.
       *
       * The same pointer sequence also produces the click that attaches the
       * file, so `holdFired` / `cancelSwallow` decide on release whether that
       * click must be swallowed. Scroll and wheel cancel the hold: the reader
       * was moving the page, not the button.
       */
      const beginHold = (event) => {
        if (event.button !== 0) return
        const current = viewRef.current
        if (current.retrying === true || current.exporting === true) return
        if (current.question === '' && current.answer === '') return
        endHold(false)
        holdFired.current = false
        cancelSwallow.current = false
        suppressClickUntil.current = 0
        holdOrigin.current = { x: event.clientX, y: event.clientY }
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId)
        } catch {
          // Capture is an optimisation for release-outside; the movement and
          // leave guards below still cancel the hold without it.
        }
        const cancel = () => endHold(true)
        window.addEventListener('scroll', cancel, { passive: true, capture: true })
        window.addEventListener('wheel', cancel, { passive: true, capture: true })
        holdCleanup.current = () => {
          window.removeEventListener('scroll', cancel, true)
          window.removeEventListener('wheel', cancel, true)
        }
        setHolding(true)
        holdTimer.current = window.setTimeout(fireHold, HOLD_MS)
      }

      /** Cancel a hold when the pointer drifts too far. */
      const moveHold = (event) => {
        const origin = holdOrigin.current
        if (origin === null) return
        const dx = event.clientX - origin.x
        const dy = event.clientY - origin.y
        if (dx * dx + dy * dy > HOLD_MOVE_PX * HOLD_MOVE_PX) endHold(true)
      }

      /** Release: swallow the click only if the hold already fired or was cancelled. */
      const releaseHold = () => {
        const swallow = holdFired.current || cancelSwallow.current
        endHold(false)
        holdFired.current = false
        cancelSwallow.current = false
        if (swallow) suppressClickUntil.current = Date.now() + 350
      }

      /** Pointer cancelled (scroll/OS): no click will follow, so drop the flags. */
      const abortHold = () => {
        endHold(false)
        holdFired.current = false
        cancelSwallow.current = false
      }

      /** The button click: short press, or the keyboard/mouse Shift+click download. */
      const onExportClick = (event) => {
        if (Date.now() < suppressClickUntil.current) {
          suppressClickUntil.current = 0
          return
        }
        if (event.shiftKey) {
          downloadMarkdown()
          return
        }
        exportMarkdown()
      }

      /**
       * Shift+Enter / Shift+Space is the keyboard spelling of the long press.
       * Preventing default stops the button's own click, so the file downloads
       * exactly once.
       */
      const onExportKeyDown = (event) => {
        if ((event.key === 'Enter' || event.key === ' ') && event.shiftKey) {
          event.preventDefault()
          downloadMarkdown()
        }
      }

      /** Close this session's card and drop any action failure with it. */
      const closeCard = () => {
        setFollow(null)
        // Version browsing is deliberately read-only and per-open-card: closing
        // drops the picked version so the next open starts from the current
        // answer again. The record itself is untouched; the shared close also
        // serves the main conversation's selection action.
        closeCurrentCard(view.sessionId)
      }

      /**
       * Hand the pill's passage to the composer and close the card.
       *
       * The seed itself may refuse (busy composer, someone else's draft, a
       * missing session); that refusal goes to the card's error panel, so the
       * card stays open and the selection can be retried.
       */
      const onFollow = () => {
        const current = follow
        if (current === null) return
        // The record the passage was picked from: everything from it to the
        // newest becomes non-tail when this follow-up is actually sent. A live
        // record without a durable id cannot be addressed, so it seeds an
        // ordinary question instead of changing any boundary.
        const currentState = stateOf(view.sessionId)
        const exchange = currentState.items[currentState.items.length - 1 - currentIndexOf(view.sessionId)]
        const origin = typeof exchange?.id === 'string' ? exchange.id : ''
        const result = seedFollowUp(pluginCtx, view.sessionId, current.text, '追问', origin)
        setFollow(null)
        if (!result.ok) {
          if (result.detail !== '') {
            publishCard(view.sessionId, { actionError: { title: '追问没有执行', detail: result.detail } })
          }
          return
        }
        window.getSelection?.()?.removeAllRanges?.()
        closeCard()
      }

      React.useEffect(() => {
        if (!view.open) return undefined
        const onKeyDown = (event) => {
          if (event.defaultPrevented === true) return
          // The gear menu owns the keyboard while it is open; Escape backs out
          // of it instead of closing the whole card.
          if (menuOpen) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              if (pane === 'root') closeMenu()
              else setPane('root')
            }
            return
          }
          if (event.ctrlKey || event.metaKey || event.altKey) return
          // A visible `追问` pill owns Escape only: the first Escape drops the
          // pill, the next one closes the card, and the answer stays on screen.
          if (follow !== null && event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setFollow(null)
            return
          }
          // Escape is the one key the card may take from the composer (the
          // composer's own Escape only dismisses the slash menu). Everything
          // else — Space, Tab, printable keys — belongs to whoever is typing:
          // an overlay that eats Tab breaks `/btw` completion, and one that eats
          // Space breaks the question itself.
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeCard()
            return
          }
          // The pill is a real button: let Space/Enter activate it instead of
          // treating Space as "close the card" and arrows as version keys.
          if (followRef.current !== null && followRef.current.contains(event.target)) return
          // ←/→ move between answer versions without stealing the composer's
          // keys: only when the card owns the keyboard (focus inside the card,
          // on the page itself) or the focused edit box is empty — the state
          // right after submitting a question. A draft, a host tab list or a
          // settings breadcrumb keeps its own arrows.
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            if (event.shiftKey) return
            const active = document.activeElement
            const inLayer = layerRef.current !== null && layerRef.current.contains(active)
            const neutral = active === null || active === document.body || active === document.documentElement
            const edit = editableOf(active)
            const emptyEdit = edit !== null && editableEmpty(edit)
            if (!inLayer && !neutral && !emptyEdit) return
            const live = viewRef.current
            if (live.versionCount <= 1) return
            if (live.retrying === true || live.exporting === true || live.tailing === true) return
            const atStart = live.versionIndex <= 0
            const atEnd = live.versionIndex >= live.versionCount - 1
            if ((event.key === 'ArrowLeft' && atStart) || (event.key === 'ArrowRight' && atEnd)) return
            event.preventDefault()
            event.stopPropagation()
            void stepVersion(live.sessionId, event.key === 'ArrowLeft' ? 'prev' : 'next')
            return
          }
          if (isTypingTarget(event.target)) return
          if (event.key === ' ' || event.key === 'Spacebar') {
            event.preventDefault()
            event.stopPropagation()
            closeCard()
            return
          }
          if (event.key === '[' || event.key === ']') {
            const state = stateOf(view.sessionId)
            if (state.items.length < 2 && !state.hasOlder) return
            event.preventDefault()
            event.stopPropagation()
            // `[` walks back into older exchanges, `]` returns toward the newest;
            // `go` pulls the previous page in when the walk leaves what is loaded.
            void go(view.sessionId, event.key === '[' ? 1 : -1)
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [view.open, view.index, view.sessionId, menuOpen, pane, follow])

      const noticeNode = view.notice === null || view.notice === undefined
        ? null
        : h(Notice, { notice: view.notice })

      if (!view.open) return noticeNode

      const streaming = view.phase === 'streaming'
      // A cut-off answer keeps its text and explains itself underneath: hiding a
      // half answer behind a red block would throw away the part the model did
      // manage to write. A failure with no text at all is only the red block.
      const answerBlock = view.answer === '' ? null : h(Markdown, { text: view.answer, streaming })
      const emptyBlock = view.answer === '' && view.error === ''
        ? h('div', { className: 'btw-empty' }, view.question === '' && view.total === 0
          ? '还没有随问。在输入框里输入 /btw 你的问题。'
          : streaming ? (view.retrying === true ? '正在重新生成…' : '正在作答…') : '这次随问没有产生答案')
        : null
      const errorBlock = view.error === ''
        ? null
        : h('div', { className: view.answer === '' ? 'btw-error' : 'btw-note' }, view.error)
      const body = [answerBlock, emptyBlock, errorBlock]

      // The matrix: one bar per exchange, oldest on the left, current filled in.
      // A tail leaves a gap plus a hairline after its bar, which is the only place
      // the segment boundary is written down — the bars themselves stay uniform,
      // so "which segment" is read from the gap, not from a second colour.
      const bars = view.strip.map((entry, position) => {
        // `position` counts from the oldest loaded exchange; the snapshot's index
        // counts back from the newest, so the two have to be flipped.
        const newer = view.strip.length - 1 - position
        const current = newer === view.index
        // The same anchor logic serves hovering and keyboard focus: a bar is a
        // button, so Tab can land on it and the preview must not be
        // mouse-only.
        const showTipAt = (event) => {
          const track = trackRef.current
          const box = event.currentTarget.getBoundingClientRect()
          const base = track === null ? box.left : track.getBoundingClientRect().left
          setTip({ position, left: Math.max(0, box.left - base) })
        }
        const bar = h('button', {
          key: entry.id === '' ? `bar-${position}` : entry.id,
          type: 'button',
          className: current ? 'btw-bar btw-bar-current' : 'btw-bar',
          'aria-label': `第 ${position + 1} 条随问`,
          'aria-current': current ? 'true' : undefined,
          title: '',
          onClick: () => {
            setTip(null)
            selectRecord(view.sessionId, newer)
          },
          onMouseEnter: showTipAt,
          onMouseLeave: () => setTip(null),
          onFocus: showTipAt,
          onBlur: () => setTip(null),
        })
        if (entry.tail !== true) return bar
        return [bar, h('span', { key: `gap-${position}`, className: 'btw-gap', 'aria-hidden': 'true' })]
      })
      const hovered = tip === null ? undefined : view.strip[tip.position]
      const strip = h('div', {
        className: view.strip.length === 0 ? 'btw-strip btw-strip-empty' : 'btw-strip',
      },
        view.strip.length === 0 ? null : h('div', { className: 'btw-track', ref: trackRef }, bars),
        hovered === undefined
          ? null
          : h('span', { className: 'btw-tip', style: { left: `${tip.left}px` } },
            hovered.question === '' ? '（空问题）' : hovered.question,
            h('span', { className: 'btw-tip-meta' },
              `#${tip.position + 1}`, hovered.at === '' ? '' : ` · ${stampOf(hovered.at)}`)),
      )

      // The answer version strip: four keys at the two ends, `Y / X` and the
      // selected version's model between two rules. The count and the byline
      // are on every record; only a record with a second version gets the keys.
      // A single version is `1 / 1 · model` — the same line, nothing to press.
      const versionBusy = view.retrying === true || view.exporting === true || view.tailing === true
      const versionAtStart = view.versionIndex <= 0
      const versionAtEnd = view.versionIndex >= view.versionCount - 1
      // Jump-to-end is a bar plus one chevron, the media-player spelling of
      // "skip"; it keeps all four arrows the same 16px medium glyph, so the
      // doubles no longer look smaller than the steps.
      const jumpGlyph = (side) => h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
      }, [
        h('rect', {
          key: 'bar',
          x: side === 'left' ? 4.6 : 9.9,
          y: 3.6,
          width: 1.5,
          height: 8.8,
          rx: 0.75,
          fill: 'currentColor',
        }),
        h('path', {
          key: 'chevron',
          d: side === 'left'
            ? 'M11.4 4L8.10711 7.29289C7.71658 7.68342 7.71658 8.31658 8.10711 8.70711L11.4 12'
            : 'M4.7 12L7.99289 8.70711C8.38342 8.31658 8.38342 7.68342 7.99289 7.29289L4.7 4',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      ])
      const stepGlyph = (side) => h(
        side === 'left' ? primitives.IconChevronLeftOutlineMedium : primitives.IconChevronRightOutlineMedium,
        { size: 16 },
      )
      const versionButton = (glyph, label, op, boundary) => h(WithTip, { label },
        h('button', {
          type: 'button',
          className: 'btw-vbtn',
          'aria-label': label,
          'aria-disabled': boundary || versionBusy ? 'true' : undefined,
          onClick: () => {
            if (boundary || versionBusy) return
            void stepVersion(view.sessionId, op)
          },
          onKeyDown: (event) => {
            if (event.key === 'Home') {
              event.preventDefault()
              if (!versionAtStart && !versionBusy) void stepVersion(view.sessionId, 'first')
            } else if (event.key === 'End') {
              event.preventDefault()
              if (!versionAtEnd && !versionBusy) void stepVersion(view.sessionId, 'last')
            }
          },
        }, glyph))
      const versionLabel = modelLabel(view)
      const versionStrip = view.versionCount > 1 || versionLabel !== ''
        ? h('div', {
          className: 'btw-versions',
          role: view.versionCount > 1 ? 'group' : undefined,
          'aria-label': view.versionCount > 1 ? '答案版本' : undefined,
        },
          view.versionCount > 1
            ? h('div', { className: 'btw-vnav' },
              versionButton(jumpGlyph('left'), '最旧版（第 1 版）', 'first', versionAtStart),
              versionButton(stepGlyph('left'), '上一版（←）', 'prev', versionAtStart))
            : null,
          h('span', { className: 'btw-vrule', 'aria-hidden': 'true' }),
          h('div', { className: 'btw-vcenter' },
            h('span', {
              className: 'btw-vcount',
              title: `第 ${view.versionIndex + 1} 版，共 ${view.versionCount} 版`,
              'aria-live': view.versionCount > 1 ? 'polite' : undefined,
            }, h('b', null, String(view.versionIndex + 1)), ` / ${view.versionCount}`),
            versionLabel === ''
              ? null
              : h('span', { className: 'btw-vdot', 'aria-hidden': 'true' }, '·'),
            versionLabel === ''
              ? null
              : h('span', {
                className: 'btw-vmodel',
                title: view.provider === '' ? versionLabel : `${view.provider} / ${versionLabel}`,
              }, versionLabel)),
          h('span', { className: 'btw-vrule', 'aria-hidden': 'true' }),
          view.versionCount > 1
            ? h('div', { className: 'btw-vnav' },
              versionButton(stepGlyph('right'), '下一版（→）', 'next', versionAtEnd),
              versionButton(jumpGlyph('right'), '最新版（当前答案）', 'last', versionAtEnd))
            : null,
        )
        : null

      return h(React.Fragment, null,
        noticeNode,
        h('div', { className: 'btw-layer', ref: layerRef },
        h('div', { className: 'btw-stack' },
        h('div', {
          className: 'btw-card',
          role: 'dialog',
          tabIndex: -1,
          'aria-label': '随问',
          onClick: (event) => {
            event.stopPropagation()
            // Clicking the card hands it the keyboard, so [ ] work without
            // fighting the composer.
            if (typeof event.currentTarget?.focus === 'function') event.currentTarget.focus()
          },
        },
          h('div', { className: 'btw-head' },
            h('span', null, '随问 · 不进入对话'),
            h('span', { className: 'btw-spacer' }),
            // The answering model moved out of the header: it is per-answer
            // metadata and now sits in the version strip directly above the
            // answer, next to the version it belongs to. The gear is the only
            // right-edge control left, and it sets defaults for *future* asks.
            h(WithTip, {
              label: settings?.mode === 'model'
                ? `随问默认模型：${settings.provider} / ${settings.model}${settings.reasoningEffort === undefined ? '' : ` · ${settings.reasoningEffort}`}`
                : '随问默认模型：跟随会话',
            }, h('button', {
              ref: gearRef,
              type: 'button',
              className: settings?.mode === 'model' ? 'btw-gear btw-gear-set' : 'btw-gear',
              'aria-label': '随问默认模型',
              'aria-haspopup': 'menu',
              'aria-expanded': menuOpen,
              onClick: openMenu,
            }, h(primitives.IconSettingsOutlineRegular, { size: 16 }))),
          ),
          menu,
          typeof view.warning === 'string' && view.warning !== ''
            ? h('div', { className: 'btw-warning' }, view.warning)
            : null,
          // The matrix sits between the header and the question: it is a map of
          // the whole record file, so it belongs above the thing it points at.
          strip,
          // The question sits on the right, in the same surface the shell uses for the
          // user's own bubbles: it reads as "my words", and the answer below is the reply.
          view.question === ''
            ? null
            : h('div', { className: 'btw-question' }, h('span', { className: 'btw-bubble' }, view.question)),
          // What was attached, in the same column as the question: the answer may
          // refer to "那份日志", and after a refresh the chips are the only place
          // that sentence can be checked against.
          Array.isArray(view.attachments) && view.attachments.length > 0
            ? h('div', { className: 'btw-attachments' },
              view.attachments.map((item, position) => h('span', {
                key: `attachment-${position}`,
                className: item.kind === 'image' ? 'btw-chip btw-chip-image' : 'btw-chip',
                title: attachmentLabel(item),
              },
                h('span', { className: 'btw-chip-name' }, item.kind === 'image' ? `图片 ${item.name}` : `文件 ${item.name}`),
                item.bytes > 0
                  ? h('span', { className: 'btw-chip-meta' }, attachmentSize(item.bytes))
                  : null)))
            : null,
          // Between the question and the scrolling answer: the version strip is
          // the answer's byline and its transport, and it stays put while the
          // answer below scrolls.
          versionStrip,
          h('div', { className: 'btw-body', ref: bodyRef }, body),
          h('div', { className: 'btw-foot' },
            h('span', { className: 'btw-hint' }, '输入 /btw 你的问题 可再问一次'),
            h('span', { className: 'btw-spacer' }),
            h('span', { className: 'btw-actions' },
              // One retry key serves a clean answer and a failed one. It is
              // hidden while anything is streaming (the answer area is already
              // the model's), and the tooltip explains which state it will
              // overwrite and whether the attachments can be replayed.
              view.phase === 'done' || view.phase === 'error'
                ? h(WithTip, { label: retryTip(view) }, h('button', {
                  type: 'button',
                  disabled: view.retrying === true,
                  onClick: () => { void rerun(view.sessionId) },
                }, '重试'))
                : null,
              view.phase === 'error' && typeof view.errorCode === 'string' && view.errorCode.startsWith('MODEL_')
                ? h(WithTip, { label: '打开随问默认模型设置' },
                  h('button', { type: 'button', onClick: openMenu }, '设置'))
                : null,
              h(WithTip, { label: '复制这条随问的问题 + 回答原文到剪贴板' },
                h('button', {
                  type: 'button',
                  className: copyState === COPY_DONE
                    ? 'btw-copy btw-copy-ok'
                    : copyState === COPY_FAILED ? 'btw-copy btw-copy-failed' : 'btw-copy',
                  disabled: view.retrying === true || view.versionFailed === true,
                  onClick: copy,
                },
                  // Only the glyph once the copy has a result: the four buttons keep
                  // one width, so the state change moves no pixels.
                  copyState === COPY_IDLE
                    ? '复制'
                    : h('span', { className: 'btw-mark' }, copyState === COPY_DONE ? '✓' : '✕'),
                )),
              // One button, two gestures. A click writes the exchange to a
              // markdown file in the temp directory and attaches the same bytes
              // to the input; the draft text is left untouched, so nothing is
              // sent. A hold (500ms) or a Shift+click downloads the same
              // markdown instead — question, answer and the attachment
              // appendix — straight to the browser's download directory.
              h(WithTip, { label: '短按：把这条随问存成 markdown，并挂到输入框；长按 500ms 或 Shift+点击：下载 markdown 文件（含附件清单）' },
                h('button', {
                  type: 'button',
                  className: [
                    'btw-export',
                    holding ? 'btw-hold' : '',
                    exportState === COPY_FAILED
                      ? 'btw-export-failed'
                      : exportState === COPY_IDLE ? '' : 'btw-export-ok',
                  ].filter((name) => name !== '').join(' '),
                  disabled: view.exporting === true || view.retrying === true || view.versionFailed === true,
                  onPointerDown: beginHold,
                  onPointerMove: moveHold,
                  onPointerUp: releaseHold,
                  onPointerCancel: abortHold,
                  onLostPointerCapture: abortHold,
                  onPointerLeave: () => { if (holdOrigin.current !== null) endHold(true) },
                  onContextMenu: (event) => {
                    // Touch long-press opens the OS/browser menu around the
                    // same 500ms mark; keeping it off the button is what lets
                    // the hold finish as a download.
                    if (holdOrigin.current !== null || holdFired.current) event.preventDefault()
                  },
                  onClick: onExportClick,
                  onKeyDown: onExportKeyDown,
                },
                  exportState === COPY_IDLE
                    ? '附件'
                    : h('span', { className: 'btw-mark' },
                      exportState === DOWNLOADED ? '↓' : exportState === COPY_DONE ? '✓' : '✕'),
                )),
              // Turning the current record into a segment end is a write to the
              // record file; the same key takes it back, which is why it is a
              // toggle and not a pair of buttons. It stays visible while busy and
              // while disabled, so the row keeps one shape.
              h(WithTip, {
                label: view.tail
                  ? '这一条已标为段尾（新随问默认）：之后的提问不再带它及更早的随问；再点一次取消'
                  : '把这一条标为段尾：之后的提问不再带它及更早的随问',
              }, h('button', {
                type: 'button',
                className: view.tail ? 'btw-tail btw-tail-on' : 'btw-tail',
                disabled: view.tailing === true || view.strip.length === 0 || view.retrying === true,
                'aria-pressed': view.tail ? 'true' : 'false',
                onClick: () => {
                  const current = view.strip[view.strip.length - 1 - view.index]
                  if (current === undefined) return
                  void toggleTail(view.sessionId, current.id, !view.tail)
                },
              }, '段尾')),
              // The only close affordance: the header used to repeat "Esc 关闭",
              // so the same action was written twice and the header's right edge
              // held three things. The keyboard hint lives on the button now.
              h(WithTip, { label: '关闭卡片；对话不受影响（Esc）' },
                h('button', {
                  type: 'button',
                  'aria-label': '关闭（Esc）',
                  onClick: closeCard,
                }, '关闭 Esc')),
            ),
            // Screen readers do not announce a label swap on an unfocused button;
            // this hidden status region is what makes the result audible, and it is
            // now the only place the outcome is spelled out.
            h('span', { className: 'btw-sr', role: 'status', 'aria-live': 'polite' },
              copyState === COPY_DONE ? '复制成功' : copyState === COPY_FAILED ? '复制失败'
                : exportState === DOWNLOADED && downloadName !== '' ? `已下载 ${downloadName}` : ''),
          ),
        ),
        // Action failures live outside the card: the answer area is the model's
        // words, and a failure of the 附件/段尾 buttons is not one of them. It
        // stays until dismissed — a message that fades is a message that can be
        // missed — and only the newest one is kept.
        view.actionError === null || view.actionError === undefined
          ? null
          : h('div', { className: 'btw-err', role: 'alert' },
            h('span', { className: 'btw-err-title' }, view.actionError.title),
            h('span', { className: 'btw-err-body' }, view.actionError.detail),
            h(WithTip, { label: '关闭这条提示' },
              h('button', {
                type: 'button',
                className: 'btw-err-close',
                'aria-label': '关闭这条提示',
                onClick: () => publishCard(view.sessionId, { actionError: null }),
              }, '✕')),
          ),
        ),
        // The selection pill floats over everything (the answer body clips its
        // own content), so it is a sibling of the stack, not a child of the
        // card. It starts hidden and the layout effect above places it after
        // measuring the real glyph width.
        follow === null
          ? null
          : h(WithTip, { label: '把选中的文字带进输入框继续问（不发送，关闭卡片）' },
            h('button', {
              ref: followRef,
              type: 'button',
              className: 'btw-follow',
              'aria-label': '追问：把选中的文字带进输入框继续问',
              style: { left: 0, top: 0, visibility: 'hidden' },
              onPointerDown: (event) => {
                // Keep the selection and the click: mousedown would collapse
                // the range and could unmount the button before `onClick`.
                event.preventDefault()
                event.stopPropagation()
              },
              onClick: onFollow,
            }, '追问')),
        ),
      )
    }

    /**
     * Render markdown through the platform renderer, with a plain fallback.
     *
     * The exported `MarkdownText` is a `React.memo(...)` result, so it is an
     * object, not a function: testing `typeof Renderer !== 'function'` sent every
     * answer down the plain-text branch and left the markdown markers on screen.
     * Test for absence instead.
     * @param props - text and streaming flag.
     * @returns the rendered element.
     */
    function Markdown(props) {
      const Renderer = primitives?.MarkdownText
      if (Renderer === null || Renderer === undefined) {
        return h('div', { className: 'btw-answer' }, props.text,
          props.streaming === true ? h('span', { className: 'btw-caret' }) : null)
      }
      return h('div', { className: 'btw-md' },
        h(Renderer, { text: props.text, streaming: props.streaming === true, labels: MARKDOWN_LABELS }))
    }

    /**
     * Whether the card currently shows one specific exchange.
     *
     * A retry keeps streaming while the reader is free to walk the matrix, so
     * every publish is gated on this: an answer must not be painted into a
     * different exchange's slot just because it finished arriving.
     * @param sessionId - addressed session.
     * @param exchange - the exchange the request is writing into.
     * @returns true when the card is showing that exchange.
     */
    const isShown = (sessionId, exchange) => {
      const card = cardOf(sessionId)
      if (!card.open) return false
      const state = stateOf(sessionId)
      return state.items[state.items.length - 1 - currentIndexOf(sessionId)] === exchange
    }

    /**
     * Regenerate the answer of the exchange currently on screen, in place.
     *
     * This is the one retry path: a success and a failure both send the same
     * question to the same record, and the host overwrites `a` only when the
     * new answer is clean. The old answer lives in the record's `attempts`; the
     * card clears its slot while the new answer streams, and puts the old answer
     * back if the request fails, so a failed retry never leaves the reader
     * looking at half a sentence. A record that never reached the file (a
     * pre-stream refusal) has nothing to replace and falls back to an ordinary
     * ask, which is the only truthful action left.
     * @param sessionId - addressed session.
     */
    const rerun = async (sessionId) => {
      const state = await ensureLoaded(sessionId)
      const exchange = state.items[state.items.length - 1 - currentIndexOf(sessionId)]
      if (exchange === undefined || exchange.question === '' || exchange.retrying === true) return
      if (typeof exchange.id !== 'string' || exchange.id === '') {
        await ask(sessionId, exchange.question)
        return
      }

      stopActive(sessionId, 'superseded')
      const before = {
        answer: exchange.answer,
        error: exchange.error,
        provider: exchange.provider,
        model: exchange.model,
        effort: exchange.effort,
        warning: exchange.warning,
        errorCode: exchange.errorCode,
        versionIndex: exchange.versionIndex,
      }
      const restore = () => {
        exchange.answer = before.answer
        exchange.error = before.error
        exchange.provider = before.provider
        exchange.model = before.model
        exchange.effort = before.effort
        exchange.warning = before.warning
        exchange.errorCode = before.errorCode
        exchange.versionIndex = before.versionIndex
        exchange.retrying = false
        exchange.live = false
      }
      const publishCurrent = () => {
        if (isShown(sessionId, exchange)) {
          publishCard(sessionId, { ...viewOf(sessionId, currentIndexOf(sessionId)) })
        }
      }

      // A retry always acts on the record's current answer, never on the old
      // version being read. Jump the view there before the slot is cleared, so
      // the stream is not painted under an old version's label; on failure the
      // restore above brings the reader back to the version they were reading.
      exchange.versionIndex = undefined
      exchange.answer = ''
      exchange.error = ''
      exchange.retrying = true
      exchange.live = true
      publishCurrent()

      const controller = new AbortController()
      activeBySession.set(sessionId, { controller, exchange })
      try {
        const response = await fetch(new URL(ASK_ROUTE, document.baseURI).href, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json; charset=utf-8', accept: 'text/event-stream' },
          // The host rebuilds the attachments from the record, so a retry never
          // re-uploads bytes: the request carries the question and the record id.
          body: JSON.stringify({ sessionId, question: exchange.question, retryOf: exchange.id }),
          signal: controller.signal,
        })
        if (!response.ok || response.body === null) throw await readErrorBody(response)

        await pump(response.body, (frame) => {
          if (frame.type === 'model') {
            exchange.model = typeof frame.model === 'string' ? frame.model : exchange.model
            exchange.provider = typeof frame.provider === 'string' ? frame.provider : exchange.provider
            exchange.effort = typeof frame.effort === 'string' ? frame.effort : exchange.effort
            if (typeof frame.warning === 'string') exchange.warning = frame.warning
            if (isShown(sessionId, exchange)) {
              publishCard(sessionId, {
                model: exchange.model,
                provider: exchange.provider,
                effort: exchange.effort,
                warning: exchange.warning,
              })
            }
          } else if (frame.type === 'delta') {
            exchange.answer += frame.text
            if (isShown(sessionId, exchange)) publishCard(sessionId, { answer: exchange.answer, phase: 'streaming' })
          } else if (frame.type === 'error') {
            throw new Error(frame.message)
          } else if (frame.type === 'done' && frame.reason?.kind === 'error') {
            const detail = frame.reason?.failure?.message
            throw new Error(typeof detail === 'string' && detail !== '' ? detail : '随问失败，请重试')
          }
        })

        exchange.retrying = false
        exchange.live = false
        exchange.attemptCount = Math.min(RETRY_ATTEMPTS_LIMIT,
          (Number.isInteger(exchange.attemptCount) ? exchange.attemptCount : 0) + 1)
        // The current answer just became one of the old versions: the count
        // from `attemptCount` is right, the cached list is one short. Drop it
        // and let the prefetch effect re-read the file.
        exchange.attemptsLoaded = false
        publishCurrent()
      } catch (error) {
        restore()
        publishCurrent()
        // A superseded/reset request is not a failure the reader asked about:
        // the old answer is back and no panel is warranted. A real failure says
        // why, under the card, where the 附件/段尾 failures already live.
        if (!controller.signal.aborted) {
          publishCard(sessionId, { actionError: { title: '重试失败', detail: messageOf(error) } })
        }
      } finally {
        if (activeBySession.get(sessionId)?.controller === controller) activeBySession.delete(sessionId)
        // The host rewrites the record before it closes the stream, so re-reading
        // here takes the answer, model and attempt count from the file. When the
        // host skipped the write (failure/abort), the file wins and the old
        // answer comes back even if this page painted a partial one. The id keeps
        // the match on this exchange when the reader walked to another record.
        void adoptWritten(sessionId, exchange.id)
      }
    }

    /* ------------------------------------------------------------------ */
    /* Plugin                                                             */
    /* ------------------------------------------------------------------ */

    return {
      inject: ['slots', 'inputTriggers', 'sessions', 'conversation'],
      /**
       * Install the overlay card and the `/btw` trigger source.
       * @param ctx - browser plugin context.
       */
      apply(ctx) {
        pluginCtx = ctx
        // Visibility follows the host's main-session binding and central-panel
        // selection. Both are read optionally: a host without them keeps the
        // legacy global card behavior.
        ctx.effect(() => {
          recomputeVisibility(ctx)
          const listen = (source) => {
            if (typeof source?.subscribe !== 'function') return () => {}
            try {
              const dispose = source.subscribe(() => recomputeVisibility(ctx))
              return typeof dispose === 'function' ? dispose : () => {}
            } catch {
              return () => {}
            }
          }
          const stopUi = listen(serviceOf(ctx, 'uiSession')?.adapter?.current)
          const stopPanel = listen(serviceOf(ctx, 'layout')?.panelInfo)
          return () => {
            stopUi()
            stopPanel()
          }
        }, 'btw: session visibility')

        // Forget cards of archived or deleted sessions. The list may start
        // empty/climbing on reconnect, so only sessions that were once live
        // (or are explicitly archived) are dropped.
        ctx.effect(() => {
          const list = serviceOf(ctx, 'sessions')?.list
          const workspacesList = serviceOf(ctx, 'workspaces')?.list
          const everListed = new Set()
          let disposed = false
          const sync = () => {
            if (disposed) return
            let listState
            try {
              listState = list?.getSnapshot?.()
            } catch {
              return
            }
            const ids = listState?.ids
            if (!Array.isArray(ids)) return
            // `pending` is the pre-baseline / reconnect state and may carry an
            // empty or partial id set. Only a settled list proves absence.
            const settled = listState?.phase !== 'pending'
            let archived = []
            try {
              const workspaces = workspacesList?.getSnapshot?.()
              if (Array.isArray(workspaces?.archivedSessionIds)) archived = workspaces.archivedSessionIds
            } catch {
              // No workspace controller: removal from the session list still counts.
            }
            const archivedSet = new Set(archived)
            const live = new Set(ids.filter((id) => typeof id === 'string' && !archivedSet.has(id)))
            if (settled) for (const id of live) everListed.add(id)
            const tracked = new Set([...cards.keys(), ...states.keys()])
            for (const id of tracked) {
              if (typeof id !== 'string' || id === '') continue
              // Archive is explicit evidence; deletion needs a settled list
              // and an id that was actually listed before it disappeared.
              if (archivedSet.has(id) || (settled && !live.has(id) && everListed.has(id))) dropSession(id)
            }
          }
          const listen = (source) => {
            if (typeof source?.subscribe !== 'function') return () => {}
            try {
              const dispose = source.subscribe(sync)
              return typeof dispose === 'function' ? dispose : () => {}
            } catch {
              return () => {}
            }
          }
          const stopSessions = listen(list)
          const stopWorkspaces = listen(workspacesList)
          sync()
          return () => {
            disposed = true
            stopSessions()
            stopWorkspaces()
          }
        }, 'btw: session card cleanup')

        // A plugin update replaces this module but not the page: the old
        // <style> tag is still in <head>. Reuse it and overwrite its text every
        // time, otherwise new rules never reach a page that was opened before
        // the update (0.10.0's version strip rendered vertical until a hard
        // refresh for exactly this reason).
        let style = document.head.querySelector(`style[data-plugin-css="${STYLE_TAG}"]`)
        if (style === null) {
          style = document.createElement('style')
          style.dataset.pluginCss = STYLE_TAG
          document.head.appendChild(style)
        }
        style.textContent = CSS

        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: OVERLAY_ID,
          order: 40,
          label: () => '随问',
        }, BtwCard)), 'btw: overlay card')

        // The main conversation's selection pill already ships with the host
        // (`引用文本`). Append this plugin's secondary action inside it via the
        // host's public child slot; a host that never declares the slot (older
        // DSH, or the quote plugin disabled) never runs this callback, so the
        // entry simply stays absent without affecting anything else.
        ctx.effect(() => ctx.slots.inject('conversation.chat.selection-actions', () =>
          ctx.slots.register({
            name: 'conversation.chat.selection-actions',
            id: SELECTION_ACTION_ID,
            order: 100,
            label: '随问',
          }, SelectionAskAction)), 'btw: conversation selection action')

        // The row the `/` menu shows for us lives on this source rather than on a
        // client command *contribution*. A contribution's `ui.run` is the menu's
        // execute hook, so accepting a partial `/bt` with Tab there would run the
        // command. A pick here instead returns `{ claim }`, which the host applies
        // through `slash/input-begin-command`: the typed `/bt` becomes the shell's
        // command chip `/随问`, and nothing runs until `Enter` reaches
        // `claim.submit`. One rule, no exceptions: picking fills the chip in,
        // submitting the line behind it executes.
        // `icon` has to be a **component**, not the sprite id: the menu slot passes a
        // string to `ReferenceIconRegular`, which only knows `session`/`file`/`folder`
        // and renders nothing for anything else (that is how 0.4.15 shipped an empty
        // 14px box). Passing the primitives component instead lands in the slot's
        // `h(item.icon, { size: 14 })` branch, so the sprite `<use>` still comes from
        // the shell — same 14px box, same `--dsw-alias-menu-icon` colour, same 6px gap
        // as the other rows, in both themes. A branch is the closest shape to what
        // this command is: a line that splits off the main conversation and never
        // joins it.
        const MENU_ICON = primitives?.IconBranchOutlineRegular
        const MENU_ROW = {
          name: 'btw',
          label: '随问',
          description: '就当前对话问一句，答案不进入对话',
          // Same trap as `MarkdownText`: an icon may be `React.memo(...)`, so guarding
          // on `typeof === 'function'` would silently drop it. Only null/undefined means
          // "this build has no such export".
          ...(MENU_ICON === null || MENU_ICON === undefined ? {} : { icon: MENU_ICON }),
        }

        const source = {
          trigger: '/',
          name: 'btw',
          order: -20,
          showGroupTitle: false,
          candidates: (session, req) => {
            const query = typeof req?.query === 'string' ? req.query.trim().toLowerCase() : ''
            return Promise.resolve(MENU_ROW.name.startsWith(query) ? [{ ...MENU_ROW }] : [])
          },
          onPick: (pick) => {
            // A fresh menu pick replaces whatever draft was there: even if the
            // same Session just held a `追问` seed, this chip is an ordinary ask.
            forgetFollowUp(pick?.session?.sessionId)
            return { claim: claimFor(pick?.session) }
          },
          matchEnter: (session, line, signal, envelope) => {
            const parsed = parseLine(line)
            if (parsed === undefined) return Promise.resolve(undefined)
            // This path cannot carry the composer's attachments: it consumes the
            // line inside the submission transaction and has no way to consume the
            // envelope with it. Throwing is the contract's own refusal — the host
            // turns it into a notice and keeps both the draft and the attachments —
            // so the user is sent to the composer chip instead of losing files
            // silently.
            if (Number(envelope?.attachments ?? 0) > 0) {
              return Promise.reject(new Error(
                '随问：带附件的提问请从 / 菜单选择「随问」，把附件挂到胶囊上再回车',
              ))
            }
            clearDraft(ctx, session.sessionId, line)
            if (parsed.question === '') {
              void finishBareBtw(ctx, session)
            } else {
              void ask(session.sessionId, parsed.question)
            }
            return Promise.resolve('handled')
          },
          // A persisted draft that begins with a claimed `/随问` chip carries
          // only the token, not the claim closure. Rebuilding it here is what
          // keeps the selected passage a side question after a reload instead
          // of degrading to literal text that Enter would post as a message.
          // Restore never acts: a token that is not ours answers undefined.
          matchClaim: (session, token) => Promise.resolve(
            token === CLAIM_TOKEN.trimEnd()
              ? claimFor(session, pendingFollowUp(session?.sessionId))
              : undefined,
          ),
        }

        ctx.effect(() => ctx.inputTriggers.registerSource(source), 'btw: slash source')

        // A reset connection or an unloaded plugin drops every live request.
        ctx.on('connection/reset', () => {
          stopAllActive('connection reset')
          for (const sessionId of [...cards.keys()]) publishCard(sessionId, { open: false })
        })
        ctx.effect(() => () => stopAllActive('plugin disposed'), 'btw: live request')
      },
    }
  },
})
})()
