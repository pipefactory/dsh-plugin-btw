/**
 * dsh-plugin-btw — host half.
 *
 * One HTTP route, `POST /api/btw.ask`, answers a side question ("by the way")
 * from the finished turns of one Session, streamed back as Server-Sent Events.
 *
 * Design contract (agreed with the owner in the grilling transcript):
 *  - The side question and its answer never enter the conversation: this route
 *    never appends a Session event, never opens a turn, never touches the log.
 *  - It is answered from `session.deriveMessages()` — the same projection the
 *    agent loop hands the model. Because that projection only carries completed
 *    turns, the reply the main agent is still writing is naturally invisible.
 *  - It runs independently of the agent loop, so it stays usable while the main
 *    agent is busy, and it never interrupts or queues behind it.
 *  - No tools: the request carries no tool schemas, so the model cannot act.
 *  - Side-question persona: the request replaces the agent system prompt with
 *    SIDE_SYSTEM. Keeping the agent prompt makes this model answer a side
 *    question with fabricated tool-call markup instead of prose (measured: it
 *    emits `<|...| calls>` blocks and no text at all), so the persona swap is
 *    what makes the feature usable. It costs one cold prompt-cache prefix per
 *    transcript shape; repeat questions against the same transcript still hit.
 *  - Single response, no follow-up turn. Previous /btw exchanges are replayed as
 *    context inside the question message so follow-up questions work.
 *  - Whole context preferred; only over the window budget are the OLDEST
 *    messages dropped (never the newest, never the question).
 *  - Model selection: the Session's own provider/model/reasoning effort, so the
 *    answer uses the model the conversation already runs on. `provider` /
 *    `model` / `maxTokens` / `contextWindow` overrides are accepted per request.
 *  - Records persist: every exchange, answered or failed, is appended to
 *    `<DSH_HOME>/storages/btw/<sessionId>.jsonl` (see `store.js`). The file is
 *    the record of what was asked, so the card can be reopened after a refresh
 *    and walked all the way back, and the history replayed into a follow-up is
 *    read from it instead of from the page's memory. `POST /api/btw.history`
 *    serves pages of it. The conversation is still untouched — the store is the
 *    plugin's own file, not Session log.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appendRecord, findRecord, isStorable, openFollowUp, readPage, readRecords, replaceRecord, setTail, storeDir } from './store.js'
import {
  ATTACHMENT_LIMITS,
  classifyFile,
  decodeUtf8,
  formatAttachmentBundle,
  formatBytes,
  imageTokens,
  looksBinary,
  normalizeAttachmentSummary,
  replayRefOf,
} from './attachments.js'

/** Exact route path; the shared fetch handler only accepts `/api/` prefixes. */
const BTW_PATH = '/api/btw.ask'

/** Route serving pages of the persisted record file. */
const HISTORY_PATH = '/api/btw.history'

/**
 * Read-only route serving one record's superseded answers.
 *
 * Kept separate from the page routes on purpose: a page of records carries only
 * the count, and the old answer texts are pulled only for the one record the
 * reader is actually flipping through.
 */
const ATTEMPTS_PATH = '/api/btw.attempts'

/** Route that marks (or unmarks) one record as the end of its segment. */
const TAIL_PATH = '/api/btw.tail'

/**
 * Route that writes one exchange to a markdown file in the OS temp directory.
 *
 * The bytes the model reads are the attachment the browser uploads afterwards;
 * this file is the copy the reader can carry away with a file manager, which is
 * why it is a plain `.md` in the temp root and never cleaned up here.
 */
const EXPORT_PATH = '/api/btw.export'

/** Global defaults for the side-question model: `follow` or one pinned route. */
const SETTINGS_PATH = '/api/btw.settings'

/** Provider/model catalog the settings menu renders. */
const MODELS_PATH = '/api/btw.models'

/** Shape of `storages/btw/settings.json`; a new field needs a new version. */
const SETTINGS_VERSION = 1

/** Catalog calls are moderately expensive; one refresh per half minute. */
const MODELS_CACHE_MS = 30_000

/** Bumped whenever the prompt/contract changes, echoed in the `done` frame. */
const BTW_VERSION = '0.6.0'

/** How many previous exchanges the client may replay into the prompt. */
const MAX_HISTORY = 20

/** Upper bound on the replayed history payload, in characters. */
const MAX_HISTORY_CHARS = 24_000

/** Fraction of the context window this route is willing to fill. */
const WINDOW_FRACTION = 0.9

/** Fallback window when the Session reports none. */
const DEFAULT_CONTEXT_WINDOW = 512_000

/**
 * Hard cap on the side request, in tokens.
 *
 * A side request is answered outside the agent loop, so it bypasses the
 * compression pipeline that normally raises the usable window. The gateway
 * therefore enforces the model's BASE window on it and rejects the whole
 * payload with `CONTEXT_WINDOW_EXCEEDED` (`side_request_payload_too_large`)
 * once it is over — measured at 199999 tokens for this provider while the
 * Session still reported a 524288-token window. Clamp to that ceiling so an
 * over-long conversation is trimmed instead of failing outright.
 */
const MAX_CONTEXT_TOKENS = 190_000

/**
 * Safety factor for the token estimate below. Measured drift on a real
 * transcript: an estimate of 471859 tokens produced a 571331-token payload
 * (×1.21), so the estimate is deliberately pessimistic.
 */
const ESTIMATE_SAFETY = 1.3

/** Longest single text fragment kept verbatim; longer ones are truncated. */
const MAX_TEXT_CHARS = 16_000

/** Most attachments one side question carries, images and files together. */
const MAX_ATTACHMENT_ITEMS = 20

/** Most text files one side question carries. */
const MAX_ATTACHMENT_FILES = ATTACHMENT_LIMITS.maxFiles

/** Longest single file body inlined into the prompt, in characters. */
const MAX_ATTACHMENT_FILE_CHARS = 60_000

/** Longest combined inline material of one request, in characters. */
const MAX_ATTACHMENT_TEXT_CHARS = 200_000

/** Image formats the composers of this host can produce. */
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

export const name = 'btw'

export const inject = ['connection', 'sessions', 'llm']

export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: BTW_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleAsk(ctx, request),
  }), 'btw: side-question route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: HISTORY_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleHistory(request),
  }), 'btw: record pages')

  ctx.effect(() => ctx.connection.fetch.register({
    path: ATTEMPTS_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleAttempts(request),
  }), 'btw: superseded answers')

  ctx.effect(() => ctx.connection.fetch.register({
    path: TAIL_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleTail(request),
  }), 'btw: segment tail')

  ctx.effect(() => ctx.connection.fetch.register({
    path: EXPORT_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleExport(request),
  }), 'btw: markdown export')

  ctx.effect(() => ctx.connection.fetch.register({
    path: SETTINGS_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: (request) => handleSettings(ctx, request),
  }), 'btw: side-question model defaults')

  ctx.effect(() => ctx.connection.fetch.register({
    path: MODELS_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: (request) => handleModels(ctx, request),
  }), 'btw: model catalog')
}

/** Filenames this route has queued, so two clicks cannot interleave writes. */
const exportQueues = new Map()

/**
 * Write one exchange to a markdown file under the OS temp directory.
 *
 * The name is derived from the Session and the record's position in it, so
 * clicking the same exchange twice overwrites one file instead of littering the
 * temp root, and the reader can tell two files apart without opening them. A
 * non-current answer version adds `-v<k>` so flipping through versions does not
 * make them overwrite each other. The write is serialised per path and lands
 * through a `.tmp` + rename, so a click during a previous click can never leave
 * a half-written markdown behind.
 * @param request - buffered POST request whose JSON body is
 *   `{ sessionId, index, markdown, id?, version?, total? }`; `index` is 0-based,
 *   counting from the oldest record in the file; `version` is the 1-based
 *   answer version being exported and `total` the number of versions.
 * @returns JSON `{ ok, path, name, bytes }`, or a Chinese error.
 */
async function handleExport(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse(400, { error: 'btw: request body is not valid JSON' })
  }

  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
  const markdown = typeof payload?.markdown === 'string' ? payload.markdown : ''
  if (sessionId === '') return jsonResponse(400, { error: 'btw: sessionId is required' })
  if (!isStorable(sessionId)) return jsonResponse(400, { error: 'btw: sessionId is not a valid id' })
  if (markdown === '') return jsonResponse(400, { error: 'btw: markdown is empty' })

  const index = Number.isInteger(payload?.index) && payload.index >= 0 ? payload.index : 0
  const recordId = typeof payload?.id === 'string' ? payload.id : ''
  // The displayed version and the version count; a client that does not send
  // them keeps the old name. Only a non-current version gets the suffix, so the
  // newest answer keeps the exact path 0.9.0 wrote.
  const version = Number.isInteger(payload?.version) ? payload.version : 0
  const total = Number.isInteger(payload?.total) ? payload.total : 0

  // The markdown the client composed already holds the exchange; the attachments
  // are only a summary server-side, so the appendix is added here, where the
  // record can be found by id (an index alone is ambiguous once a page has been
  // paged in). A store failure must not block the export: the file still lands.
  let body = markdown
  try {
    const records = await readRecords(sessionId)
    const target = recordId !== ''
      ? records.find((record) => record.id === recordId)
      : records[records.length - 1 - index]
    const appendix = attachmentAppendix(target?.attachments)
    if (appendix !== '') body = `${markdown.trimEnd()}\n\n${appendix}\n`
  } catch {
    body = markdown
  }
  // Session ids all start with `session-`, so slicing the raw id would give every
  // file the same 8 characters; drop the prefix first so the name tells two
  // sessions apart.
  const shortId = sessionId.replace(/^session-/, '').slice(0, 8)
  const versionSuffix = version >= 1 && total >= 2 && version < total ? `-v${version}` : ''
  const name = `btw-${shortId}-${index + 1}${versionSuffix}.md`
  const path = join(tmpdir(), name)

  const previous = exportQueues.get(path) ?? Promise.resolve()
  const write = previous.then(async () => {
    await mkdir(tmpdir(), { recursive: true })
    const staging = `${path}.tmp`
    await writeFile(staging, body, 'utf8')
    await rename(staging, path)
  })
  exportQueues.set(path, write.then(() => undefined, () => undefined))

  try {
    await write
  } catch (error) {
    return jsonResponse(500, { error: `btw: 写不了临时文件：${messageOf(error)}` })
  }
  return jsonResponse(200, { ok: true, path, name, bytes: Buffer.byteLength(body, 'utf8') })
}

/**
 * Mark one record as the end of its segment, or unmark it.
 *
 * A tail is a property of a record, not a line between two records: the question
 * owns the boundary it ends. Unmarking is the same call with `tail: false`, so the
 * key that sets it can take it back without a second affordance. No live Session
 * is needed — segments are edited on records that already exist.
 * @param request - buffered POST request whose JSON body is
 *   `{ sessionId, id, tail }`.
 * @returns JSON `{ ok, page }` with the freshly read page, or an error.
 */
