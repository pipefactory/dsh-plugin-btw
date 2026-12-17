/**
 * dsh-plugin-btw — the on-disk record store.
 *
 * One JSONL file per Session, at `<DSH_HOME>/storages/btw/<sessionId>.jsonl`,
 * one record per line, appended. The store is deliberately hand-rolled rather
 * than routed through `ctx.storageDomain`:
 *
 *  - the domain facility only offers `single` (one `<name>.json`) and
 *    `per-record` (`<name>/<key>.json`) layouts, and what was asked for is one
 *    append-only file per Session, greppable with `rg`;
 *  - `readPage`/`readRecent` only ever need "the tail of one file", which is a
 *    page slice, not a key-value lookup;
 *  - a JSONL file survives a half-finished write (power loss, kill): the broken
 *    line is skipped on read instead of taking the whole record set with it.
 *
 * Records are versioned (`v`) so a later shape can be migrated by reading old
 * lines, not by throwing them away.
 *
 * Segments are a property of a record now: `tail: true` means "the segment ends
 * here, the next question starts a fresh one". New records carry an explicit
 * boolean `tail`; a record written by an older version has no `tail`
 * field and stays that way across rewrites. A chain is open when the newest
 * record carries an explicit `tail: false`: the next exchange then continues
 * that segment instead of closing its own. 0.4.21 wrote segments as their own
 * `{"kind":"split"}` line sitting between two records; those lines are still
 * understood — a split line reads as "the record before me is a tail" — and the
 * next rewrite of the file folds them into the record they describe.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { normalizeAttachmentSummary } from './attachments.js'

/** Shape version written on every line; bumped only on an incompatible change. */
const RECORD_VERSION = 1

/**
 * How many superseded answers one record keeps.
 *
 * A retry overwrites `a` in place, so the answer it replaced is appended to
 * `attempts` first. The cap bounds the line's growth on a record that is retried
 * many times; the oldest attempts fall off first.
 */
export const RECORD_ATTEMPTS_LIMIT = 5

/**
 * Characters a Session id may contain. Ids come from the client and end up in a
 * path, so anything that could climb out of the store directory is refused
 * rather than sanitized (a wrong id must fail loudly, not write elsewhere).
 */
const SAFE_ID = /^[A-Za-z0-9._:-]{1,200}$/

/** Resolve `$DSH_HOME`, falling back to the default install location. */
function homeDir() {
  const configured = process.env.DSH_HOME
  return typeof configured === 'string' && configured !== '' ? configured : join(homedir(), '.dsh')
}

/** Directory holding every Session's record file. */
export function storeDir() {
  return join(homeDir(), 'storages', 'btw')
}

/** Whether a Session id can be used as a file name. */
export function isStorable(sessionId) {
  return typeof sessionId === 'string' && SAFE_ID.test(sessionId)
}

/** Record file of one Session. */
function fileOf(sessionId) {
  return join(storeDir(), `${sessionId}.jsonl`)
}

/**
 * Tail of the per-file work queue.
 *
 * Two writers racing on one file would interleave bytes (or lose an update
 * between read and rewrite), so every mutation of a Session's file chains onto
 * the previous one; different Sessions stay independent.
 * @type {Map<string, Promise<void>>}
 */
const queues = new Map()

/**
 * Run `work` with exclusive access to one Session's file.
 * @param sessionId - Session whose file is being touched.
 * @param work - async function doing the actual read/write.
 * @returns whatever `work` returned.
 */
function exclusive(sessionId, work) {
  const file = fileOf(sessionId)
  const previous = queues.get(file) ?? Promise.resolve()
  const run = previous.then(work)
  const settled = run.then(
    () => {},
    () => {},
  )
  queues.set(file, settled)
  return run.finally(() => {
    if (queues.get(file) === settled) queues.delete(file)
  })
}

/**
 * Append one record.
 *
 * Failures resolve `false` instead of throwing: an unwritable store must not
 * turn a delivered answer into an error on screen. The caller decides whether to
 * log.
 * @param sessionId - Session the record belongs to.
 * @param record - `{ at, question, answer, error, provider, model, effort, seq, anchor, tail?, attachments?, attempts? }`.
 * @returns whether the line reached the file.
 */
