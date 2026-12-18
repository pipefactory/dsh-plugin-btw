#!/usr/bin/env node
/**
 * E2E: btw card is bound to its session (#64).
 *
 * Drives the real isolated DSH Web GUI through Chrome DevTools Protocol while
 * stubbing only `POST /api/btw.ask` in the page with a controllable SSE stream.
 * Every history/settings/session route still goes to the real isolated host, so
 * visibility, session switching, panels and storage adoption are exercised for
 * real while background streaming and concurrency are deterministic.
 *
 * Prerequisites:
 *   - isolated profile synced: python automation/sync-e2e-profile.py --apply
 *   - `dsh web --no-open --port 3082` with DSH_HOME=.tmp/dshhome-user running
 *   - headless Chrome on CDP port 9334 (E2E_CDP_PORT)
 *   - URL supplied by E2E_URL or E2E_URL_FILE (default .tmp/e2e-url-bind.txt)
 *   - at least two sessions in the isolated profile; for the record-anchor
 *     assertion one of them needs >= 3 stored btw records (history fixture).
 *
 * Usage: node codebase/scripts/e2e-session-binding.mjs
 */
import { existsSync, readFileSync } from 'node:fs'

const cdpPort = process.env.E2E_CDP_PORT ?? '9334'
const urlFile = process.env.E2E_URL_FILE ?? '.tmp/e2e-url-bind.txt'
const appUrl = process.env.E2E_URL
  ?? (existsSync(urlFile) ? readFileSync(urlFile, 'utf8').trim() : '')
if (appUrl === '') {
  console.error('missing E2E_URL / E2E_URL_FILE (' + urlFile + ')')
  process.exit(2)
}

/* ---------------------------------------------------------------- CDP ---- */

async function connect(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((target) => target.type === 'page') ?? targets[0]
  if (!page) throw new Error('no page target on CDP port ' + port)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let seq = 0
  const pending = new Map()
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data)
    if (message.id === undefined) return
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error(message.error.message))
    else waiter.resolve(message.result)
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Page.enable')
  await send('Runtime.enable')
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    }
    return result.result.value
  }
  const waitFor = async (expression, timeout = 30000, interval = 250) => {
    const start = Date.now()
    for (;;) {
      try {
        if (await evaluate(expression)) return true
      } catch {}
      if (Date.now() - start > timeout) throw new Error('waitFor timeout: ' + expression.slice(0, 140))
      await sleep(interval)
    }
  }
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', clickCount: 1, ...extra,
  })
  const click = async (x, y) => {
    await mouse('mouseMoved', x, y, { button: 'none' })
    await mouse('mousePressed', x, y)
    await mouse('mouseReleased', x, y)
  }
  const key = async (name, code, keyCode) => {
    const base = { key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }
  const insertText = (text) => send('Input.insertText', { text })
  return { send, sleep, evaluate, waitFor, click, key, insertText, close: () => ws.close() }
}

/* ------------------------------------------------------------- helpers ---- */

let passed = 0
let failed = 0
const failures = []
const check = (name, condition, detail = '') => {
  if (condition) {
    passed += 1
    console.log('  ok   ' + name + (detail === '' ? '' : '  [' + detail + ']'))
  } else {
    failed += 1
    failures.push(name + (detail === '' ? '' : ' [' + detail + ']'))
    console.error('  FAIL ' + name + (detail === '' ? '' : '  [' + detail + ']'))
  }
}

const c = await connect(cdpPort)