async function handleTail(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse(400, { error: 'btw: request body is not valid JSON' })
  }

  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
  const id = typeof payload?.id === 'string' ? payload.id : ''
  if (sessionId === '') return jsonResponse(400, { error: 'btw: sessionId is required' })
  if (id === '') return jsonResponse(400, { error: 'btw: id is required' })

  try {
    const written = await setTail(sessionId, id, payload?.tail === true)
    if (!written) return jsonResponse(404, { error: 'btw: no such record' })
    return jsonResponse(200, { ok: true, page: clientPage(await readPage(sessionId, {})) })
  } catch (error) {
    return jsonResponse(500, { error: `btw: cannot write the record file: ${messageOf(error)}` })
  }
}

/**
 * Shape one page for the browser.
 *
 * The card needs to know how many superseded answers a record holds (for the
 * retry tooltip), never their text: an on-demand route (`/api/btw.attempts`)
 * serves one record's old answers when the reader flips a version, so a page of
 * 200 records does not multiply its size by six.
 * @param page - a `readPage` result.
 * @returns the same page with `attempts` replaced by `attemptCount`.
 */
function clientPage(page) {
  return {
    ...page,
    records: Array.isArray(page?.records)
      ? page.records.map((record) => {
        // `tailDeclared` is internal to the store: the client only ever needs
        // the normalized `tail` boolean.
        const { attempts, tailDeclared: _tailDeclared, ...rest } = record ?? {}
        return { ...rest, attemptCount: Array.isArray(attempts) ? attempts.length : 0 }
      })
      : [],
  }
}

/**
 * Serve one page of a Session's record file.
 *
 * No live Session is required: the records outlive their Session on purpose (the
 * owner asked for them to be kept when a conversation is deleted), so reading
 * them back is a file operation, not a Session operation.
 * @param request - buffered POST request whose JSON body is
 *   `{ sessionId, before?, limit? }`.
 * @returns JSON `{ records, hasOlder, total }`.
 */
async function handleHistory(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse(400, { error: 'btw: request body is not valid JSON' })
  }

  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
  if (sessionId === '') return jsonResponse(400, { error: 'btw: sessionId is required' })

  const before = Number.isInteger(payload?.before) ? payload.before : 0
  const limit = Number.isInteger(payload?.limit) ? payload.limit : 0
  try {
    const page = await readPage(sessionId, { before, limit })
    return jsonResponse(200, clientPage(page))
  } catch (error) {
    return jsonResponse(500, { error: `btw: cannot read the record file: ${messageOf(error)}` })
  }
}

/**
 * Serve the superseded answers of one record, on demand.
 *
 * The history and tail pages deliberately carry only `attemptCount`: a page of
 * 200 records times six full answers would multiply every page read by several
 * times. The card asks for one record's old answers only when the reader flips
 * a version, so those bytes stay in the file until they are actually needed.
 * A record can outlive its Session, so no live Session is required — this is a
 * file operation, exactly like `btw.history`.
 * @param request - buffered POST request whose JSON body is `{ sessionId, id }`.
 * @returns JSON `{ ok, id, attempts, current }`, or an error.
 */
async function handleAttempts(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse(400, { error: 'btw: request body is not valid JSON' })
  }

  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
  const id = typeof payload?.id === 'string' ? payload.id : ''
  if (sessionId === '') return jsonResponse(400, { error: 'btw: sessionId is required' })
  if (!isStorable(sessionId)) return jsonResponse(400, { error: 'btw: sessionId is not a valid id' })
  if (id === '') return jsonResponse(400, { error: 'btw: id is required' })

  let record
  try {
    record = await findRecord(sessionId, id)
  } catch (error) {
    return jsonResponse(500, { error: `btw: cannot read the record file: ${messageOf(error)}` })
  }
  if (record === undefined) {
    return jsonResponse(404, { error: 'btw: no such record', code: 'ATTEMPTS_NOT_FOUND' })
  }

  // `current` rides along so the card can reconcile a record another tab
  // retried while this one was open; `a` and `attempts` then stay one truth.
  return jsonResponse(200, {
    ok: true,
    id: record.id,
    attempts: record.attempts,
    current: {
      answer: record.answer,
      error: record.error,
      provider: record.provider,
      model: record.model,
      effort: record.effort,
    },
  })
}

/** A route-level failure carrying the status and machine code the card reads. */
class BtwHttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'BtwHttpError'
    this.status = status
    this.code = code
    // Every refused attachment is reported, not just the first: one round trip
    // should tell the user everything that is wrong with what they attached.
    if (details !== undefined) this.details = details
  }
}

/** Turn a thrown route error into the JSON error shape both routes share. */
function errorResponse(error) {
  if (error instanceof BtwHttpError) {
    return jsonResponse(error.status, {
      error: error.message,
      code: error.code,
      ...error.details === undefined ? {} : { details: error.details },
    })
  }
  return jsonResponse(500, { error: `btw: ${messageOf(error)}`, code: 'INTERNAL' })
}

/** The one settings file; deliberately outside the jsonl record store. */
function settingsFile() {
  return join(storeDir(), 'settings.json')
}

/**
 * Read the global side-question defaults.
 *
 * Missing, unreadable or malformed files mean "follow the Session": a broken
 * preference must never take /btw down, and follow is the pre-0.5.0 behavior.
 * @returns `{ v, mode: 'follow' }` or `{ v, mode: 'model', provider, model, reasoningEffort? }`.
 */
async function readSettings() {
  try {
    const text = await readFile(settingsFile(), 'utf8')
    return normalizeSettings(JSON.parse(text.replace(/^\uFEFF/, '')))
  } catch {
    return { v: SETTINGS_VERSION, mode: 'follow' }
  }
}

/** Keep only the fields the current version understands. */
function normalizeSettings(raw) {
  if (raw?.mode !== 'model') return { v: SETTINGS_VERSION, mode: 'follow' }
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (provider === '' || model === '') return { v: SETTINGS_VERSION, mode: 'follow' }
  const reasoningEffort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim() !== ''
    ? raw.reasoningEffort
    : undefined
  return {
    v: SETTINGS_VERSION,
    mode: 'model',
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }
}

/** Write through a temp file + rename so a reader never sees half a setting. */
async function writeSettings(settings) {
  const dir = storeDir()
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `settings.${process.pid}.${Date.now()}.tmp`)
  await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  await rename(temp, settingsFile())
}

/**
 * Validate a settings write against the live catalog.
 *
 * A model that cannot be resolved is rejected here rather than stored and
 * discovered on the next question: the card can then keep its menu open and
 * show why the click did not take.
 */
async function validateSettings(ctx, payload) {
  if (payload?.mode === 'follow') return { v: SETTINGS_VERSION, mode: 'follow' }
  if (payload?.mode !== 'model') {
    throw new BtwHttpError(400, 'INVALID_SETTINGS', 'btw: mode 只能是 follow 或 model')
  }
  const provider = typeof payload.provider === 'string' ? payload.provider.trim() : ''
  const model = typeof payload.model === 'string' ? payload.model.trim() : ''
  if (provider === '' || model === '') {
    throw new BtwHttpError(400, 'MODEL_ROUTE_INCOMPLETE', 'btw: 选择模型时 provider 与 model 都不能为空')
  }

  let info
  try {
    info = await ctx.llm.resolveModelInfo(provider, model)
  } catch (error) {
    throw new BtwHttpError(400, 'MODEL_UNAVAILABLE', `btw: 模型 ${provider} / ${model} 不可用：${messageOf(error)}`)
  }

  const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
  let reasoningEffort
  if (payload.reasoningEffort !== undefined && payload.reasoningEffort !== null && payload.reasoningEffort !== '') {
    if (typeof payload.reasoningEffort !== 'string') {
      throw new BtwHttpError(400, 'INVALID_SETTINGS', 'btw: reasoningEffort 必须是字符串')
    }
    if (!efforts.some((effort) => effort?.id === payload.reasoningEffort)) {
      throw new BtwHttpError(400, 'EFFORT_UNAVAILABLE', `btw: 模型 ${provider} / ${model} 不支持思考强度 ${payload.reasoningEffort}`)
    }
    reasoningEffort = payload.reasoningEffort
  }

  return {
    v: SETTINGS_VERSION,
    mode: 'model',
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }
}

/** Cached catalog body; the Session-specific fields are added per request. */
let modelsCache

/** `GET /api/btw.settings` and `POST /api/btw.settings`. */
async function handleSettings(ctx, request) {
  if (request.method === 'GET') return jsonResponse(200, await readSettings())

  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse(400, { error: 'btw: 设置请求体不是合法 JSON', code: 'INVALID_SETTINGS' })
  }
  try {
    const settings = await validateSettings(ctx, payload)
    await writeSettings(settings)
    return jsonResponse(200, settings)
  } catch (error) {
    return errorResponse(error)
  }
}

/** `GET /api/btw.models?sessionId=...`. */
async function handleModels(ctx, request) {
  let sessionId = ''
  try {
    sessionId = new URL(request.url).searchParams.get('sessionId') ?? ''
  } catch {
    sessionId = ''
  }

  let session
  if (sessionId !== '') {
    session = ctx.sessions.get(sessionId)
    if (session === undefined || session === null) {
      return jsonResponse(404, { error: `btw: no live Session ${sessionId}`, code: 'SESSION_NOT_FOUND' })
    }
  }

  const now = Date.now()
  if (modelsCache === undefined || now - modelsCache.at > MODELS_CACHE_MS) {
    modelsCache = { at: now, value: await buildModelCatalog(ctx) }
  }

  return jsonResponse(200, {
    ...modelsCache.value,
    session: session === undefined ? null : readSelection(ctx, session) ?? null,
    fallback: readDefaultSelection(ctx) ?? null,
  })
}

/**
 * Enumerate providers/models and fold the reasoning metadata the menu needs.
 *
 * `listModels` does not carry a context window or effort levels, so each model
 * is resolved once; a model whose metadata cannot be resolved is reported in
 * `failures` instead of disappearing without explanation.
 */
