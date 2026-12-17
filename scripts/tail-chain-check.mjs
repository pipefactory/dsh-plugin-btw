/**
 * Checks for the segment-tail chain rules, runnable without a DSH host.
 *
 *   node codebase/scripts/tail-chain-check.mjs
 *
 * Exercises `lib/store.js` against a throwaway `DSH_HOME`: new records carry
 * an explicit boolean `tail`, a chain opened by an explicit `tail:false` is
 * inherited by the next record, `openFollowUp` clears the picked record and
 * everything after it, and legacy rows without a `tail` field keep that
 * absence across rewrites and never open a chain by themselves.
 *
 * Not part of the published package (`package.json` `files` does not list it).
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'btw-tail-check-'))
process.env.DSH_HOME = home

const {
  appendRecord,
  openFollowUp,
  readPage,
  readRecords,
  replaceRecord,
  setTail,
  storeDir,
} = await import('../lib/store.js')

let checks = 0
const check = async (label, body) => {
  try {
    await body()
    checks += 1
  } catch (error) {
    console.error(`✗ ${label}`)
    throw error
  }
}

const rec = (question, extra = {}) => ({
  at: '2026-12-18T00:00:00.000Z',
  question,
  answer: `answer-${question}`,
  error: '',
  provider: 'p',
  model: 'm',
  effort: '',
  seq: 1,
  anchor: 'a',
  ...extra,
})

const fileOf = (sessionId) => join(storeDir(), `${sessionId}.jsonl`)
const rawRows = async (sessionId) => (await readFile(fileOf(sessionId), 'utf8'))
  .split('\n')
  .filter((line) => line.trim() !== '')
  .map((line) => JSON.parse(line))
const tails = async (sessionId) => (await rawRows(sessionId)).map((row) => row.tail)

await check('first record on an empty session is an explicit tail=true', async () => {
  const sessionId = 'tail-empty'
  assert.equal(await appendRecord(sessionId, rec('q1')), true)
  const rows = await rawRows(sessionId)
  assert.equal(rows.length, 1)
  assert.equal(Object.hasOwn(rows[0], 'tail'), true)
  assert.equal(rows[0].tail, true)
  const page = await readPage(sessionId, {})
  assert.equal(page.records[0].tail, true)
})

await check('manual setTail(false) opens the chain and new records inherit tail=false', async () => {
  const sessionId = 'tail-manual-open'
  await appendRecord(sessionId, rec('q1'))
  const first = (await readRecords(sessionId))[0]
  assert.equal(await setTail(sessionId, first.id, false), true)
  assert.deepEqual(await tails(sessionId), [false])
  await appendRecord(sessionId, rec('q2'))
  assert.deepEqual(await tails(sessionId), [false, false])
  // Marking the newest as a tail closes the chain: the next record is
  // independent and carries its own explicit boundary again.
  const second = (await readRecords(sessionId))[1]
  assert.equal(await setTail(sessionId, second.id, true), true)
  await appendRecord(sessionId, rec('q3'))
  assert.deepEqual(await tails(sessionId), [false, true, true])
})

await check('openFollowUp clears the target and everything after it, leaving earlier records alone', async () => {
  const sessionId = 'tail-open-followup'
  await appendRecord(sessionId, rec('q1'))
  await appendRecord(sessionId, rec('q2'))
  await appendRecord(sessionId, rec('q3'))
  assert.deepEqual(await tails(sessionId), [true, true, true])
  const rows = await readRecords(sessionId)
  const opened = await openFollowUp(sessionId, rows[1].id)
  assert.equal(opened.ok, true)
  assert.deepEqual(opened.records.map((record) => record.tail), [true, false, false])
  assert.deepEqual(await tails(sessionId), [true, false, false])
  for (const row of await rawRows(sessionId)) assert.equal(typeof row.tail, 'boolean')
  assert.equal((await readPage(sessionId, {})).records[0].tail, true)
  // The next new record continues the opened chain.
  await appendRecord(sessionId, rec('q4'))
  assert.deepEqual(await tails(sessionId), [true, false, false, false])
})

await check('openFollowUp from the newest record only unmarks it; unknown id leaves the file untouched', async () => {
  const sessionId = 'tail-open-last'
  await appendRecord(sessionId, rec('q1'))
  await appendRecord(sessionId, rec('q2'))
  const rows = await readRecords(sessionId)
  const opened = await openFollowUp(sessionId, rows[1].id)
  assert.equal(opened.ok, true)
  assert.deepEqual(await tails(sessionId), [true, false])
  const before = await readFile(fileOf(sessionId), 'utf8')
  const missing = await openFollowUp(sessionId, 'no-such-id')
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'not-found')
  assert.equal(await readFile(fileOf(sessionId), 'utf8'), before)
})

await check('legacy rows without tail keep that absence and never open a chain by themselves', async () => {
  const sessionId = 'tail-legacy'
  await mkdir(storeDir(), { recursive: true })
  const base = {
    v: 1,
    at: '2026-12-01T00:00:00.000Z',
    error: '',
    provider: '',
    model: '',
    effort: '',
    seq: 1,
    anchor: '',
  }
  const legacy = [
    { ...base, id: 'legacy-1', q: 'old-1', a: 'a1' },
    { ...base, id: 'legacy-2', q: 'old-2', a: 'a2', seq: 2, at: '2026-12-01T00:00:01.000Z' },
  ]
  await writeFile(fileOf(sessionId), `${legacy.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
  const parsed = await readRecords(sessionId)
  assert.equal(parsed[1].tail, false)
  assert.equal(parsed[1].tailDeclared, false)
  // Rewriting the file for another edit leaves the legacy row's shape alone.
  assert.equal(await setTail(sessionId, 'legacy-2', true), true)
  let rows = await rawRows(sessionId)
  assert.equal(Object.hasOwn(rows[0], 'tail'), false)
  assert.equal(rows[1].tail, true)
  // Closed chain: the next record closes its own segment explicitly.
  await appendRecord(sessionId, rec('new-1'))
  rows = await rawRows(sessionId)
  assert.equal(Object.hasOwn(rows[0], 'tail'), false)
  assert.equal(rows[2].tail, true)
  // Manual unmark on the newest record opens the chain for the next record.
  const newest = (await readRecords(sessionId))[2]
  assert.equal(await setTail(sessionId, newest.id, false), true)
  await appendRecord(sessionId, rec('new-2'))
  rows = await rawRows(sessionId)
  assert.equal(Object.hasOwn(rows[0], 'tail'), false)
  assert.equal(rows[2].tail, false)
  assert.equal(rows[3].tail, false)
  // Explicitly marking a legacy row now writes the boolean.
  assert.equal(await setTail(sessionId, 'legacy-1', true), true)
  rows = await rawRows(sessionId)
  assert.equal(rows[0].tail, true)
})

await check('a legacy record as the newest keeps the next new record independent', async () => {
  const sessionId = 'tail-legacy-newest'
  await mkdir(storeDir(), { recursive: true })
  const legacy = {
    v: 1,
    at: '2026-12-01T00:00:00.000Z',
    id: 'legacy-only',
    q: 'old',
    a: 'old answer',
    error: '',
    provider: '',
    model: '',
    effort: '',
    seq: 1,
    anchor: '',
  }
  await writeFile(fileOf(sessionId), `${JSON.stringify(legacy)}\n`, 'utf8')
  await appendRecord(sessionId, rec('new-1'))
  const rows = await rawRows(sessionId)
  assert.equal(Object.hasOwn(rows[0], 'tail'), false)
  assert.equal(rows[1].tail, true)
})

await check('retry (replaceRecord) keeps the tail flag', async () => {
  const sessionId = 'tail-retry'
  await appendRecord(sessionId, rec('q1'))
  await appendRecord(sessionId, rec('q2'))
  const rows = await readRecords(sessionId)
  const opened = await openFollowUp(sessionId, rows[1].id)
  assert.equal(opened.ok, true)
  const replaced = await replaceRecord(sessionId, rows[1].id, {
    answer: 'redo',
    error: '',
    provider: 'p',
    model: 'm',
    effort: '',
    seq: 2,
    anchor: 'a',
  })
  assert.equal(replaced.ok, true)
  assert.equal((await readRecords(sessionId))[1].tail, false)
  assert.deepEqual(await tails(sessionId), [true, false])
})

await check('an explicit record.tail still forces the boundary', async () => {
  const sessionId = 'tail-forced'
  await appendRecord(sessionId, rec('q1'))
  const first = (await readRecords(sessionId))[0]
  await setTail(sessionId, first.id, false)
  await appendRecord(sessionId, rec('q2', { tail: true }))
  assert.deepEqual(await tails(sessionId), [false, true])
  await appendRecord(sessionId, rec('q3'))
  assert.deepEqual(await tails(sessionId), [false, true, true])
})

await check('legacy split lines still mark the previous record as a tail', async () => {
  const sessionId = 'tail-legacy-split'
  await mkdir(storeDir(), { recursive: true })
  const base = {
    v: 1,
    at: '2026-12-01T00:00:00.000Z',
    id: 'l1',
    q: 'old',
    a: 'a',
    error: '',
    provider: '',
    model: '',
    effort: '',
    seq: 1,
    anchor: '',
  }
  const second = { ...base, id: 'l2', q: 'old2', at: '2026-12-01T00:00:01.000Z' }
  await writeFile(
    fileOf(sessionId),
    `${JSON.stringify(base)}\n{"kind":"split"}\n${JSON.stringify(second)}\n`,
    'utf8',
  )
  const rows = await readRecords(sessionId)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].tail, true)
  await setTail(sessionId, 'l1', true)
  const raw = await rawRows(sessionId)
  assert.equal(raw[0].tail, true)
  assert.equal(Object.hasOwn(raw[1], 'tail'), false)
})

await rm(home, { recursive: true, force: true })

console.log(`tail-chain-check: ${checks} checks passed`)