const installTestFetch = () => c.evaluate(`(() => {
  if (window.__btwTest) return 'already'
  const orig = window.fetch.bind(window)
  const enc = new TextEncoder()
  const reqs = []
  const pending = new Map()
  const frame = (obj) => enc.encode('data: ' + JSON.stringify(obj) + '\\n\\n')
  window.__btwTest = { reqs }
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input && input.url) || ''
    const method = String(init.method || (typeof input === 'object' && input && input.method) || 'GET').toUpperCase()
    if (url.includes('/api/btw.ask') && method === 'POST') {
      let body = {}
      try { body = JSON.parse(init.body) } catch {}
      const rec = { sessionId: body.sessionId, question: body.question, retryOf: body.retryOf || '', aborted: false, done: false }
      reqs.push(rec)
      let ctrl = null
      const stream = new ReadableStream({
        start(controller) {
          ctrl = controller
          controller.enqueue(frame({ type: 'model', model: 'e2e-model', provider: 'e2e', effort: '' }))
        },
      })
      const entry = {
        closed: false,
        enqueue(chunk) { if (!entry.closed) ctrl.enqueue(chunk) },
        finish() {
          if (entry.closed) return
          rec.done = true
          try { entry.enqueue(frame({ type: 'done', reason: { kind: 'end_turn' } })) } catch {}
          entry.closed = true
          try { ctrl.close() } catch {}
        },
        abort() {
          rec.aborted = true
          if (entry.closed) return
          entry.closed = true
          try { ctrl.error(new DOMException('Aborted', 'AbortError')) } catch {}
        },
      }
      window.__btwTest.push = (question, text) => {
        const item = pending.get(question)
        if (!item) return false
        try { item.enqueue(frame({ type: 'delta', text })); return true } catch { return false }
      }
      window.__btwTest.finish = (question) => {
        const item = pending.get(question)
        if (!item) return false
        item.finish()
        return true
      }
      pending.set(body.question, entry)
      if (init.signal) {
        if (init.signal.aborted) entry.abort()
        else init.signal.addEventListener('abort', () => entry.abort(), { once: true })
      }
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    return orig(input, init)
  }
  return 'installed'
})()`)

const rows = async () => JSON.parse(await c.evaluate(`JSON.stringify(
  [...document.querySelectorAll('[role="treeitem"][data-row-key^="session:"]')].map((el) => ({
    id: el.getAttribute('data-row-key').slice('session:'.length),
    text: el.innerText.split('\\n')[0],
    selected: el.getAttribute('aria-selected') === 'true',
    rect: el.getBoundingClientRect().toJSON(),
  })))`))

const selectSession = async (id) => {
  const row = (await rows()).find((item) => item.id === id)
  if (!row) throw new Error('session row missing: ' + id)
  await c.click(row.rect.x + Math.max(20, Math.min(70, row.rect.width / 3)), row.rect.y + row.rect.height / 2)
  await c.waitFor(`document.querySelector('[role="treeitem"][data-row-key="session:${id}"]')?.getAttribute('aria-selected') === 'true'`, 8000)
  await c.sleep(700)
}

const cardState = async () => JSON.parse(await c.evaluate(`JSON.stringify((() => {
  const root = document.querySelector('.btw-card')
  if (!root) return null
  const question = root.querySelector('.btw-question')
  const body = root.querySelector('.btw-body')
  const bars = [...root.querySelectorAll('.btw-bar')]
  return {
    text: root.innerText.replace(/\\n+/g, ' | '),
    question: question ? question.innerText.replace(/\\n+/g, ' ').trim() : '',
    answer: body ? body.innerText : '',
    bars: bars.length,
    currentBar: bars.findIndex((bar) => bar.getAttribute('aria-current') === 'true'),
  }
})())`))