async function buildModelCatalog(ctx) {
  const groups = []
  const failures = []
  const providers = ctx.llm.listProviders()

  for (const provider of providers) {
    let models
    try {
      models = await ctx.llm.listModels(provider.id)
    } catch (error) {
      failures.push({ id: provider.id, name: provider.name, message: messageOf(error) })
      continue
    }

    const rows = []
    for (const model of models) {
      let info
      try {
        info = await ctx.llm.resolveModelInfo(provider.id, model.id)
      } catch (error) {
        failures.push({
          id: `${provider.id}/${model.id}`,
          name: `${provider.name} · ${model.name}`,
          message: messageOf(error),
        })
        continue
      }
      const reasoning = info?.reasoning
      rows.push({
        id: model.id,
        name: model.name,
        ...typeof model.description === 'string' && model.description !== ''
          ? { description: model.description }
          : {},
        // The card can warn before sending, but the route still refuses on its
        // own: this flag is a hint for the UI, not the enforcement point.
        imageInput: Array.isArray(info?.inputModalities) && info.inputModalities.includes('image'),
        ...reasoning === undefined
          ? {}
          : {
              reasoning: {
                efforts: Array.isArray(reasoning.efforts)
                  ? reasoning.efforts.map((effort) => ({ id: effort.id, name: effort.name }))
                  : [],
                ...reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort },
              },
            },
      })
    }
    if (rows.length > 0) groups.push({ id: provider.id, name: provider.name, models: rows })
  }

  groups.sort((left, right) => providerRank(left.id) - providerRank(right.id)
    || left.id.localeCompare(right.id))
  return { groups, failures }
}

/** Account first, official second, the rest by id — the composer's order. */
function providerRank(id) {
  if (id === 'deepseek-account') return 0
  if (id === 'deepseek-official') return 1
  return 2
}

/** Read the Session's durable model selection (what `/model` just picked). */
function readSelection(ctx, session) {
  try {
    const projections = ctx.get('sessionProjections')
    if (projections === undefined || typeof projections.snapshot !== 'function') return undefined
    const snapshot = projections.snapshot(session, ['modelSelection'])
    const value = snapshot?.values?.modelSelection
    return selectionOf(value?.next ?? value?.lastUsed)
  } catch {
    return undefined
  }
}

/** The deployment's default route, shown by a blank Session's composer seat. */
function readDefaultSelection(ctx) {
  try {
    return selectionOf(ctx.get('agentDefaultModel')?.currentSelection?.())
  } catch {
    return undefined
  }
}

/** Narrow an arbitrary selection-shaped value to `{ provider, model, effort? }`. */
function selectionOf(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value.provider !== 'string' || typeof value.model !== 'string') return undefined
  const selection = { provider: value.provider, model: value.model }
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort !== '') {
    selection.reasoningEffort = value.reasoningEffort
  }
  return selection
}

/**
 * Read one file back through the attachment store, refusing anything over `max`.
 * @param stream - the async iterable returned by `readFileStream`.
 * @param maxBytes - hard byte ceiling.
 * @returns the whole body.
 */
