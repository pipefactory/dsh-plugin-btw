/**
 * Checks for the attachment rules, runnable without a DSH host.
 *
 *   node codebase/scripts/attachments-check.mjs
 *
 * The rules themselves live in `lib/attachments.js` and are pure; the record
 * round trip at the end exercises `lib/store.js` against a throwaway `DSH_HOME`,
 * which is the only way to prove "an attachment summary survives `setTail`'s
 * whole-file rewrite" without opening a Session.
 *
 * Not part of the published package (`package.json` `files` does not list it).
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ATTACHMENT_LIMITS,
  classifyFile,
  decodeUtf8,
  extensionOf,
  formatAttachmentBundle,
  formatBytes,
  imageTokens,
  looksBinary,
  normalizeAttachmentSummary,
  replayRefOf,
} from '../lib/attachments.js'

let checks = 0
const check = (label, body) => {
  body()
  checks += 1
}

// ---------------------------------------------------------------- extensions

check('extensionOf', () => {
  assert.equal(extensionOf('notes.txt'), 'txt')
  assert.equal(extensionOf('a/b/c.MD'), 'md')
  assert.equal(extensionOf('D:\\tmp\\x.jsonl'), 'jsonl')
  assert.equal(extensionOf('Makefile'), '')
  assert.equal(extensionOf('.gitignore'), '')
  assert.equal(extensionOf(7), '')
})

check('classifyFile', () => {
  assert.equal(classifyFile('notes.txt'), 'text')
  assert.equal(classifyFile('report.PDF'), 'binary')
  assert.equal(classifyFile('archive.tar.gz'), 'binary')
  assert.equal(classifyFile('mystery.weird'), 'unknown')
  assert.equal(classifyFile('LICENSE'), 'unknown')
})

// -------------------------------------------------------------------- bytes

check('looksBinary', () => {
  assert.equal(looksBinary(new TextEncoder().encode('hello')), false)
  assert.equal(looksBinary(new Uint8Array([0x68, 0x00, 0x69])), true)
  assert.equal(looksBinary(new Uint8Array([0x68, 0x69, 0x00])), true)
  assert.equal(looksBinary('nope'), false)
})

check('decodeUtf8 accepts UTF-8', () => {
  const result = decodeUtf8(new TextEncoder().encode('中文 SENTINEL-9F2A\n第二行'))
  assert.equal(result.ok, true)
  assert.match(result.text, /SENTINEL-9F2A/)
})

check('decodeUtf8 refuses invalid bytes and NUL', () => {
  assert.equal(decodeUtf8(new Uint8Array([0xff, 0xfe, 0x00])).ok, false)
  assert.equal(decodeUtf8(new Uint8Array([0x41, 0x00, 0x42])).ok, false)
  assert.equal(decodeUtf8(new Uint8Array([0xc3])).ok, false)
})

// ------------------------------------------------------------------ rendering

check('formatAttachmentBundle', () => {
  assert.equal(formatAttachmentBundle([]), '')
  const text = formatAttachmentBundle([{ name: 'notes.txt', bytes: 12, text: 'SENTINEL-9F2A' }])
  assert.match(text, /^以下是用户随本次提问附上的文本材料/)
  assert.match(text, /【附件 1：notes\.txt（12 B，UTF-8 文本）】/)
  assert.match(text, /SENTINEL-9F2A/)
  assert.match(text, /【附件 1 结束】/)

  const two = formatAttachmentBundle([
    { name: 'a.txt', bytes: 1, text: 'A' },
    { name: 'b.md', bytes: 1, text: 'B' },
  ])
  assert.match(two, /【附件 2：b\.md/)
})

check('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(820), '820 B')
  assert.equal(formatBytes(1024), '1.0 KB')
  assert.equal(formatBytes(8 * 1024 * 1024), '8.0 MB')
})

// ------------------------------------------------------------------- tokens

check('imageTokens', () => {
  assert.equal(imageTokens({ width: 1000, height: 1000 }), Math.ceil(1_000_000 / 750))
  assert.equal(imageTokens({ width: 1, height: 1 }), 1)
  assert.equal(imageTokens({ width: 8000, height: 8000 }), ATTACHMENT_LIMITS.imageTokenCeiling)
  assert.equal(imageTokens({}), ATTACHMENT_LIMITS.imageTokenFallback)
  assert.equal(imageTokens(undefined), ATTACHMENT_LIMITS.imageTokenFallback)
})

// ------------------------------------------------------------------ summary

check('normalizeAttachmentSummary keeps only known shapes', () => {
  const summary = normalizeAttachmentSummary([
    { kind: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 84213, width: 1280, height: 720, data: 'AAAA' },
    { kind: 'file', name: 'notes.txt', bytes: 1229, width: 10, extra: true },
    { kind: 'video', name: 'clip.mp4' },
    null,
    'nope',
  ])
  assert.deepEqual(summary, [
    { kind: 'image', name: 'shot.png', bytes: 84213, mediaType: 'image/png', width: 1280, height: 720 },
    { kind: 'file', name: 'notes.txt', bytes: 1229 },
  ])
  assert.deepEqual(normalizeAttachmentSummary(undefined), [])
  assert.deepEqual(normalizeAttachmentSummary([{ kind: 'file' }]), [{ kind: 'file', name: '文件', bytes: 0 }])
})

check('normalizeAttachmentSummary keeps durable attachment ids', () => {
  const summary = normalizeAttachmentSummary([
    { kind: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 12, width: 4, height: 3, attachmentId: 'img-1' },
    { kind: 'file', name: 'notes.txt', bytes: 3, attachmentId: 'file-1' },
    { kind: 'file', name: 'old.txt', bytes: 1 },
  ])
  assert.equal(summary[0].attachmentId, 'img-1')
  assert.equal(summary[1].attachmentId, 'file-1')
  assert.equal(summary[2].attachmentId, undefined)
})

check('replayRefOf rebuilds durable refs and refuses legacy rows', () => {
  assert.deepEqual(
    replayRefOf({ kind: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 12, width: 4, height: 3, attachmentId: 'img-1' }),
    { kind: 'image', ref: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 12, width: 4, height: 3, name: 'shot.png' } },
  )
  assert.deepEqual(
    replayRefOf({ kind: 'file', name: 'notes.txt', bytes: 3, attachmentId: 'file-1' }),
    { kind: 'file', ref: { attachmentId: 'file-1', name: 'notes.txt', bytes: 3 } },
  )
  assert.equal(replayRefOf({ kind: 'file', name: 'notes.txt', bytes: 3 }), undefined)
  assert.equal(replayRefOf({ kind: 'image', mediaType: 'image/png', bytes: 12, width: 0, height: 0, attachmentId: 'img-1' }), undefined)
})

// ------------------------------------------------------- record round trip

const home = await mkdtemp(join(tmpdir(), 'btw-attach-check-'))
process.env.DSH_HOME = home
const { appendRecord, findRecord, readPage, replaceRecord, setTail, RECORD_ATTEMPTS_LIMIT } = await import('../lib/store.js')

const sessionId = 'session-attachment-check'
const summary = [
  { kind: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 84213, width: 1280, height: 720 },
  { kind: 'file', name: 'notes.txt', bytes: 1229 },
]

assert.equal(await appendRecord(sessionId, {
  at: '2026-11-30T00:00:00.000Z',
  question: '看图',
  answer: '看到了',
  error: '',
  provider: 'p',
  model: 'm',
  effort: '',
  seq: 1,
  anchor: 'x',
  attachments: summary,
}), true)

const page = await readPage(sessionId, {})
assert.equal(page.records.length, 1)
assert.deepEqual(page.records[0].attachments, summary)
checks += 1

const recordId = page.records[0].id
assert.equal(await setTail(sessionId, recordId, true), true)
const rewritten = await readPage(sessionId, {})
assert.equal(rewritten.records[0].tail, true)
assert.deepEqual(rewritten.records[0].attachments, summary)
checks += 1

await appendRecord(sessionId, {
  at: '2026-11-30T00:00:01.000Z',
  question: '纯文本',
  answer: '好',
  error: '',
  provider: 'p',
  model: 'm',
  effort: '',
  seq: 2,
  anchor: 'y',
})
const legacy = await readPage(sessionId, {})
assert.deepEqual(legacy.records[1].attachments, [])
checks += 1

// ---------------------------------------------------- auto tail (issue #44)

// A record can be born as a segment end; the omitted flag keeps the old shape.
assert.equal(legacy.records[1].tail, false)
checks += 1

const autoTailSession = 'session-auto-tail-check'
assert.equal(await appendRecord(autoTailSession, {
  at: '2026-12-10T00:00:00.000Z',
  question: '默认段尾',
  answer: '收到',
  error: '',
  provider: 'p',
  model: 'm',
  effort: '',
  seq: 1,
  anchor: 'at',
  tail: true,
}), true)
const bornTailed = await readPage(autoTailSession, {})
assert.equal(bornTailed.records[0].tail, true)
checks += 1

// A failure can close a segment too: the boundary describes the question, not
// whether the answer arrived.
assert.equal(await appendRecord(autoTailSession, {
  at: '2026-12-10T00:00:01.000Z',
  question: '失败的提问',
  answer: '',
  error: 'btw: boom',
  provider: 'p',
  model: 'm',
  effort: '',
  seq: 2,
  anchor: 'af',
  tail: true,
}), true)
const withFailure = await readPage(autoTailSession, {})
assert.equal(withFailure.records[1].tail, true)
checks += 1

// A retry rewrites the answer in place and must not drop the boundary.
const autoTailId = bornTailed.records[0].id
assert.equal((await replaceRecord(autoTailSession, autoTailId, {
  answer: '第二版', error: '', provider: 'p', model: 'm', effort: '', seq: 3, anchor: 'a2',
})).ok, true)
assert.equal((await readPage(autoTailSession, {})).records[0].tail, true)
checks += 1

// ------------------------------------------------- retry: attempts + replay ids

const retrySession = 'session-retry-check'
const retrySummary = [
  { kind: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 100, width: 10, height: 8, attachmentId: 'img-1' },
  { kind: 'file', name: 'notes.txt', bytes: 12, attachmentId: 'file-1' },
]
assert.equal(await appendRecord(retrySession, {
  at: '2026-12-02T00:00:00.000Z',
  question: '重试我',
  answer: '第一版',
  error: '',
  provider: 'p1',
  model: 'm1',
  effort: 'high',
  seq: 1,
  anchor: 'a1',
  attachments: retrySummary,
}), true)
const retryId = (await readPage(retrySession, {})).records[0].id
assert.deepEqual((await readPage(retrySession, {})).records[0].attempts, [])
assert.deepEqual((await readPage(retrySession, {})).records[0].attachments, retrySummary)
checks += 1

assert.equal((await replaceRecord(retrySession, retryId, {
  answer: '第二版', error: '', provider: 'p2', model: 'm2', effort: 'low', seq: 2, anchor: 'a2',
})).ok, true)
let current = (await readPage(retrySession, {})).records[0]
assert.equal(current.answer, '第二版')
assert.equal(current.error, '')
assert.equal(current.provider, 'p2')
assert.equal(current.model, 'm2')
assert.equal(current.effort, 'low')
assert.equal(current.at, '2026-12-02T00:00:00.000Z')
assert.equal(current.question, '重试我')
assert.deepEqual(current.attachments, retrySummary)
assert.deepEqual(current.attempts, [{ a: '第一版', error: '', provider: 'p1', model: 'm1', effort: 'high' }])
checks += 1

// The cap keeps the newest five superseded answers.
for (let index = 0; index < 7; index += 1) {
  await replaceRecord(retrySession, retryId, {
    answer: `v${index}`, error: '', provider: 'p', model: 'm', effort: '', seq: 3 + index, anchor: `a${index}`,
  })
}
current = (await readPage(retrySession, {})).records[0]
assert.equal(current.answer, 'v6')
assert.equal(current.attempts.length, RECORD_ATTEMPTS_LIMIT)
assert.deepEqual(current.attempts.map((attempt) => attempt.a), ['v1', 'v2', 'v3', 'v4', 'v5'])
checks += 1

// A tail rewrite keeps both the attempts and the durable attachment ids.
assert.equal(await setTail(retrySession, retryId, true), true)
current = (await readPage(retrySession, {})).records[0]
assert.equal(current.tail, true)
assert.equal(current.attempts.length, RECORD_ATTEMPTS_LIMIT)
assert.deepEqual(current.attachments, retrySummary)
checks += 1

// findRecord is the lookup the retry route uses.
assert.equal((await findRecord(retrySession, retryId)).answer, 'v6')
assert.equal(await findRecord(retrySession, 'no-such-record'), undefined)
checks += 1

// Replacing a failed record keeps the failure as its first attempt.
const failedSession = 'session-retry-failed'
assert.equal(await appendRecord(failedSession, {
  at: '2026-12-02T00:00:02.000Z', question: '失败重试', answer: '', error: 'btw: boom',
  provider: 'p', model: 'm', effort: '', seq: 1, anchor: 'z',
}), true)
const failedId = (await readPage(failedSession, {})).records[0].id
assert.equal((await replaceRecord(failedSession, failedId, {
  answer: '修好了', error: '', provider: 'p', model: 'm', effort: '', seq: 2, anchor: 'z2',
})).ok, true)
const fixed = (await readPage(failedSession, {})).records[0]
assert.equal(fixed.answer, '修好了')
assert.equal(fixed.error, '')
assert.deepEqual(fixed.attempts, [{ a: '', error: 'btw: boom', provider: 'p', model: 'm', effort: '' }])
checks += 1

await rm(home, { recursive: true, force: true })

console.log(`attachments-check: ${checks} checks passed`)
