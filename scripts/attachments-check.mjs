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

// ------------------------------------------------------- record round trip

const home = await mkdtemp(join(tmpdir(), 'btw-attach-check-'))
process.env.DSH_HOME = home
const { appendRecord, readPage, setTail } = await import('../lib/store.js')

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

await rm(home, { recursive: true, force: true })

console.log(`attachments-check: ${checks} checks passed`)