async function collectStream(stream, maxBytes) {
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    total += bytes.byteLength
    if (total > maxBytes) {
      throw new BtwHttpError(400, 'ATTACHMENT_FILE_TOO_LARGE',
        `btw: 文件超过 ${formatBytes(maxBytes)}，没有发送。`, ['ATTACHMENT_FILE_TOO_LARGE'])
    }
    chunks.push(bytes)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

/** The code an attachment-store failure carries, or '' when it carries none. */
function attachmentErrorCode(store, error) {
  try {
    if (typeof store?.isAttachmentError === 'function' && store.isAttachmentError(error)) {
      return typeof error?.code === 'string' ? error.code : ''
    }
  } catch {
    // Fall through to the plain `code` read below.
  }
  return typeof error?.code === 'string' ? error.code : ''
}

/** Mounted image limits, falling back to the host's documented defaults. */
function imageLimitsOf(store) {
  const limits = store?.imageLimits
  const mediaTypes = Array.isArray(limits?.mediaTypes) && limits.mediaTypes.length > 0
    ? limits.mediaTypes.filter((type) => typeof type === 'string')
    : IMAGE_MEDIA_TYPES
  return {
    mediaTypes,
    maxImageBytes: positiveOr(limits?.maxImageBytes, ATTACHMENT_LIMITS.maxImageBytesFallback),
    maxImages: positiveOr(limits?.maxImagesPerMessage, ATTACHMENT_LIMITS.maxImagesFallback),
    maxMessageImageBytes: positiveOr(limits?.maxMessageImageBytes, ATTACHMENT_LIMITS.maxMessageImageBytesFallback),
  }
}

/** `value` when it is a positive finite number, `fallback` otherwise. */
function positiveOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/** Map an `AttachmentStore` image failure onto the route's own error code. */
function imageSaveError(store, error) {
  const code = attachmentErrorCode(store, error)
  const detail = messageOf(error)
  if (code === 'TOO_MANY_IMAGES') {
    return new BtwHttpError(400, 'ATTACHMENT_TOO_MANY', `btw: 一次随问的图片太多：${detail}`, ['ATTACHMENT_TOO_MANY'])
  }
  if (code === 'IMAGES_TOO_LARGE') {
    return new BtwHttpError(400, 'ATTACHMENT_IMAGES_TOO_LARGE', `btw: 图片合计太大：${detail}`, ['ATTACHMENT_IMAGES_TOO_LARGE'])
  }
  if (code === 'UNSUPPORTED_IMAGE_TYPE') {
    return new BtwHttpError(400, 'ATTACHMENT_IMAGE_TYPE', `btw: 图片格式不支持：${detail}`, ['ATTACHMENT_IMAGE_TYPE'])
  }
  return new BtwHttpError(400, 'ATTACHMENT_IMAGE_INVALID', `btw: 图片没能存进附件库：${detail}`, ['ATTACHMENT_IMAGE_INVALID'])
}

/**
 * Turn the request's attachment payload into prompt material.
 *
 * A side question has no tools, so nothing is handed to the provider as a file:
 * images become durable `ImageAttachmentRef` blocks, text files are read back
 * here and inlined as prose. Every refusal is collected and reported together —
 * a user who attached five things should learn everything wrong with them in one
 * round trip, not one message per attempt — and nothing is sent to the provider
 * when any of them fails.
 *
 * The work happens before the SSE stream opens on purpose: once the stream is
 * live the card is showing "answering", and a validation error that arrives as a
 * bodyless 400 after that is indistinguishable from the model failing.
 * @param ctx - host context; the attachment services are optional.
 * @param sessionId - Session the question belongs to (files are staged per Session).
 * @param reply - resolved model route, for its `inputModalities`.
 * @param requested - the request's `attachments` array, or the record's replayable
 *   summary entries for a retry (each carrying `attachmentId`).
 * @returns `{ text, images, summary, tokens, files, imagesCount, fileChars }`.
 */
async function prepareAttachments(ctx, sessionId, reply, requested) {
  const empty = { text: '', images: [], summary: [], tokens: 0, files: 0, imagesCount: 0, fileChars: [] }
  if (requested === undefined || requested === null) return empty
  if (!Array.isArray(requested)) {
    throw new BtwHttpError(400, 'ATTACHMENT_INVALID', 'btw: attachments 必须是数组', ['ATTACHMENT_INVALID'])
  }
  if (requested.length === 0) return empty
  if (requested.length > MAX_ATTACHMENT_ITEMS) {
    throw new BtwHttpError(400, 'ATTACHMENT_TOO_MANY',
      `btw: 一次随问最多带 ${MAX_ATTACHMENT_ITEMS} 个附件（图片和文件合计）。`,
      ['ATTACHMENT_TOO_MANY'])
  }

  const store = ctx.get('attachments')
  const uploads = ctx.get('fileUploads')
  const agents = ctx.get('agents')
  // A replay entry carries a durable `attachmentId`; it needs the attachment
  // store's reader but never a fresh upload receipt or a staged session.
  const wantsReceiptFiles = requested.some((item) => item?.kind === 'file'
    && typeof item?.attachmentId !== 'string' && typeof item?.receiptId === 'string')
  const canStore = store !== undefined && store !== null
    && typeof store.saveImages === 'function' && typeof store.readFileStream === 'function'
  const canResolveFiles = uploads !== undefined && uploads !== null && typeof uploads.resolve === 'function'
    && agents !== undefined && agents !== null && typeof agents.get === 'function'
  if (!canStore || (wantsReceiptFiles && !canResolveFiles)) {
    // The plugin is installed into deployments that may not mount the attachment
    // stack; that must not break plain text questions, so only the request that
    // actually carries attachments is refused.
    throw new BtwHttpError(400, 'ATTACHMENTS_UNSUPPORTED',
      'btw: 这个部署没有提供附件服务，随问收不了附件；去掉附件后可以照常提问。',
      ['ATTACHMENTS_UNSUPPORTED'])
  }

  const limits = imageLimitsOf(store)
  const reasons = []
  const refuse = (code, message) => reasons.push({ code, message })
  const slots = new Array(requested.length).fill(undefined)
  const pendingImages = []
  const fileEntries = []
  const fileChars = []
  let imageBytes = 0
  let imageCount = 0
  let fileCount = 0

  for (let index = 0; index < requested.length; index += 1) {
    const item = requested[index]
    if (item === null || typeof item !== 'object') {
      refuse('ATTACHMENT_INVALID', `- 第 ${index + 1} 个附件不是有效对象。`)
      continue
    }

    if (item.kind === 'image') {
      const mediaType = typeof item.mediaType === 'string' ? item.mediaType : ''
      const name = typeof item.name === 'string' && item.name !== '' ? item.name : `图片 ${index + 1}`
      // A retry replays the record's durable reference: the bytes are already in
      // the attachment store, so there is nothing to admit or save again.
      if (typeof item.attachmentId === 'string' && item.attachmentId !== '') {
        const replay = replayRefOf(item)
        if (replay === undefined || replay.kind !== 'image') {
          refuse('ATTACHMENT_INVALID', `- ${name}：旧记录里的图片引用不完整，没法重放。`)
          continue
        }
        const ref = replay.ref
        if (!limits.mediaTypes.includes(ref.mediaType)) {
          refuse('ATTACHMENT_IMAGE_TYPE',
            `- ${name}：${ref.mediaType} 不在支持范围（只支持 png / jpeg / webp / gif）。`)
          continue
        }
        if (imageCount + 1 > limits.maxImages) {
          refuse('ATTACHMENT_TOO_MANY', `- ${name}：一次随问最多 ${limits.maxImages} 张图片。`)
          continue
        }
        if (ref.bytes > limits.maxImageBytes) {
          refuse('ATTACHMENT_IMAGE_TOO_LARGE',
            `- ${name}：${formatBytes(ref.bytes)}，超过单张上限 ${formatBytes(limits.maxImageBytes)}。`)
          continue
        }
        if (imageBytes + ref.bytes > limits.maxMessageImageBytes) {
          refuse('ATTACHMENT_IMAGES_TOO_LARGE',
            `- ${name}：图片合计超过 ${formatBytes(limits.maxMessageImageBytes)}。`)
          continue
        }
        imageBytes += ref.bytes
        imageCount += 1
        slots[index] = {
          kind: 'image',
          name: ref.name ?? name,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          attachmentId: ref.attachmentId,
        }
        pendingImages.push({ index, ref })
        continue
      }
      const data = typeof item.data === 'string' ? item.data : ''
      if (data === '') {
        refuse('ATTACHMENT_INVALID', `- ${name}：图片数据是空的。`)
        continue
      }
      if (!limits.mediaTypes.includes(mediaType)) {
        refuse('ATTACHMENT_IMAGE_TYPE',
          `- ${name}：${mediaType === '' ? '未知格式' : mediaType} 不在支持范围（只支持 png / jpeg / webp / gif）。`)
        continue
      }
      const bytes = Math.floor((data.length * 3) / 4)
      if (bytes > limits.maxImageBytes) {
        refuse('ATTACHMENT_IMAGE_TOO_LARGE',
          `- ${name}：约 ${formatBytes(bytes)}，超过单张上限 ${formatBytes(limits.maxImageBytes)}。`)
        continue
      }
      if (imageCount + 1 > limits.maxImages) {
        refuse('ATTACHMENT_TOO_MANY', `- ${name}：一次随问最多 ${limits.maxImages} 张图片。`)
        continue
      }
      if (imageBytes + bytes > limits.maxMessageImageBytes) {
        refuse('ATTACHMENT_IMAGES_TOO_LARGE',
          `- ${name}：图片合计超过 ${formatBytes(limits.maxMessageImageBytes)}。`)
        continue
      }
      imageBytes += bytes
      imageCount += 1
      pendingImages.push({ index, data, mediaType, name })
      continue
    }

    if (item.kind !== 'file') {
      refuse('ATTACHMENT_INVALID', `- 第 ${index + 1} 个附件的 kind 无法识别。`)
      continue
    }

    const name = typeof item.name === 'string' && item.name !== '' ? item.name : `文件 ${index + 1}`
    let fileRef
    if (typeof item.attachmentId === 'string' && item.attachmentId !== '') {
      // A retry replays the record's durable file reference; the bytes are read
      // back from the attachment store below, never re-uploaded by the browser.
      const replay = replayRefOf(item)
      if (replay === undefined || replay.kind !== 'file') {
        refuse('ATTACHMENT_INVALID', `- ${name}：旧记录里的文件引用不完整，没法重放。`)
        continue
      }
      fileRef = replay.ref
    } else {
      const receiptId = typeof item.receiptId === 'string' ? item.receiptId : ''
      if (receiptId === '') {
        refuse('ATTACHMENT_INVALID', `- ${name}：缺少上传回执。`)
        continue
      }

      const agent = agents.get(sessionId)
      if (agent === undefined || agent === null) {
        refuse('ATTACHMENT_NOT_STAGED', `- ${name}：这个会话的上传上下文已经不在了，请重新挂一次。`)
        continue
      }
      let staged
      try {
        staged = uploads.resolve(agent, receiptId)
      } catch {
        staged = undefined
      }
      if (staged === undefined || staged === null) {
        refuse('ATTACHMENT_NOT_STAGED', `- ${name}：宿主里找不到这个附件的上传回执（可能已被清理），请重新挂一次。`)
        continue
      }

      // A composer uploads an image as a file too; when the receipt points at an
      // image the store already has a durable ref, so take that instead of asking
      // the browser for a second base64 copy of the same bytes.
      if (staged.type === 'image') {
        const ref = staged.attachment
        if (ref === undefined || ref === null) {
          refuse('ATTACHMENT_INVALID', `- ${name}：这个图片附件没有可用的引用。`)
          continue
        }
        if (!limits.mediaTypes.includes(ref.mediaType)) {
          refuse('ATTACHMENT_IMAGE_TYPE', `- ${name}：${ref.mediaType ?? '未知格式'} 不在支持范围。`)
          continue
        }
        if (imageCount + 1 > limits.maxImages) {
          refuse('ATTACHMENT_TOO_MANY', `- ${name}：一次随问最多 ${limits.maxImages} 张图片。`)
          continue
        }
        const bytes = typeof ref.bytes === 'number' ? ref.bytes : 0
        if (bytes > limits.maxImageBytes) {
          refuse('ATTACHMENT_IMAGE_TOO_LARGE', `- ${name}：${formatBytes(bytes)}，超过单张上限 ${formatBytes(limits.maxImageBytes)}。`)
          continue
        }
        if (imageBytes + bytes > limits.maxMessageImageBytes) {
          refuse('ATTACHMENT_IMAGES_TOO_LARGE', `- ${name}：图片合计超过 ${formatBytes(limits.maxMessageImageBytes)}。`)
          continue
        }
        imageBytes += bytes
        imageCount += 1
        slots[index] = {
          kind: 'image',
          name: typeof ref.name === 'string' && ref.name !== '' ? ref.name : name,
          mediaType: ref.mediaType,
          bytes,
          width: ref.width,
          height: ref.height,
          attachmentId: ref.attachmentId,
        }
        pendingImages.push({ index, ref: ref })
        continue
      }

      if (staged.type !== 'file') {
        refuse('ATTACHMENT_INVALID', `- ${name}：这个附件的类型无法识别。`)
        continue
      }
      fileRef = staged.attachment
      if (fileRef === undefined || fileRef === null) {
        refuse('ATTACHMENT_INVALID', `- ${name}：这个文件附件没有可用的引用。`)
        continue
      }
    }
    if (fileCount + 1 > MAX_ATTACHMENT_FILES) {
      refuse('ATTACHMENT_TOO_MANY', `- ${name}：一次随问最多 ${MAX_ATTACHMENT_FILES} 个文本文件。`)
      continue
    }
    const fileName = typeof fileRef.name === 'string' && fileRef.name !== '' ? fileRef.name : name
    const declared = typeof fileRef.bytes === 'number' ? fileRef.bytes : 0
    if (declared > ATTACHMENT_LIMITS.maxFileBytes) {
      refuse('ATTACHMENT_FILE_TOO_LARGE',
        `- ${fileName}：${formatBytes(declared)}，超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)} 的文本文件上限。`)
      continue
    }
    if (classifyFile(fileName) === 'binary') {
      refuse('ATTACHMENT_UNSUPPORTED_FILE',
        `- ${fileName}：图片、PDF、Office、压缩包等二进制文件读不成文字；请先转成纯文本（.txt/.md/.csv…）再附上。`)
      continue
    }

    let body
    try {
      body = await collectStream(store.readFileStream(fileRef), ATTACHMENT_LIMITS.maxFileBytes)
    } catch (error) {
      const code = attachmentErrorCode(store, error)
      if (code === 'ATTACHMENT_FILES_UNSUPPORTED') {
        refuse('ATTACHMENTS_UNSUPPORTED', `- ${fileName}：这个部署的附件后端不支持把文件读回来。`)
        continue
      }
      if (error instanceof BtwHttpError) {
        refuse(error.code, `- ${fileName}：${error.message.replace(/^btw: /u, '')}`)
        continue
      }
      refuse('ATTACHMENT_READ_FAILED', `- ${fileName}：读不出来（${messageOf(error)}）。`)
      continue
    }
    if (looksBinary(body)) {
      refuse('ATTACHMENT_UNSUPPORTED_FILE', `- ${fileName}：内容含二进制字节，不是可直接阅读的文本。`)
      continue
    }
    const decoded = decodeUtf8(body)
    if (!decoded.ok) {
      refuse('ATTACHMENT_NOT_UTF8', `- ${fileName}：不是合法的 UTF-8 文本，没法安全地读成字符串。`)
      continue
    }
    const dropped = decoded.text.length - MAX_ATTACHMENT_FILE_CHARS
    const text = dropped > 0
      ? `${decoded.text.slice(0, MAX_ATTACHMENT_FILE_CHARS)}\n…（此处省略 ${dropped} 字符）`
      : decoded.text
    if (text.trim() === '') {
      refuse('ATTACHMENT_EMPTY', `- ${fileName}：内容是空的。`)
      continue
    }

    fileCount += 1
    fileChars.push({ name: fileName, chars: text.length })
    fileEntries.push({ index, name: fileName, bytes: body.byteLength, text })
    slots[index] = {
      kind: 'file',
      name: fileName,
      bytes: body.byteLength,
      ...typeof fileRef.attachmentId === 'string' && fileRef.attachmentId !== ''
        ? { attachmentId: fileRef.attachmentId }
        : {},
    }
  }

  const totalChars = fileChars.reduce((sum, item) => sum + item.chars, 0)
  if (totalChars > MAX_ATTACHMENT_TEXT_CHARS) {
    refuse('ATTACHMENT_TEXT_TOO_LARGE',
      `- 文本附件合计 ${totalChars} 字符，超过 ${MAX_ATTACHMENT_TEXT_CHARS} 字符的上限：\n${
        fileChars.map((item) => `  · ${item.name}（${item.chars} 字符）`).join('\n')}`)
  }

  if (reasons.length > 0) {
    throw new BtwHttpError(400, reasons[0].code,
      `btw: 附件没有随本次随问发送：\n${reasons.map((reason) => reason.message).join('\n')}`,
      reasons.map((reason) => reason.code))
  }

  // A text-only model does not fail on an image block: the request pipeline
  // replaces it with placeholder words (`projectImagesForTextModel`), so the card
  // would show a confident answer about a picture the model never saw. Refuse
  // before `saveImages`: the attachment store has no deletion/GC, so an image
  // that this request will never send must not be persisted.
  const modalities = Array.isArray(reply?.inputModalities) ? reply.inputModalities : []
  if (pendingImages.length > 0 && !modalities.includes('image')) {
    throw new BtwHttpError(400, 'MODEL_NO_IMAGE_INPUT',
      `btw: ${reply?.provider ?? '当前模型'} / ${reply?.model ?? ''} 不支持图片输入；请换一个能读图的模型，或只发文本附件。`,
      ['MODEL_NO_IMAGE_INPUT'])
  }

  const imageRefs = new Array(requested.length).fill(undefined)
  if (pendingImages.length > 0) {
    const refs = new Map()
    const toSave = []
    for (const pending of pendingImages) {
      if (pending.ref !== undefined) refs.set(pending, pending.ref)
      else toSave.push(pending)
    }
    if (toSave.length > 0) {
      let saved
      try {
        saved = await store.saveImages(toSave.map((pending) => ({
          data: Buffer.from(pending.data, 'base64'),
          mediaType: pending.mediaType,
          ...pending.name === undefined ? {} : { name: pending.name },
        })))
      } catch (error) {
        throw imageSaveError(store, error)
      }
      if (!Array.isArray(saved) || saved.length !== toSave.length) {
        throw new BtwHttpError(400, 'ATTACHMENT_IMAGE_INVALID',
          'btw: 附件服务返回的图片数量不对，没有发送。', ['ATTACHMENT_IMAGE_INVALID'])
      }
      toSave.forEach((pending, position) => {
        const ref = saved[position]
        refs.set(pending, ref)
        slots[pending.index] = {
          kind: 'image',
          name: typeof ref?.name === 'string' && ref.name !== '' ? ref.name : pending.name,
          mediaType: ref?.mediaType ?? pending.mediaType,
          bytes: ref?.bytes,
          width: ref?.width,
          height: ref?.height,
          ...typeof ref?.attachmentId === 'string' && ref.attachmentId !== ''
            ? { attachmentId: ref.attachmentId }
            : {},
        }
      })
    }
    // Keep the prompt's image order identical to the composer's: the answer may
    // refer to "第一张图", and a Map's insertion order is not the user's order.
    for (const pending of pendingImages) {
      const ref = refs.get(pending)
      if (ref !== undefined) imageRefs[pending.index] = { type: 'image', attachment: ref }
    }
  }
  const images = imageRefs.filter((block) => block !== undefined)

  const text = formatAttachmentBundle(fileEntries)
  const textTokens = text === ''
    ? 0
    : Math.ceil(estimateTokens({ role: 'user', content: [{ type: 'text', text }] }) * ESTIMATE_SAFETY)
  const tokens = textTokens + images.reduce((sum, block) => sum + imageTokens(block.attachment), 0)

  return {
    text,
    images,
    summary: normalizeAttachmentSummary(slots.filter(Boolean)),
    tokens,
    files: fileCount,
    imagesCount: images.length,
    fileChars,
  }
}

/**
 * The refusal for "attachments plus history do not fit".
 * @param prepared - what was attached, for the per-file character list.
 * @param budget - the token ceiling this request has.
 * @returns the error to throw.
 */
function budgetError(prepared, budget) {
  const lines = prepared.fileChars.length === 0
    ? ['- 这次随问自己带的材料已经放不下；可以少挂几个附件。']
    : [
        '- 附件本身就是这些：',
        ...prepared.fileChars.map((item) => `  · ${item.name}（${item.chars} 字符）`),
        '- 请减少附件，或在更短的会话里提问（随问不走压缩，先用 /compact 也可）。',
      ]
  return new BtwHttpError(400, 'TEXT_BUDGET_EXCEEDED',
    `btw: 附件加上重放的历史超过这次能携带的上限（约 ${budget} tokens），没有发送。\n${lines.join('\n')}`,
    ['TEXT_BUDGET_EXCEEDED'])
}

/**
 * The `## 附件` section appended to an exported markdown file.
 * @param raw - a record's `attachments` field, of unknown shape.
 * @returns the section, or '' when the record carries no attachments.
 */
function attachmentAppendix(raw) {
  const summary = normalizeAttachmentSummary(raw)
  if (summary.length === 0) return ''
  const lines = summary.map((item) => {
    if (item.kind === 'image') {
      const dimensions = item.width === undefined ? '' : `${item.width} × ${item.height}，`
      return `- 图片 ${item.name}（${dimensions}${item.mediaType ?? 'image'}，${formatBytes(item.bytes)}）`
    }
    return `- 文件 ${item.name}（${formatBytes(item.bytes)}）`
  })
  return ['## 附件', '', ...lines].join('\n')
}

/**
 * Handle one side-question request.
 * @param ctx - host context carrying the connection, session and llm services.
 * @param request - buffered POST request whose JSON body is `BtwAskRequest`.
 * @returns an SSE response streaming text deltas, or a JSON error response.
 */
async function handleAsk(ctx, request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse(400, { error: 'btw: request body is not valid JSON' })
  }

  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
  const question = typeof payload?.question === 'string' ? payload.question.trim() : ''
  const retryOf = typeof payload?.retryOf === 'string' ? payload.retryOf.trim() : ''
  const followUpOf = typeof payload?.followUpOf === 'string' ? payload.followUpOf.trim() : ''
  const carriesAttachments = Array.isArray(payload?.attachments) && payload.attachments.length > 0
  if (sessionId === '') return jsonResponse(400, { error: 'btw: sessionId is required' })
  if (question === '') {
    return jsonResponse(400, carriesAttachments
      ? { error: 'btw: 先写问题：附件会随问题一起发送，不会单独发给模型。', code: 'QUESTION_EMPTY' }
      : { error: 'btw: question is empty' })
  }
  if (retryOf !== '' && carriesAttachments) {
    return jsonResponse(400, {
      error: 'btw: 重试会按原记录重放附件，不能再单独带新附件。',
      code: 'RETRY_ATTACHMENTS_CONFLICT',
    })
  }
  if (retryOf !== '' && followUpOf !== '') {
    return jsonResponse(400, {
      error: 'btw: 重试不能再带追问来源。',
      code: 'FOLLOWUP_RETRY_CONFLICT',
    })
  }

  const session = ctx.sessions.get(sessionId)
  if (session === undefined || session === null) {
    return jsonResponse(404, { error: `btw: no live Session ${sessionId}` })
  }

  // A retry names the record it overwrites. Reading it up front gives the route
  // the attachments to replay and the id to replace, and makes "no such record"
  // a 404 instead of a silently appended exchange.
  let retryRecord
  if (retryOf !== '') {
    try {
      retryRecord = await findRecord(sessionId, retryOf)
    } catch (error) {
      return jsonResponse(500, { error: `btw: cannot read the record file: ${messageOf(error)}` })
    }
    if (retryRecord === undefined) {
      return jsonResponse(404, { error: 'btw: no such record', code: 'RETRY_NOT_FOUND' })
    }
    if (retryRecord.question !== question) {
      return jsonResponse(400, {
        error: 'btw: 重试的问题和原记录不一致，没有发送。',
        code: 'RETRY_QUESTION_MISMATCH',
      })
    }
  }

  let reply
  try {
    reply = await resolveModel(ctx, session, payload)
  } catch (error) {
    return errorResponse(error)
  }

  let derived
  try {
    derived = session.deriveMessages()
  } catch (error) {
    return jsonResponse(500, { error: `btw: cannot read the conversation: ${messageOf(error)}` })
  }

  // A retry replays the record's durable attachment references. Entries written
  // before 0.8.0 have no id and cannot be replayed; they are counted and the
  // model is told (via the `model` frame's warning) that this retry carries no
  // attachments. A deployment without the attachment store also lands here.
  let replayItems = []
  let unplayableAttachments = 0
  if (retryRecord !== undefined) {
    const store = ctx.get('attachments')
    for (const item of retryRecord.attachments ?? []) {
      if (store !== undefined && store !== null && replayRefOf(item) !== undefined) replayItems.push(item)
      else unplayableAttachments += 1
    }
  }

  // Attachments are validated, decoded and mounted before the stream opens: a
  // refused attachment must come back as a JSON error the card can show against
  // the composer, not as a stream that never produced a token.
  const attribution = { kind: 'model', provider: reply.provider, model: reply.model }
  let prepared
  try {
    prepared = await prepareAttachments(ctx, sessionId, reply,
      retryRecord === undefined ? payload?.attachments : replayItems)
  } catch (error) {
    return errorResponse(error)
  }

  const warningParts = []
  if (typeof reply.warning === 'string' && reply.warning !== '') warningParts.push(reply.warning)
  if (unplayableAttachments > 0) {
    warningParts.push('btw: 这条随问的附件是在旧版本里记录的，无法重放；本次重试没有带附件。')
  }
  const warning = warningParts.length === 0 ? undefined : warningParts.join('；')

  // Previous exchanges come from the record file, not from the request: the page
  // may have been reloaded (its memory is gone) and a follow-up has to find "the
  // last side question" anyway. A failed read degrades to "no history" — a
  // follow-up that cannot be grounded still answers better than a hard error.
  // A retry skips its own question: replaying the answer it is trying to replace
  // would anchor the model on the very answer the user rejected.
  const historyOptions = retryRecord === undefined ? {} : { skipQuestion: question }
  let followUpRows = null
  if (followUpOf !== '') {
    // Unlike the ordinary best-effort history read, an explicit follow-up
    // must not silently lose its referent: read the file, require the record,
    // and shape the prospective rows before anything is written to disk.
    try {
      const rows = await readRecords(sessionId)
      const targetIndex = rows.findIndex((record) => record.id === followUpOf)
      if (targetIndex < 0) {
        return jsonResponse(404, {
          error: 'btw: 找不到要接着追问的那条随问。',
          code: 'FOLLOWUP_NOT_FOUND',
        })
      }
      followUpRows = rows.map((record, index) => index >= targetIndex
        ? { ...record, tail: false, tailDeclared: true }
        : record)
    } catch (error) {
      return jsonResponse(500, {
        error: `btw: cannot read the record file: ${messageOf(error)}`,
        code: 'FOLLOWUP_READ_FAILED',
      })
    }
  }
  let history = normalizeHistory(followUpRows === null
    ? await readHistory(sessionId, historyOptions)
    : historyFromRecords(followUpRows, historyOptions))

  const reportedWindow = reply.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  const budget = Math.min(
    Math.floor(reportedWindow * WINDOW_FRACTION),
    MAX_CONTEXT_TOKENS,
  )
  // Replayed exchanges and the inline attachment text are never trimmed — only
  // the transcript is. If those two already exceed the window, saying so is the
  // honest answer: a silent truncation would send the model half a file.
  if (historyTokens(history, attribution) + prepared.tokens > budget) {
    return errorResponse(budgetError(prepared, budget))
  }
  let built = buildSideRequest(derived, budget, question, history, attribution, prepared)

  if (payload?.meta === true) {
    const tally = {}
    for (const message of built.messages) tally[message.role] = (tally[message.role] ?? 0) + 1
    return jsonResponse(200, {
      version: BTW_VERSION,
      provider: reply.provider,
      model: reply.model,
      effort: reply.reasoningEffort ?? '',
      source: reply.source,
      ...warning === undefined ? {} : { warning },
      contextWindow: reportedWindow,
      budget,
      roles: tally,
      history: history.length,
      historyChars: history.reduce((sum, exchange) => sum + exchange.question.length + exchange.answer.length, 0),
      estimatedTokens: built.messages.reduce((sum, message) => sum + Math.ceil(estimateTokens(message) * ESTIMATE_SAFETY), 0),
      attachments: {
        images: prepared.imagesCount,
        files: prepared.files,
        tokens: prepared.tokens,
        textChars: prepared.text.length,
      },
      retryOf: retryRecord?.id ?? '',
      unplayableAttachments,
      system: built.system.slice(0, 400),
      store: storeDir(),
      position: positionOf(session, derived),
      messages: built.messages.map((message) => ({
        role: message.role,
        chars: messageLength(message),
        head: firstText(message).slice(0, 120),
      })),
    })
  }

  if (followUpOf !== '') {
    // Commit the chain opening only now: every refusal that could be decided
    // before the stream (bad payload, missing record, over-budget ask) has
    // already returned, so a failed ask never leaves the chain open on disk.
    const opened = await openFollowUp(sessionId, followUpOf)
    if (!opened.ok) {
      if (opened.reason === 'not-found') {
        return jsonResponse(404, {
          error: 'btw: 找不到要接着追问的那条随问。',
          code: 'FOLLOWUP_NOT_FOUND',
        })
      }
      return jsonResponse(500, {
        error: `btw: 无法更新段尾，本次追问没有发送：${messageOf(opened.error)}`,
        code: 'FOLLOWUP_TAIL_FAILED',
      })
    }
    // The store is the source of truth: rebuild history from the rows the
    // rewrite returned (a concurrent writer may have changed the tail since
    // the prospective read).
    history = normalizeHistory(historyFromRecords(opened.records, historyOptions))
    if (historyTokens(history, attribution) + prepared.tokens > budget) {
      return errorResponse(budgetError(prepared, budget))
    }
    built = buildSideRequest(derived, budget, question, history, attribution, prepared)
  }

  return streamAnswer(ctx, {
    ...reply,
    ...warning === undefined ? {} : { warning },
    ...built,
    request,
    attachmentCounts: { images: prepared.imagesCount, files: prepared.files },
    attachmentSummary: prepared.summary,
    record: {
      sessionId,
      question,
      position: positionOf(session, derived),
      attachments: prepared.summary,
      ...retryRecord === undefined ? {} : { replaceId: retryRecord.id },
    },
  })
}