export async function appendRecord(sessionId, record) {
  if (!isStorable(sessionId)) return false
  const forcedTail = typeof record.tail === 'boolean' ? record.tail : undefined
  try {
    await exclusive(sessionId, async () => {
      // A new exchange follows the chain: while the newest record is an
      // explicit `tail:false`, the next record is born without a boundary too,
      // so the follow-up keeps its history until a tail closes the segment. A
      // closed chain (explicit true, no records, or a legacy record that never
      // carried `tail`) starts a fresh independent exchange.
      let tail = forcedTail
      if (tail === undefined) {
        const rows = await readRecords(sessionId)
        tail = !chainOpen(rows)
      }
      const line = `${JSON.stringify(
        serializeRecord({
          version: RECORD_VERSION,
          at: record.at,
          id: randomUUID(),
          question: record.question,
          answer: record.answer,
          error: record.error,
          provider: record.provider,
          model: record.model,
          effort: record.effort,
          seq: record.seq,
          anchor: record.anchor,
          attachments: record.attachments,
          attempts: record.attempts,
          // New records always carry an explicit boolean so a later reader can
          // tell "not a boundary" apart from a legacy line with no field.
          tail,
          tailDeclared: true,
        }),
      )}\n`
      await mkdir(storeDir(), { recursive: true })
      await appendFile(fileOf(sessionId), line, 'utf8')
    })
    return true
  } catch {
    return false
  }
}

/**
 * Read every well-formed exchange of one Session, oldest first.
 *
 * A line that does not parse is skipped: JSONL's tolerance for a torn tail is
 * the reason this format was chosen. A legacy `split` line is folded into the
 * record above it (`tail: true`) and never returned as a record of its own.
 * @param sessionId - Session to read.
 * @returns the exchanges, oldest first, each carrying `id`, `tail` and `at`.
 */
export async function readRecords(sessionId) {
  if (!isStorable(sessionId)) return []
  let text
  try {
    text = await readFile(fileOf(sessionId), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const records = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let raw
    try {
      raw = JSON.parse(line)
    } catch {
      continue
    }
    if (raw !== null && typeof raw === 'object' && raw.kind === 'split') {
      // 0.4.21 shape: "the record above me ends this segment".
      const previous = records[records.length - 1]
      if (previous !== undefined) {
        previous.tail = true
        previous.tailDeclared = true
      }
      continue
    }
    const record = normalizeRecord(raw)
    if (record !== undefined) records.push(record)
  }
  return records
}

/**
 * The newest `limit` exchanges, oldest first.
 * @param sessionId - Session to read.
 * @param limit - how many to keep from the end.
 * @returns the records, oldest first.
 */
export async function readRecent(sessionId, limit) {
  const rows = await readRecords(sessionId)
  if (limit <= 0) return []
  return rows.slice(-limit)
}

/**
 * One page of records, counted from the newest end.
 *
 * The card loads the newest page, then walks backwards: `before` is how many of
 * the newest records the caller already holds, so the next page ends exactly
 * where the loaded one starts.
 * @param sessionId - Session to read.
 * @param options - `before` (records already held) and `limit` (page size).
 * @returns the page, oldest first, plus how many records exist in total.
 */
export async function readPage(sessionId, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 1000) : 200
  const before = Number.isInteger(options.before) && options.before > 0 ? options.before : 0
  const rows = await readRecords(sessionId)
  const end = Math.max(0, rows.length - before)
  const start = Math.max(0, end - limit)
  return {
    records: rows.slice(start, end).map((row) => ({ ...row })),
    hasOlder: start > 0,
    total: rows.length,
  }
}

/**
 * One record by id, or undefined when the file has no such record.
 *
 * A retry names the record it overwrites by id, so the route needs this lookup
 * before it can replay the record's attachments and remove the record from the
 * replayed history. A read failure is the caller's to report: "the file cannot
 * be read" and "there is no such record" are different answers.
 * @param sessionId - Session owning the record.
 * @param id - record id.
 * @returns the record, or undefined.
 */
export async function findRecord(sessionId, id) {
  if (!isStorable(sessionId) || typeof id !== 'string' || id === '') return undefined
  const rows = await readRecords(sessionId)
  return rows.find((record) => record.id === id)
}

/**
 * Replace one record's answer fields in place.
 *
 * A retry keeps the question, the timestamp, the segment boundary and the
 * attachment summary; only the answer and the model that produced it change.
 * The answer being replaced is appended to `attempts` under the same exclusive
 * queue, so a retry and a tail edit cannot interleave. The file is written
 * through a temp file and a rename: a crash leaves either the old file or the
 * new one, never a half-written one.
 * @param sessionId - Session owning the record.
 * @param id - record id (`at:…` for rows written before ids existed).
 * @param patch - `answer`, `error`, `provider`, `model`, `effort`, `seq`, `anchor`.
 * @returns `{ ok: true, record }` or `{ ok: false }` when the record is gone.
 */