const clickByEvaluate = async (expression, label = 'element') => {
  const rect = await c.evaluate(`(() => {
    const el = ${expression}
    if (!el) return null
    el.scrollIntoView?.({ block: 'nearest' })
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  if (rect === null) throw new Error('clickable element not found: ' + label)
  await c.click(rect.x, rect.y)
  await c.sleep(250)
}

const clearComposer = async () => {
  const rect = await c.evaluate(`(() => {
    const el = [...document.querySelectorAll('[contenteditable="true"]')].find((node) => node.getBoundingClientRect().width > 0)
    if (!el) return null
    const box = el.getBoundingClientRect()
    return { x: box.x + box.width - 40, y: box.y + box.height / 2 }
  })()`)
  if (rect === null) throw new Error('visible composer not found')
  await c.click(rect.x, rect.y)
  await c.sleep(200)
  await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 })
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 })
  await c.sleep(120)
  await c.key('Backspace', 'Backspace', 8)
  await c.sleep(300)
}

const ask = async (question) => {
  await clearComposer()
  await c.insertText('/btw ' + question)
  await c.sleep(350)
  await c.key('Enter', 'Enter', 13)
  await c.waitFor(`window.__btwTest.reqs.some((r) => r.question === ${JSON.stringify(question)})`, 6000, 150)
  await c.sleep(350)
}

const reqOf = async (question) => c.evaluate(`JSON.stringify(window.__btwTest.reqs.find((r) => r.question === ${JSON.stringify(question)}) ?? null)`).then(JSON.parse)
const push = (question, text) => c.evaluate(`window.__btwTest.push(${JSON.stringify(question)}, ${JSON.stringify(text)})`)
const finish = (question) => c.evaluate(`window.__btwTest.finish(${JSON.stringify(question)})`)

/* ------------------------------------------------------------- scenario ---- */

console.log('navigate: ' + appUrl.replace(/token=[^&]+/, 'token=…'))
await c.send('Page.navigate', { url: appUrl })
await c.sleep(3000)
await c.waitFor(`[...document.querySelectorAll('[role="treeitem"][data-row-key^="session:"]')].length >= 2`, 40000, 500)
await c.sleep(800)

const initialRows = await rows()
check('at least two session rows are available', initialRows.length >= 2, String(initialRows.length))
check('fresh page starts with no btw card', (await cardState()) === null)
check('test fetch wrapper installed', (await installTestFetch()) === 'installed')

const historyCounts = JSON.parse(await c.evaluate(`(async () => {
  const out = []
  for (const row of [...document.querySelectorAll('[role="treeitem"][data-row-key^="session:"]')]) {
    const id = row.getAttribute('data-row-key').slice('session:'.length)
    let n = 0
    try {
      const response = await fetch('/api/btw.history', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
        body: JSON.stringify({ sessionId: id, before: 0, limit: 50 }),
      })
      const payload = await response.json()
      n = Array.isArray(payload.records) ? payload.records.length : 0
    } catch {}
    out.push({ id, text: row.innerText.split('\\n')[0], n })
  }
  return JSON.stringify(out)
})()`))
const byRecords = [...historyCounts].sort((left, right) => right.n - left.n)
const sessionA = byRecords[0]
const sessionB = byRecords.find((item) => item.id !== sessionA.id)
if (!sessionB) throw new Error('need two distinct sessions for the binding test')
console.log(`sessions: A=${sessionA.id} (${sessionA.n} records), B=${sessionB.id} (${sessionB.n} records)`)

const run = Date.now().toString(36)
const Q = (suffix) => `E2E-${run}-${suffix}`

const A1 = Q('A1')
const B1 = Q('B1')
const A2 = Q('A2')
const A3 = Q('A3')
const A4 = Q('A4')
const A5 = Q('A5')
const A6 = Q('A6')

/* A opens, streams, opens the gear menu. */
await selectSession(sessionA.id)
await ask(A1)
let reqA1 = await reqOf(A1)
check('A ask addressed session A', reqA1 !== null && reqA1.sessionId === sessionA.id)
check('A card visible with own question', (await cardState())?.question.includes(A1) === true)
check('push A delta', (await push(A1, 'ALPHA-1')) === true)
await c.sleep(350)
check('A card painted its delta', (await cardState())?.answer.includes('ALPHA-1') === true)
await clickByEvaluate(`document.querySelector('.btw-gear')`, 'gear button')
await c.sleep(400)
check('gear menu opens in A', (await c.evaluate(`document.querySelectorAll('.btw-menu').length`)) > 0)

/* Switch to B without closing A. */
await selectSession(sessionB.id)
check('B shows no card while A is streaming', (await cardState()) === null)
check('A request survives switching to B', (await reqOf(A1))?.aborted === false)

await ask(B1)
const reqB1 = await reqOf(B1)
check('B ask addressed session B', reqB1 !== null && reqB1.sessionId === sessionB.id)
check('B asking does not abort A', (await reqOf(A1))?.aborted === false)
check('B push', (await push(B1, 'BRAVO-1')) === true)
await c.sleep(350)
let stateB = await cardState()
check('B card shows B question and answer only', stateB !== null && stateB.question.includes(B1) && stateB.answer.includes('BRAVO-1') && !stateB.answer.includes('ALPHA-1'))
check('B stays alive while A streams too', (await reqOf(B1))?.aborted === false)

/* Back to A: card restored, transient menu reset, both requests alive. */
await selectSession(sessionA.id)
await c.sleep(500)
let stateA = await cardState()
check('back on A restores A card/question/answer', stateA !== null && stateA.question.includes(A1) && stateA.answer.includes('ALPHA-1'))
check('gear menu did not travel to/from A', (await c.evaluate(`document.querySelectorAll('.btw-menu').length`)) === 0)
check('both concurrent requests still un-aborted', (await reqOf(A1))?.aborted === false && (await reqOf(B1))?.aborted === false)
check('A push continues after returning', (await push(A1, ' ALPHA-2')) === true)
await c.sleep(350)
check('A painted appended delta', (await cardState())?.answer.includes('ALPHA-1 ALPHA-2') === true)
await finish(A1)
await finish(B1)
await c.waitFor(`window.__btwTest.reqs.find((r) => r.question === ${JSON.stringify(A1)})?.done === true && window.__btwTest.reqs.find((r) => r.question === ${JSON.stringify(B1)})?.done === true`, 4000, 150)
await c.sleep(700)
check('A finished without cancellation', (await reqOf(A1))?.aborted === false)
check('B finished without cancellation', (await reqOf(B1))?.aborted === false)
check('A done card keeps full answer', (await cardState())?.answer.includes('ALPHA-1 ALPHA-2') === true && !(await cardState()).text.includes('正在作答'))

/* Closing B must not close A. */
await selectSession(sessionB.id)
check('B card still there before close', (await cardState())?.question.includes(B1) === true)
await c.key('Escape', 'Escape', 27)
await c.sleep(500)
check('Escape closes B card', (await cardState()) === null)
await selectSession(sessionA.id)
check('closing B left A card open', (await cardState())?.question.includes(A1) === true)

/* Non-conversation panel hides; same-session view keeps. */
await clickByEvaluate(`[...document.querySelectorAll('button')].find((el) => el.getAttribute('aria-label') === '插件')`, 'plugins button')
await c.sleep(1000)
check('card hidden on plugins panel', (await cardState()) === null)
await selectSession(sessionA.id)
await c.sleep(600)
check('card restored on returning to conversation', (await cardState())?.question.includes(A1) === true)
const hasTabs = await c.evaluate(`[...document.querySelectorAll('[role="tab"]')].some((el) => el.innerText.trim() === '轨迹')`)
if (hasTabs) {
  await clickByEvaluate(`[...document.querySelectorAll('[role="tab"]')].find((el) => el.innerText.trim() === '轨迹')`, 'trajectory tab')
  await c.sleep(600)
  check('same-session Trajectory view keeps card visible', (await cardState())?.question.includes(A1) === true)
  await clickByEvaluate(`[...document.querySelectorAll('[role="tab"]')].find((el) => el.innerText.trim() === '对话')`, 'chat tab')
  await c.sleep(600)
  check('returning to Chat keeps card visible', (await cardState())?.question.includes(A1) === true)
} else {
  console.log('  skip same-session view tabs (host did not render the Trajectory tab)')
}

/* Newest mode: background answer while away becomes the newest on return. */
await ask(A2)
check('A2 streaming opened newest', (await cardState())?.question.includes(A2) === true)
await selectSession(sessionB.id)
check('no card in B during A2 stream', (await cardState()) === null)
check('push A2 while away', (await push(A2, 'AWAY-ANSWER')) === true)
await finish(A2)
await c.waitFor(`window.__btwTest.reqs.find((r) => r.question === ${JSON.stringify(A2)})?.done === true`, 4000, 150)
await c.sleep(500)
const bodyOnB = await c.evaluate('document.body.innerText')
check('B shows no A2 content or toast while away', !bodyOnB.includes(A2) && !bodyOnB.includes('AWAY-ANSWER'))
check('A2 not aborted while away', (await reqOf(A2))?.aborted === false)
await selectSession(sessionA.id)
await c.sleep(600)
stateA = await cardState()
check('newest-mode card follows background answer on return', stateA !== null && stateA.question.includes(A2) && stateA.answer.includes('AWAY-ANSWER'))

/* Record mode: an older stored record stays anchored by id while a new answer arrives. */
if (sessionA.n >= 3) {
  await ask(A3)
  check('A3 opened newest for anchor test', (await cardState())?.question.includes(A3) === true)
  const barCount = (await cardState())?.bars ?? 0
  check('strip has stored records plus pending asks', barCount >= 3, 'bars=' + barCount)
  await clickByEvaluate(`document.querySelectorAll('.btw-bar')[1]`, 'older bar')
  await c.sleep(500)
  const pinned = await cardState()
  check('clicking an older bar jumps to a stored record', pinned !== null && !pinned.question.includes(A3) && pinned.question !== '' && pinned.currentBar !== 0)
  await selectSession(sessionB.id)
  check('push A3 while away from pinned record', (await push(A3, 'A3-AWAY')) === true)
  await finish(A3)
  await c.waitFor(`window.__btwTest.reqs.find((r) => r.question === ${JSON.stringify(A3)})?.done === true`, 4000, 150)
  await c.sleep(600)
  check('card absent in B during anchor background finish', (await cardState()) === null)
  await selectSession(sessionA.id)
  await c.sleep(700)
  const stillPinned = await cardState()
  check('pinned old record survived background answer (same question)', stillPinned !== null && stillPinned.question === pinned.question)
  check('pinned old record survived background answer (same answer)', stillPinned !== null && stillPinned.answer === pinned.answer)
  check('pinned view did not jump to A3 answer', stillPinned !== null && !stillPinned.text.includes('A3-AWAY') && !stillPinned.question.includes(A3))
  const lastBarRect = await c.evaluate(`(() => { const bars = document.querySelectorAll('.btw-bar'); const el = bars[bars.length - 1]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  if (lastBarRect) await c.click(lastBarRect.x, lastBarRect.y)
  await c.sleep(500)
  const newest = await cardState()
  check('newest bar shows background-finished A3 with full answer', newest !== null && newest.question.includes(A3) && newest.answer.includes('A3-AWAY'))
} else {
  console.log('  skip record-anchor assertion: session A has ' + sessionA.n + ' stored records (<3); seed history records in the isolated profile to enable it')
}

/* Closing hides but does not abort; background finish does not reopen. */
await ask(A4)
check('A4 starts open', (await cardState())?.question.includes(A4) === true)
await clickByEvaluate(`[...document.querySelectorAll('.btw-foot button')].find((el) => el.innerText.includes('关闭'))`, 'close button')
await c.sleep(400)
check('close button hides A4 card', (await cardState()) === null)
check('closing card did not abort A4', (await reqOf(A4))?.aborted === false)
check('push A4 while closed', (await push(A4, 'CLOSED-OK')) === true)
await finish(A4)
await c.waitFor(`window.__btwTest.reqs.find((r) => r.question === ${JSON.stringify(A4)})?.done === true`, 4000, 150)
await c.sleep(600)
check('closed card stays closed after background completion', (await cardState()) === null)
await clearComposer()
await c.insertText('/btw ')
await c.sleep(350)
await c.key('Enter', 'Enter', 13)
await c.sleep(900)
const reopened = await cardState()
check('bare /btw reopens closed card on newest exchange', reopened !== null && reopened.question.includes(A4))
check('reopened card shows background answer', reopened !== null && reopened.answer.includes('CLOSED-OK'))

/* Same-session supersede aborts only the old request of that session. */
await ask(A5)
check('A5 registered', (await reqOf(A5)) !== null)
await ask(A6)
await c.sleep(300)
check('same-session new ask aborts previous A5', (await reqOf(A5))?.aborted === true)
check('same-session new ask A6 stays alive', (await reqOf(A6))?.aborted === false)
check('other session B request stayed alive throughout', (await reqOf(B1))?.aborted === false)
check('push A6', (await push(A6, 'SIX')) === true)
await finish(A6)
await c.waitFor(`window.__btwTest.reqs.find((r) => r.question === ${JSON.stringify(A6)})?.done === true`, 4000, 150)
await c.sleep(700)
check('A6 card shows its own answer after supersede', (await cardState())?.question.includes(A6) === true && (await cardState())?.answer.includes('SIX') === true)
check('A4 request was not aborted by A5/A6', (await reqOf(A4))?.aborted === false)
check('A2 and A3 requests also stayed un-aborted', (await reqOf(A2))?.aborted === false && (await reqOf(A3))?.aborted === false)

/* Refresh clears transient card state; history still exists in the store. */
await c.send('Page.reload', { ignoreCache: false })
await c.sleep(2500)
await c.waitFor(`[...document.querySelectorAll('[role="treeitem"][data-row-key^="session:"]')].length >= 2`, 40000, 500)
await c.sleep(1200)
check('reload does not auto-reopen the btw card', (await cardState()) === null)

console.log('\nsummary: ' + passed + ' passed, ' + failed + ' failed')
if (failed > 0) {
  console.error('failures:\n  - ' + failures.join('\n  - '))
  c.close()
  process.exit(1)
}
c.close()