/**
 * Where in the conversation a side question was asked.
 *
 * `seq` is the Session's log length (it advances with every committed turn), and
 * `anchor` is the id of the last message the answer could see. Together they say
 * "this question was asked about the conversation up to here", which is what the
 * record needs to be readable months later.
 * @param session - the Session.
 * @param derived - its derived messages.
 * @returns `{ seq, anchor }`, zeroes when unavailable.
 */
function positionOf(session, derived) {
  let seq = 0
  try {
    const value = session?.seq
    if (typeof value === 'number' && Number.isFinite(value)) seq = value
  } catch {
    seq = 0
  }
  const last = Array.isArray(derived) && derived.length > 0 ? derived[derived.length - 1] : undefined
  const anchor = typeof last?.id === 'string' ? last.id : ''
  return { seq, anchor }
}

/**
 * Pick the exchanges a follow-up may replay out of already-read records.
 *
 * Only the current segment counts: a record marked `tail` says "the conversation
 * about this subject ended here", so everything up to and including the newest
 * tail is invisible to the model even though it stays on screen and on disk.
 * @param rows - normalized records, oldest first.
 * @param options - `skipQuestion`: a retry regenerates one question and must not
 *   see its own previous answer(s), or the model would just repeat them.
 * @returns `{ question, answer }` pairs, oldest first; empty when the file is
 *   unreadable or holds nothing answered yet.
 */