export async function replaceRecord(sessionId, id, patch = {}) {
  if (!isStorable(sessionId) || typeof id !== 'string' || id === '') return { ok: false }
  try {
    return await exclusive(sessionId, async () => {
      const records = await readRecords(sessionId)
      const index = records.findIndex((record) => record.id === id)
      if (index < 0) return { ok: false }
      const target = records[index]
      // The overwritten version keeps the same fields the record itself uses,
      // so a future reader can tell which model produced the answer that was
      // replaced. A failure has no answer text, only its error.
      const covered = {
        a: target.answer,
        error: target.error,
        provider: target.provider,
        model: target.model,
        effort: target.effort,
      }
      const attempts = [...(target.attempts ?? []), covered]
        .filter((attempt) => attempt.a !== '' || attempt.error !== '')
        .slice(-RECORD_ATTEMPTS_LIMIT)
      const next = {
        ...target,
        answer: typeof patch.answer === 'string' ? patch.answer : target.answer,
        error: typeof patch.error === 'string' ? patch.error : target.error,
        provider: typeof patch.provider === 'string' ? patch.provider : target.provider,
        model: typeof patch.model === 'string' ? patch.model : target.model,
        effort: typeof patch.effort === 'string' ? patch.effort : target.effort,
        seq: Number.isFinite(patch.seq) ? patch.seq : target.seq,
        anchor: typeof patch.anchor === 'string' ? patch.anchor : target.anchor,
        attempts,
      }
      records[index] = next
      const text = `${records.map((record) => JSON.stringify(serializeRecord(record))).join('\n')}\n`
      const file = fileOf(sessionId)
      const temp = `${file}.tmp`
      await mkdir(storeDir(), { recursive: true })
      await writeFile(temp, text, 'utf8')
      await rename(temp, file)
      return { ok: true, record: next }
    })
  } catch {
    return { ok: false }
  }
}

/**
 * Mark (or unmark) one record as the end of its segment.
 *
 * Unlike the old split marker this is an edit of an existing line, so the file is
 * rewritten: without the edit the record file would hold two competing truths
 * about the same exchange. Writes go through a temp file and a rename, so a crash
 * leaves either the old file or the new one, never a half-written one.
 * @param sessionId - Session owning the record.
 * @param id - record id (`at:…` for rows written before ids existed).
 * @param tail - whether the segment ends at this record.
 * @returns whether the record was found and the file rewritten.
 */
export async function setTail(sessionId, id, tail) {
  if (!isStorable(sessionId) || typeof id !== 'string' || id === '') return false
  try {
    return await exclusive(sessionId, async () => {
      const records = await readRecords(sessionId)
      const target = records.find((record) => record.id === id)
      if (target === undefined) return false
      target.tail = tail === true
      target.tailDeclared = true
      const text = `${records.map((record) => JSON.stringify(serializeRecord(record))).join('\n')}\n`
      const file = fileOf(sessionId)
      const temp = `${file}.tmp`
      await mkdir(storeDir(), { recursive: true })
      await writeFile(temp, text, 'utf8')
      await rename(temp, file)
      return true
    })
  } catch {
    return false
  }
}

/**
 * Open a follow-up chain at one record.
 *
 * Everything from the record the reader picked through the newest one becomes
 * non-tail (explicit `tail:false`), so the next question's history starts at
 * the picked record. Records before it keep whatever boundary they had, and
 * legacy rows without a `tail` field keep that absence.
 * @param sessionId - Session owning the record.
 * @param id - record the follow-up was picked from.
 * @returns `{ ok: true, records }` with the rewritten rows; otherwise
 *   `{ ok: false, reason: 'not-found' }` or `{ ok: false, reason: 'io', error }`.
 */
export async function openFollowUp(sessionId, id) {
  if (!isStorable(sessionId) || typeof id !== 'string' || id === '') {
    return { ok: false, reason: 'not-found' }
  }
  try {
    return await exclusive(sessionId, async () => {
      const records = await readRecords(sessionId)
      const index = records.findIndex((record) => record.id === id)
      if (index < 0) return { ok: false, reason: 'not-found' }
      for (let cursor = index; cursor < records.length; cursor += 1) {
        records[cursor].tail = false
        records[cursor].tailDeclared = true
      }
      const text = `${records.map((record) => JSON.stringify(serializeRecord(record))).join('\n')}\n`
      const file = fileOf(sessionId)
      const temp = `${file}.tmp`
      await mkdir(storeDir(), { recursive: true })
      await writeFile(temp, text, 'utf8')
      await rename(temp, file)
      return { ok: true, records }
    })
  } catch (error) {
    return { ok: false, reason: 'io', error }
  }
}