function historyFromRecords(rows, options = {}) {
  let start = 0
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].tail === true) {
      start = index + 1
      break
    }
  }
  const skipQuestion = typeof options.skipQuestion === 'string' ? options.skipQuestion : ''
  return rows
    .slice(start)
    .filter((record) => skipQuestion === '' || record.question !== skipQuestion)
    .slice(-MAX_HISTORY)
    .filter((record) => record.answer.trim() !== '')
    .map((record) => ({ question: record.question, answer: record.answer }))
}

/**
 * Read the exchanges a follow-up may replay, from the record file.
 * @param sessionId - Session whose history to read.
 * @param options - `skipQuestion`, see `historyFromRecords`.
 * @returns `{ question, answer }` pairs, oldest first; empty when the file is
 *   unreadable or holds nothing answered yet.
 */
async function readHistory(sessionId, options = {}) {
  try {
    return historyFromRecords(await readRecords(sessionId), options)
  } catch {
    return []
  }
}

/**
 * Stream one answer as SSE.
 * @param ctx - host context with the llm service.
 * @param options - resolved model, prepared messages and the inbound request.
 * @returns an SSE response; `done` and `error` frames terminate the stream.
 */
function streamAnswer(ctx, options) {
  const controller = new AbortController()
  const signal = composeSignal(controller, options.request)
  const encoder = new TextEncoder()

  const body = new ReadableStream({
    async start(sink) {
      const send = (frame) => {
        try {
          sink.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
        } catch {
          // The client went away mid-stream; nothing left to deliver.
          controller.abort()
        }
      }

      // The card shows which model answered, so the route reports the resolved
      // route up front: the client cannot infer it, and a session may have been
      // switched to another model since its last turn.
      send({
        type: 'model',
        provider: options.provider,
        model: options.model,
        effort: options.reasoningEffort ?? '',
        ...options.warning === undefined ? {} : { warning: options.warning },
        ...options.attachmentCounts === undefined ? {} : {
          attachments: {
            ...options.attachmentCounts,
            // The labels travel with the counts: the card shows chips while the
            // answer streams, and the file names are only known here.
            ...Array.isArray(options.attachmentSummary) && options.attachmentSummary.length > 0
              ? { items: options.attachmentSummary }
              : {},
          },
        },
      })

      // This request carries no tool schemas, but a model that is used to
      // acting can still emit tool-call markup as plain text. The filter drops
      // that markup line by line so the card shows prose only. The same text is
      // collected for the record file: what the card shows is what gets stored.
      let answer = ''
      const filter = createMarkupFilter((text) => {
        answer += text
        send({ type: 'delta', text })
      })

      let stopReason
      let failed
      try {
        const request = {
          provider: options.provider,
          model: options.model,
          messages: options.messages,
          signal,
          purpose: 'btw',
        }
        if (options.reasoningEffort !== undefined) request.reasoningEffort = options.reasoningEffort
        if (options.maxTokens !== undefined) request.maxTokens = options.maxTokens
        if (options.system !== undefined) request.system = options.system

        for await (const chunk of ctx.llm.stream(request)) {
          if (chunk.type === 'text-delta') filter.feed(chunk.text)
          else if (chunk.type === 'reasoning-delta') send({ type: 'reasoning', text: chunk.text })
          else if (chunk.type === 'usage') send({ type: 'usage', usage: chunk.usage })
          else if (chunk.type === 'finish') stopReason = chunk.reason
        }
        filter.end()
      } catch (error) {
        failed = messageOf(error)
      }

      // A reload, a closed tab or a superseded request unwinds the stream without
      // a finish reason and without an error. Such a call produced nothing worth
      // keeping: storing it would give history an entry whose answer is empty and
      // whose error is empty, which reopens as a card stuck on "正在作答…" forever.
      const abandoned = answer.trim() === '' && failed === undefined && stopReason === undefined
        && (controller.signal.aborted || options.request.signal.aborted)

      // A failed call still finishes "successfully" at the stream level: the
      // runtime reports the failure inside the finish reason, e.g. the gateway
      // rejecting an over-long payload with CONTEXT_WINDOW_EXCEEDED. Surface it
      // as an error frame so the card shows why nothing was answered.
      const failure = describeFailure(stopReason)
      if (failed !== undefined) send({ type: 'error', message: failed })
      else if (failure !== undefined) send({ type: 'error', message: failure })
      else if (stopReason === 'aborted') send({ type: 'error', message: 'btw: 随问已取消' })
      else send({
        type: 'done',
        reason: stopReason,
        version: BTW_VERSION,
        stripped: filter.stripped(),
        ...options.attachmentCounts === undefined ? {} : { attachments: options.attachmentCounts },
      })

      // Persist the exchange — failures included, with the error text, because a
      // record that silently loses the failures cannot answer "why is this one
      // red" when it is reopened tomorrow. A write failure is logged and ignored:
      // the answer has already been delivered.
      // A stream that ends without a finish reason was cut off by the client
      // (reload, closed tab, superseded request). Keep whatever text arrived, but
      // say so in the record: a half sentence that looks finished is worse than a
      // half sentence with a note under it.
      const cutShort = stopReason === undefined && answer.trim() !== '' && !abandoned
      const errorText = failed ?? failure ?? (stopReason === 'aborted' || cutShort ? 'btw: 随问已取消' : '')
      const record = options.record
      const worthKeeping = !abandoned && (answer.trim() !== '' || errorText !== '')
      const replaces = record !== undefined && typeof record.replaceId === 'string' && record.replaceId !== ''
      if (record !== undefined && replaces) {
        // A retry replaces an answer that already exists. Only a clean, non-empty
        // answer replaces it: a failed or cut-off retry must leave the old answer
        // (and the old record line) exactly as it was. The card restores what it
        // showed; the file is the source of truth after a reload.
        const success = !abandoned && errorText === '' && answer.trim() !== ''
        if (!success) {
          try {
            ctx.logger?.info?.(`btw: retry of ${record.replaceId} produced no replacement (abandoned=${abandoned}, error=${errorText !== ''}); record left unchanged`)
          } catch {
            // A missing logger is not worth failing the response over.
          }
        } else {
          const replaced = await replaceRecord(record.sessionId, record.replaceId, {
            answer,
            error: '',
            provider: options.provider ?? '',
            model: options.model ?? '',
            effort: options.reasoningEffort ?? '',
            seq: record.position.seq,
            anchor: record.position.anchor,
          })
          if (!replaced.ok) {
            try {
              ctx.logger?.warn?.(`btw: retry of ${record.replaceId} could not be written to ${storeDir()}`)
            } catch {
              // A missing logger is not worth failing the response over.
            }
          }
        }
      } else if (record !== undefined && worthKeeping) {
        const stored = await appendRecord(record.sessionId, {
          at: new Date().toISOString(),
          question: record.question,
          answer,
          error: errorText,
          provider: options.provider ?? '',
          model: options.model ?? '',
          effort: options.reasoningEffort ?? '',
          seq: record.position.seq,
          anchor: record.position.anchor,
          // The summary is what lets a failed exchange be retried with the same
          // attachment list visible, and what the export turns into an appendix.
          // Bytes never reach this line: only names, sizes and dimensions do.
          attachments: record.attachments,
        })
        if (!stored) {
          try {
            ctx.logger?.warn?.(`btw: record for ${record.sessionId} was not written to ${storeDir()}`)
          } catch {
            // A missing logger is not worth failing the response over.
          }
        }
      } else if (record !== undefined) {
        try {
          ctx.logger?.info?.(`btw: ${record.sessionId} produced nothing to keep (abandoned=${abandoned}); no record written`)
        } catch {
          // A missing logger is not worth failing the response over.
        }
      }

      try {
        sink.close()
      } catch {
        // Already closed by cancellation.
      }
    },
    cancel() {
      controller.abort()
    },
  })

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    },
  })
}

/**
 * Read a failure out of a finish reason, if it carries one.
 * @param reason - the finish reason reported by the runtime.
 * @returns a message for the card, or undefined when the run succeeded.
 */
function describeFailure(reason) {
  if (reason === null || typeof reason !== 'object') return undefined
  if (reason.kind !== 'error') return undefined
  const failure = reason.failure ?? {}
  const code = typeof failure.code === 'string' ? failure.code : ''
  if (code === 'CONTEXT_WINDOW_EXCEEDED') {
    return 'btw: 这段对话已经超出随问能携带的上限（随问不走压缩），请在更短的会话里提问，或先用 /compact 压缩历史。'
  }
  const detail = typeof failure.message === 'string' && failure.message !== '' ? failure.message : 'the model call failed'
  return code === '' ? `btw: ${detail}` : `btw: ${detail} [${code}]`
}

/** Fullwidth vertical bar (U+FF5C), the delimiter this model family uses. */
const FULLWIDTH_BAR = '\uFF5C'

/** A line that opens tool-call markup: a `<` followed by the family delimiter. */
const MARKUP_OPEN = new RegExp(`<(?:${FULLWIDTH_BAR}{1,2}|[|]{1,2}|function_calls>|tool_calls>|tool_use\\b)`, 'u')

/** A line that closes tool-call markup. */
const MARKUP_CLOSE = new RegExp(`(?:${FULLWIDTH_BAR}{1,2}|[|]{1,2})>|</(?:function_calls|tool_calls|tool_use)>|calls>`, 'u')

/** A line that cannot be part of tool-call markup. */
const PLAIN_LINE = new RegExp(`^[^<${FULLWIDTH_BAR}>]*$`, 'u')

/**
 * Line-buffered filter that drops tool-call markup from a text stream while
 * keeping the surrounding prose streaming.
 * @param emit - receives the prose fragments to deliver.
 * @returns `feed`, `end` and `stripped` (how many markup blocks were dropped).
 */
function createMarkupFilter(emit) {
  let pending = ''
  let inside = false
  let stripped = 0

  const handleLine = (line) => {
    if (inside) {
      const close = MARKUP_CLOSE.exec(line)
      if (close !== null) {
        inside = false
        const tail = line.slice(close.index + close[0].length)
        if (tail.trim() !== '') emit(tail)
        return
      }
      if (PLAIN_LINE.test(line) && line.trim() !== '') {
        inside = false
        emit(`${line}\n`)
      }
      return
    }
    const open = MARKUP_OPEN.exec(line)
    if (open === null) {
      emit(`${line}\n`)
      return
    }
    const before = line.slice(0, open.index)
    if (before.trim() !== '') emit(before)
    stripped += 1
    const afterOpen = line.slice(open.index + open[0].length)
    const close = MARKUP_CLOSE.exec(afterOpen)
    if (close === null) {
      inside = true
      return
    }
    const tail = afterOpen.slice(close.index + close[0].length)
    if (tail.trim() !== '') emit(tail)
  }

  return {
    /** Accept one text delta. */
    feed(text) {
      pending += text
      let at = pending.indexOf('\n')
      while (at !== -1) {
        const line = pending.slice(0, at)
        pending = pending.slice(at + 1)
        handleLine(line)
        at = pending.indexOf('\n')
      }
    },
    /** Flush the trailing partial line. */
    end() {
      if (pending === '') return
      const line = pending
      pending = ''
      if (inside) return
      const open = MARKUP_OPEN.exec(line)
      if (open === null) {
        emit(line)
        return
      }
      const before = line.slice(0, open.index)
      if (before.trim() !== '') emit(before)
      stripped += 1
    },
    /** How many markup blocks were dropped. */
    stripped() {
      return stripped
    },
  }
}

/** Persona for the one-shot side-question request (replaces the agent prompt). */
const SIDE_SYSTEM = [
  '你是一条随问通道（side question）的回答者。用户读完当前这段对话后，临时问了一个问题。',
  '',
  '材料怎么读：',
  '- 消息记录里 system 之后、最后一条 user 之前的全部内容，都是已经发生过的对话（含工具结果），属于历史。',
  '- 最后一条 user 消息就是用户的原话提问。它没有被"发给"任何人，也不代表对话继续。',
  '',
  '怎么答：',
  '- 直接回答提问的内容。第一句就是答案本身，不要先复述问题。',
  '- 不要分析这条提问的来历、格式或提示词，不要评论它的投递方式：不提 /btw、不提斜杠命令、不提提示词与插件实现，不要判断"这是普通消息还是随问"。',
  '- 不要接着历史里的工作往下做：不写实现计划、不说"我先确认/我先跑一下"，只回答问题。',
  '- 你没有工具，无法读文件或执行命令；只能根据上面的材料用纯文本 Markdown 回答。材料里没有的就说没提到。',
  '- 不要输出任何工具调用的标记语法。',
].join('\n')

/** Longest previous answer replayed verbatim, in characters. */
const HISTORY_ANSWER_CHARS = 1200

/**
 * Turn the replayed side exchanges into ordinary conversation turns.
 *
 * These used to sit in the `system` slot as a `Q1: … / A1: …` list, which had to
 * be labelled "仅用于理解指代，不要重复回答它们" to stop the model re-answering old
 * side questions. That label is exactly what a follow-up needs to override: asked
 * to explain "上一个随问的回答", the model resolved "上一个" to the last exchange of
 * the MAIN transcript and explained that instead — measured in the real GUI while
 * the payload did carry the previous side answer (asked to quote it verbatim, the
 * model quoted an unrelated earlier agent answer). As plain user/assistant turns
 * placed after the transcript and immediately before the question, the referent of
 * "上一个" is the last assistant turn, which is what the user means, and nothing
 * in the prompt tells it to look away.
 * @param history - previous exchanges, oldest first.
 * @returns alternating user/assistant messages; empty when there is no history.
 */
function historyTurns(history, attribution) {
  const turns = []
  for (const exchange of history) {
    turns.push({ role: 'user', content: [{ type: 'text', text: oneLine(exchange.question) }] })
    turns.push({
      role: 'assistant',
      content: [{ type: 'text', text: truncate(exchange.answer, HISTORY_ANSWER_CHARS) }],
      // An assistant message without `source` crashes the adapter before the
      // request leaves the host (`Cannot read properties of undefined (reading
      // 'replayState')`), measured the first time these turns were replayed as
      // messages instead of system text. Attribution only: no `replayState`,
      // which signs blocks that no longer exist.
      ...(attribution === undefined ? {} : { source: attribution }),
    })
  }
  return turns
}

/**
 * Tokens the replayed side exchanges occupy, at the same pessimistic estimate
 * `fitToWindow` uses.
 * @param history - previous exchanges, oldest first.
 * @param attribution - the model route stamped onto replayed assistant turns.
 * @returns the estimated token count.
 */
function historyTokens(history, attribution) {
  return historyTurns(history, attribution).reduce(
    (sum, message) => sum + Math.ceil(estimateTokens(message) * ESTIMATE_SAFETY),
    0,
  )
}

/**
 * Build the one-shot request: transcript without its agent prompt, side-question
 * persona in the `system` slot, the previous side exchanges as normal turns, the
 * attached material, the question last.
 * @param derived - the Session's derived model messages.
 * @param budget - approximate token budget for the whole request.
 * @param question - the user's question.
 * @param history - previous exchanges.
 * @param attribution - `{ kind:'model', provider, model }` stamped onto replayed
 *   assistant turns, or `undefined` when the route is unknown.
 * @param attachments - `{ text, images, tokens }` from `prepareAttachments`; the
 *   inline material precedes the question, the images follow it. Absent for a
 *   plain question.
 * @returns `system` and `messages` for the request.
 */
function buildSideRequest(derived, budget, question, history, attribution, attachments) {
  const transcript = derived[0]?.role === 'system' ? derived.slice(1) : derived
  const turns = historyTurns(history, attribution)
  const reserved = turns.reduce(
    (sum, message) => sum + Math.ceil(estimateTokens(message) * ESTIMATE_SAFETY),
    0,
  )
  const extra = typeof attachments?.tokens === 'number' && Number.isFinite(attachments.tokens)
    ? attachments.tokens
    : 0
  const fitted = fitToWindow(projectForSide(transcript), Math.max(0, budget - reserved - extra))
  while (fitted.length > 0 && fitted[0].role === 'assistant') fitted.shift()
  const messages = [...fitted, ...turns]
  const material = typeof attachments?.text === 'string' && attachments.text !== ''
    ? { type: 'text', text: attachments.text }
    : undefined
  const images = Array.isArray(attachments?.images) ? attachments.images : []
  const tailBlocks = [
    ...material === undefined ? [] : [material],
    { type: 'text', text: question.trim() },
    ...images,
  ]
  // A transcript that ends on a user message would send two user turns in a row;
  // folding the question into it keeps the request alternating. With replayed
  // side turns the last message is always the assistant's answer, so the question
  // arrives as its own turn and "上一个回答" points straight at it.
  const last = messages[messages.length - 1]
  if (last !== undefined && last.role === 'user') {
    last.content = [...last.content, ...tailBlocks]
    return { system: SIDE_SYSTEM, messages }
  }
  return { system: SIDE_SYSTEM, messages: [...messages, { role: 'user', content: tailBlocks }] }
}

/**
 * Project the transcript onto what a tool-less side request can carry.
 *
 * The derived transcript is written for the agent loop: `tool`-role messages,
 * assistant turns whose whole content is a `tool-call` block, reasoning blocks,
 * and empty fragments. A side request passes no tools, so any of those reaches
 * the provider as an invalid body — an assistant turn announcing `tool_calls`
 * with no `tools` array, a `role: 'tool'` message with no call it answers, an
 * empty `content` — and the gateway answers `400 INVALID_REQUEST`. The
 * projection keeps the readable words and nothing else: tool output becomes
 * user text, wordless messages are dropped, neighbouring same-role messages are
 * merged so the result alternates, and a leading assistant turn is dropped
 * because a conversation has to open with the user.
 * @param messages - transcript messages, oldest first.
 * @returns `{role, content}` messages, each holding exactly one text block.
 */
function projectForSide(messages) {
  const projected = []
  for (const message of messages) {
    const item = projectMessage(message)
    if (item === undefined) continue
    const previous = projected[projected.length - 1]
    if (previous === undefined || previous.role !== item.role) projected.push(item)
    else previous.content[0].text = `${previous.content[0].text}\n\n${item.content[0].text}`
  }
  // A side question is asked ABOUT a conversation, so the materials stop at the
  // last answer. Whatever follows it is either the user's in-flight turn or our
  // own question folded in later; keeping it makes the model read the question
  // as "and now do this", i.e. it continues the work instead of answering.
  while (projected.length > 0 && projected[projected.length - 1].role !== 'assistant') projected.pop()
  return projected
}

/**
 * Render one transcript message as user or assistant prose.
 * @param message - a model message.
 * @returns the projected message, or undefined when it carries no visible words.
 */