/**
 * One line of the file, from a normalized record.
 * @param record - normalized exchange.
 * @returns the object to serialize.
 */
function serializeRecord(record) {
  const line = {
    v: RECORD_VERSION,
    at: typeof record.at === 'string' ? record.at : '',
    id: typeof record.id === 'string' ? record.id : '',
    q: typeof record.question === 'string' ? record.question : '',
    a: typeof record.answer === 'string' ? record.answer : '',
    error: typeof record.error === 'string' ? record.error : '',
    provider: typeof record.provider === 'string' ? record.provider : '',
    model: typeof record.model === 'string' ? record.model : '',
    effort: typeof record.effort === 'string' ? record.effort : '',
    seq: typeof record.seq === 'number' ? record.seq : 0,
    anchor: typeof record.anchor === 'string' ? record.anchor : '',
  }
  // New-version records carry an explicit boolean; a record read from an older
  // line without `tail` keeps that absence across rewrites, so upgrading never
  // turns a legacy row into an open chain.
  if (record.tailDeclared === true) line.tail = record.tail === true
  else if (record.tail === true) line.tail = true
  // Only the summary is stored — never bytes, never the prompt text. Appendix
  // order is the order the user attached things, so a card can read it back.
  if (Array.isArray(record.attachments) && record.attachments.length > 0) {
    line.attachments = normalizeAttachmentSummary(record.attachments)
  }
  // Superseded answers, oldest first. Optional and bounded: a record written by
  // a version without retry has no such field, and a record retried many times
  // keeps only the newest RECORD_ATTEMPTS_LIMIT of them.
  const attempts = normalizeAttempts(record.attempts)
  if (attempts.length > 0) line.attempts = attempts
  return line
}

/**
 * Keep only well-formed superseded answers, oldest first, at most the cap.
 *
 * The entry shape mirrors the record's own answer fields so a future reader can
 * tell which model produced the answer that was replaced. Empty entries (no text
 * and no error) are dropped: a failed retry never writes a record, so an entry
 * with neither is not a state this store produces.
 * @param raw - anything that claimed to be an attempt list.
 * @returns the normalized attempts.
 */
function normalizeAttempts(raw) {
  if (!Array.isArray(raw)) return []
  const attempts = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const answer = typeof entry.a === 'string' ? entry.a : ''
    const error = typeof entry.error === 'string' ? entry.error : ''
    if (answer === '' && error === '') continue
    attempts.push({
      a: answer,
      error,
      provider: typeof entry.provider === 'string' ? entry.provider : '',
      model: typeof entry.model === 'string' ? entry.model : '',
      effort: typeof entry.effort === 'string' ? entry.effort : '',
    })
  }
  return attempts.slice(-RECORD_ATTEMPTS_LIMIT)
}

/**
 * Validate one parsed line into a record.
 *
 * Rows written before 0.4.22 carry no id; they get a stable synthetic one built
 * from the timestamp and submit sequence, which is also what gets written back
 * the next time the file is rewritten.
 * @param raw - parsed JSON of unknown shape.
 * @returns the record, or undefined when the line carries no question.
 */
function normalizeRecord(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const question = typeof raw.q === 'string' ? raw.q : ''
  if (question === '') return undefined
  const at = typeof raw.at === 'string' ? raw.at : ''
  const seq = typeof raw.seq === 'number' ? raw.seq : 0
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : `at:${at}:${seq}`
  return {
    version: typeof raw.v === 'number' ? raw.v : 0,
    at,
    id,
    question,
    answer: typeof raw.a === 'string' ? raw.a : '',
    error: typeof raw.error === 'string' ? raw.error : '',
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    effort: typeof raw.effort === 'string' ? raw.effort : '',
    seq,
    anchor: typeof raw.anchor === 'string' ? raw.anchor : '',
    tail: raw.tail === true,
    tailDeclared: typeof raw.tail === 'boolean',
    attachments: normalizeAttachmentSummary(raw.attachments),
    attempts: normalizeAttempts(raw.attempts),
  }
}

/**
 * Whether the newest record leaves its segment open.
 *
 * Only an explicit `tail:false` counts. A record written before the field
 * existed has no boundary at all and must not open a chain by itself.
 * @param rows - normalized records, oldest first.
 * @returns true when the next exchange should continue the current segment.
 */
function chainOpen(rows) {
  const last = rows[rows.length - 1]
  return last !== undefined && last.tailDeclared === true && last.tail === false
}