function projectMessage(message) {
  const role = message?.role
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') return undefined
  const text = visibleText(message?.content)
  if (text.trim() === '') return undefined
  if (role === 'tool') {
    const label = message?.isError === true ? '【工具输出，失败】' : '【工具输出】'
    return { role: 'user', content: [{ type: 'text', text: `${label}\n${text.trim()}` }] }
  }
  const content = [{ type: 'text', text }]
  if (role === 'assistant') {
    // Keep the route attribution but drop `replayState`: it is an opaque
    // signature over the ORIGINAL blocks, and these blocks are no longer those
    // (reasoning dropped, text clamped). A replayed signature that does not
    // match the text we send is worse than no replay at all — the adapter
    // degrades to plain text either way, and `source` itself must stay because
    // the adapter reads `message.source` unconditionally.
    const source = message?.source
    const attribution = typeof source?.provider === 'string'
      ? { kind: 'model', provider: source.provider, model: source.model }
      : undefined
    return { ...message, content, ...(attribution === undefined ? {} : { source: attribution }) }
  }
  return { ...message, content }
}

/**
 * Concatenate the visible text blocks of one content payload.
 * @param content - string, array of blocks, or anything else.
 * @returns the text, with reasoning and tool-call blocks left out.
 */
function visibleText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    text += block.text
  }
  return text
}

/**
 * Keep the newest messages that fit the budget.
 * @param messages - the transcript messages, oldest first.
 * @param budget - approximate token budget.
 * @returns the retained messages, oldest first, at least the newest one.
 */
function fitToWindow(messages, budget) {
  const kept = []
  let used = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = clampMessage(messages[index])
    const cost = Math.ceil(estimateTokens(message) * ESTIMATE_SAFETY)
    if (used + cost > budget && kept.length > 0) break
    used += cost
    kept.push(message)
  }
  kept.reverse()
  return kept
}

/**
 * Truncate oversized text fragments inside one message.
 *
 * A transcript message is shared and deep-frozen, so an over-long fragment is
 * never edited in place: a fresh message (and, when needed, a fresh block) is
 * built instead. Tool results are the usual offenders.
 * @param message - a model message.
 * @returns the message itself, or a truncated copy.
 */
function clampMessage(message) {
  if (message === null || typeof message !== 'object') return message
  const content = message.content
  if (!Array.isArray(content)) return message
  let changed = false
  const next = content.map((block) => {
    if (block === null || typeof block !== 'object') return block
    if (typeof block.text !== 'string' || block.text.length <= MAX_TEXT_CHARS) return block
    changed = true
    const dropped = block.text.length - MAX_TEXT_CHARS
    return { ...block, text: `${block.text.slice(0, MAX_TEXT_CHARS)}\n\n…（此处省略 ${dropped} 字符）` }
  })
  return changed ? { ...message, content: next } : message
}

/**
 * Rough token estimate, deliberately provider-agnostic: CJK counts as one token
 * per character, everything else as one token per four characters.
 * @param message - a model message.
 * @returns the estimated token count.
 */
function estimateTokens(message) {
  let cjk = 0
  let other = 0
  walkText(message?.content, (text) => {
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0
      if (code > 0x2e7f) cjk += 1
      else other += 1
    }
  })
  if (typeof message?.role === 'string') other += 4
  return cjk + Math.ceil(other / 4)
}

/**
 * Total character count of a message's text fragments.
 * @param message - a model message.
 * @returns the number of characters.
 */
function messageLength(message) {
  let total = 0
  walkText(message?.content, (text) => {
    total += text.length
  })
  return total
}

/**
 * First text fragment of a message, for diagnostics.
 * @param message - a model message.
 * @returns the leading text, possibly empty.
 */
function firstText(message) {
  let found = ''
  walkText(message?.content, (text) => {
    if (found === '') found = text
  })
  return found.replace(/\s+/g, ' ').trim()
}

/**
 * Visit every text fragment of a message content payload.
 * @param content - string, array of blocks, or anything else.
 * @param visit - callback receiving each text fragment.
 */
function walkText(content, visit) {
  if (typeof content === 'string') {
    visit(content)
    return
  }
  if (!Array.isArray(content)) {
    if (content !== undefined && content !== null) visit(JSON.stringify(content))
    return
  }
  for (const block of content) {
    if (block === undefined || block === null) continue
    if (typeof block.text === 'string') visit(block.text)
    if (typeof block.content === 'string') visit(block.content)
    if (Array.isArray(block.content)) walkText(block.content, visit)
    if (typeof block.input === 'object' && block.input !== null) visit(JSON.stringify(block.input))
    if (typeof block.output === 'object' && block.output !== null) visit(JSON.stringify(block.output))
  }
}

/**
 * Resolve the provider/model this side question should use.
 *
 * Order: explicit request > global default > the Session's durable selection >
 * the Session's next-request header > its last request context > the
 * deployment default. The durable selection matters because `/model` writes a
 * projection immediately, while `requestContext()`/`requestHeader()` only move
 * when the next real request starts — reading those first made /btw answer with
 * the model the user had just switched away from.
 * @param ctx - host context with the llm, sessionProjections and default-model services.
 * @param session - the Session the question belongs to.
 * @param payload - the request payload, may carry explicit overrides.
 * @returns provider, model, effective effort, request knobs and the chosen source.
 */
async function resolveModel(ctx, session, payload) {
  let context
  let header
  try {
    context = typeof session.requestContext === 'function' ? session.requestContext() : undefined
  } catch {
    context = undefined
  }
  try {
    header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
  } catch {
    header = undefined
  }

  const config = header?.config ?? {}
  const payloadProvider = pickString(payload?.provider)
  const payloadModel = pickString(payload?.model)
  if ((payloadProvider === undefined) !== (payloadModel === undefined)) {
    throw new BtwHttpError(400, 'MODEL_ROUTE_INCOMPLETE', 'btw: provider 与 model 必须同时提供')
  }

  let provider
  let model
  let source
  let effortHint

  if (payloadProvider !== undefined && payloadModel !== undefined) {
    provider = payloadProvider
    model = payloadModel
    source = 'payload'
  }

  if (provider === undefined) {
    const settings = await readSettings()
    if (settings.mode === 'model') {
      provider = settings.provider
      model = settings.model
      source = 'settings'
      effortHint = settings.reasoningEffort
    }
  }

  if (provider === undefined) {
    const selection = readSelection(ctx, session)
    if (selection !== undefined) {
      provider = selection.provider
      model = selection.model
      source = 'session'
      effortHint = selection.reasoningEffort
    }
  }

  if (provider === undefined) {
    const headerProvider = pickString(config.provider)
    const headerModel = pickString(config.model)
    if (headerProvider !== undefined && headerModel !== undefined) {
      provider = headerProvider
      model = headerModel
      source = 'header'
      effortHint = config.reasoningEffort
    }
  }

  if (provider === undefined) {
    const contextProvider = pickString(context?.provider)
    const contextModel = pickString(context?.model)
    if (contextProvider !== undefined && contextModel !== undefined) {
      provider = contextProvider
      model = contextModel
      source = 'context'
      effortHint = context?.reasoningEffort
    }
  }

  if (provider === undefined) {
    const fallback = readDefaultSelection(ctx)
    if (fallback !== undefined) {
      provider = fallback.provider
      model = fallback.model
      source = 'default'
      effortHint = fallback.reasoningEffort
    }
  }

  if (provider === undefined || model === undefined) {
    throw new BtwHttpError(409, 'MODEL_UNRESOLVED', 'btw: 没有可用的模型，请先在随问设置里选择一个模型')
  }

  let info
  try {
    info = await ctx.llm.resolveModelInfo(provider, model)
  } catch (error) {
    throw new BtwHttpError(400, 'MODEL_UNAVAILABLE', `btw: 模型 ${provider} / ${model} 不可用：${messageOf(error)}`)
  }

  const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
  const defaultEffort = info?.reasoning?.defaultEffort
  const requestedEffort = pickString(payload?.reasoningEffort, effortHint)
  let reasoningEffort = requestedEffort
  let warning

  if (efforts.length === 0) {
    reasoningEffort = undefined
    if (requestedEffort !== undefined) {
      warning = `btw: ${provider} / ${model} 不支持思考强度，已忽略 ${requestedEffort}`
    }
  } else if (requestedEffort === undefined) {
    reasoningEffort = defaultEffort
  } else if (!efforts.some((effort) => effort?.id === requestedEffort)) {
    reasoningEffort = defaultEffort
    warning = `btw: 思考强度 ${requestedEffort} 不可用，已改用 ${defaultEffort ?? '默认'}`
  }

  const contextWindow = pickNumber(
    payload?.contextWindow,
    info?.context?.contextWindow,
    info?.contextWindow,
  ) ?? DEFAULT_CONTEXT_WINDOW
  const maxTokens = pickNumber(payload?.maxTokens, config.maxTokens, info?.defaultMaxTokens)
  // Whether the chosen model can see images decides whether an image attachment
  // is usable at all: the request pipeline silently replaces image blocks with
  // placeholder words for a text-only model, so the refusal has to happen here —
  // and `undefined` means "not declared", which must be treated as "cannot".
  const inputModalities = Array.isArray(info?.inputModalities)
    ? info.inputModalities.filter((item) => typeof item === 'string')
    : undefined

  return { provider, model, reasoningEffort, maxTokens, contextWindow, source, warning, inputModalities }
}

/**
 * Normalize the replay list read from the record file.
 * @param raw - `{ question, answer }` pairs, oldest first.
 * @returns at most MAX_HISTORY well-formed exchanges, oldest first, within budget.
 */
function normalizeHistory(raw) {
  if (!Array.isArray(raw)) return []
  const recent = raw.slice(-MAX_HISTORY)
  const exchanges = []
  let used = 0
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const entry = recent[index]
    const question = typeof entry?.question === 'string' ? entry.question.trim() : ''
    const answer = typeof entry?.answer === 'string' ? entry.answer.trim() : ''
    if (question === '') continue
    const cost = question.length + answer.length
    if (used + cost > MAX_HISTORY_CHARS && exchanges.length > 0) break
    used += cost
    exchanges.push({ question, answer })
  }
  return exchanges.reverse()
}

/** Compose the inbound request's abort signal with a local controller. */
function composeSignal(controller, request) {
  const signal = controller.signal
  const upstream = request?.signal
  if (upstream === undefined || upstream === null) return signal
  if (upstream.aborted) {
    controller.abort()
    return signal
  }
  upstream.addEventListener?.('abort', () => controller.abort(), { once: true })
  return signal
}

/**
 * Pick the first non-empty string.
 * @param candidates - values in priority order.
 * @returns the chosen string or undefined.
 */
function pickString(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return undefined
}

/**
 * Pick the first positive finite number.
 * @param candidates - values in priority order.
 * @returns the chosen number or undefined.
 */
function pickNumber(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate
  }
  return undefined
}

/** Collapse a text to a single line for the replay list. */
function oneLine(text) {
  return truncate(text.replace(/\s+/g, ' ').trim(), 400)
}

/** Truncate with an ellipsis marker. */
function truncate(text, limit) {
  const value = typeof text === 'string' ? text : ''
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/** Extract a printable message from an unknown thrown value. */
function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Build a JSON error response. */
function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
