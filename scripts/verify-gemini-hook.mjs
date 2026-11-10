import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import { verificationModule } from './load-verification-module.mjs'

const id = 'aaaaaaaaaaaaaaaa', origin = 'https://gemini.google.com'
const source = `${origin}/app/${id}`, endpoint = `${origin}/_/BardChatUi/data/batchexecute?rpcids=hNvQHb`
const wire = payload => { const line = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(payload)]]); return ")]}'\n\n" + (line.length + 2) + '\n' + line + '\n\n' }
const turn = (answer = 'Synthetic answer') => [[`c_${id}`, 'r_aaaaaaaa'], [], [['']], [[['rc_aaaaaaaa', [answer]]], null, null, 'rc_aaaaaaaa']]
const body = wire([[turn('x'.repeat(32701) + '🧪 中文')], null])
const tick = () => new Promise(resolve => setTimeout(resolve, 5))
const helpers = verificationModule('src/adapters/gemini/hook-capture.ts')
assert.equal(helpers.inspectGeminiHookResponse(body, id).nodeCount, 2, 'Empty questions are legitimate auxiliary Hook responses')
assert.throws(() => helpers.inspectGeminiHookResponse(body, 'bbbbbbbbbbbbbbbb'))
assert.throws(() => helpers.inspectGeminiHookResponse(body.slice(0, -3), id))

function pageHarness({ deferred = false } = {}) {
  const packets = [], calls = [], timers = new Map(), intervals = new Map(), events = new Map()
  const location = { origin, pathname: `/app/${id}`, href: source }
  let serial = 0, resolve
  const nativeFetch = (...args) => {
    const response = new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8' } })
    const promise = deferred ? new Promise(done => { resolve = () => done(response) }) : Promise.resolve(response)
    calls.push({ args, promise }); return promise
  }
  class XHR extends EventTarget {
    status = 200; responseType = ''; responseText = body
    open(...args) { this.opened = args; this.responseURL = new URL(args[1], source).href }
    send(...args) { this.sent = args }
    getResponseHeader(name) { assert.equal(name, 'content-type'); return 'text/plain; charset=utf-8' }
  }
  const originalOpen = XHR.prototype.open, originalSend = XHR.prototype.send
  const window = { postMessage: (packet, target) => { assert.equal(target, origin); packets.push(structuredClone(packet)) },
    addEventListener: (type, callback) => events.set(type, callback), removeEventListener: type => events.delete(type) }
  const module = verificationModule('src/adapters/gemini/network-hook.ts', { window, location, fetch: nativeFetch, Request, Response, XMLHttpRequest: XHR,
    setTimeout: callback => { timers.set(++serial, callback); return serial }, clearTimeout: key => timers.delete(key),
    setInterval: callback => { intervals.set(++serial, callback); return serial }, clearInterval: key => intervals.delete(key) })
  const context = module.installGeminiHook.constructor('return globalThis')()
  return { context, location, packets, calls, XHR, timers, intervals, events, nativeFetch, originalOpen, originalSend,
    resolve: () => resolve(), install: () => module.installGeminiHook('job', id),
    stop: (seal = false) => { const control = context.__AI_CHAT_MEMORY_TARGET_HOOK__; return seal ? control.seal() : control.stop() } }
}
let page = pageHarness()
assert.equal(page.context.fetch, page.nativeFetch)
assert.equal(page.install(), true); assert.equal(page.install(), false)
const options = { method: 'POST', get body() { assert.fail('Hook must never read request body') }, get headers() { assert.fail('Hook must never read request headers') } }
const promise = page.context.fetch(endpoint, options)
assert.equal(promise, page.calls[0].promise)
assert.equal(await (await promise).text(), body)
for (let round = 0; round < 100 && !page.packets.some(packet => packet.kind === 'end'); round++) await tick()
assert.equal(page.packets.filter(packet => packet.kind === 'chunk').map(packet => packet.text).join(''), body)
assert.equal(page.packets.at(-1).bytes, new TextEncoder().encode(body).byteLength)
assert.equal(page.packets.filter(packet => packet.kind === 'chunk').reduce((sum, packet) => sum + new TextEncoder().encode(packet.text).byteLength, 0), page.packets.at(-1).bytes)
const accepted = page.packets.length
for (const url of [endpoint.replace('hNvQHb', 'other'), endpoint + '&rpcids=other', endpoint.replace(origin, origin + '.invalid'), endpoint.replace('hNvQHb', 'hNvQHb,other')]) await page.context.fetch(url, options)
await page.context.fetch(endpoint)
await tick()
assert.equal(page.packets.length, accepted, 'Only exact history POSTs are observed')
const xhr = new page.XHR()
xhr.open('POST', endpoint, true); xhr.send('ignored')
xhr.dispatchEvent(new Event('progress'))
xhr.status = 0; xhr.responseText = ''
xhr.dispatchEvent(new Event('loadend'))
assert.equal(page.packets.at(-1).kind, 'end', 'A native abort may clear responseText; keep only the earlier bounded 200 prefix')
helpers.inspectGeminiHookResponse(page.packets.filter(packet => packet.requestId===2&&packet.kind==='chunk').map(packet=>packet.text).join(''),id)
page.stop()
assert.equal(page.context.fetch, page.nativeFetch)
assert.equal(page.XHR.prototype.open, page.originalOpen)
assert.equal(page.XHR.prototype.send, page.originalSend)

page = pageHarness()
page.install()
const buffered = new page.XHR()
buffered.open('POST', endpoint); buffered.send(); buffered.dispatchEvent(new Event('progress'))
buffered.status = 0
buffered.dispatchEvent(new Event('loadend'))
assert.equal(page.packets.at(-1).kind, 'end', 'Complete buffered prefixes survive a native abort; framing still checked in the worker')
assert.equal(page.stop(true).stopped, true)
assert.equal(page.timers.size + page.intervals.size + page.events.size, 0)
for (const cause of ['route', 'account', 'pagehide', 'expiry', 'cancel']) {
  page = pageHarness({ deferred: true }); page.install()
  const pending = page.context.fetch(new Request(endpoint, { method: 'POST' }))
  assert.equal(page.stop(true).stopped, false)
  if (cause === 'route') { page.location.href = source + '-other'; [...page.intervals.values()][0]() }
  else if (cause === 'account') { page.location.href = source + '?authuser=1'; [...page.intervals.values()][0]() }
  else if (cause === 'pagehide') page.events.get('pagehide')()
  else if (cause === 'expiry') [...page.timers.values()][0]()
  else page.stop()
  const count = page.packets.length
  page.resolve(); await (await pending).text(); await tick()
  assert.equal(page.packets.length, count)
  assert.equal(page.context.fetch, page.nativeFetch)
  assert.equal(page.context.__AI_CHAT_MEMORY_TARGET_HOOK__, undefined)
}
page = pageHarness(); page.install()
const later = () => undefined
page.context.fetch = later; page.stop()
assert.equal(page.context.fetch, later)

const { document, window } = parseHTML('<html><body><user-query><div class="query-text"></div><user-query-file-preview><img data-test-id="uploaded-img" src="https://example.invalid/synthetic.png"></user-query-file-preview></user-query><model-response><div class="presented-response-container"><p>Synthetic <code>inline</code></p><code-block><div class="code-block-decoration"><span>JS</span></div><pre><code>  const x = 1;\n</code></pre></code-block></div></model-response></body></html>')
const { readGeminiDisplayEvidence } = verificationModule('src/adapters/gemini/rendered-evidence.ts', { document })
const { GeminiAdapter } = verificationModule('src/adapters/gemini/gemini-adapter.ts', { document, window, Element: window.Element, HTMLElement:window.HTMLElement, HTMLImageElement:window.HTMLImageElement, HTMLTimeElement: class {}, location: new URL(source) })
const user = new GeminiAdapter().readMessage(document.querySelector('user-query'))
assert.ok(user); assert.equal(user.content, '')
const proof = { messageIndex: 1, ...readGeminiDisplayEvidence(document.querySelector('model-response')) }
const capture = { platform: 'gemini', conversationId: id, url: source, captureComplete: true,
  messages: [{ ...user, sourceOrder: 0 }, { role: 'assistant', content: 'Synthetic inline\n  const x = 1;', sourceOrder: 1 }],
  networkEvidence: [proof], attachmentCandidates: [{ kind: 'image', name: 'synthetic.png', sourceUrl: null, messageIndex: 0 }] }
const prepared = helpers.prepareGeminiHookCapture(capture)
assert.equal(prepared.length, 2); assert.equal(prepared[0].content, '')
assert.deepEqual([...prepared[0].attachmentNames], ['synthetic.png'])
assert.ok(prepared[1].content.includes('```js\n  const x = 1;\n```'))
assert.ok(prepared[1].content.includes('`inline`'))
assert.ok(prepared.every(message => !message.contentSource && message.sentAt === undefined && message.sourceMessageId === undefined))
assert.equal(helpers.matchesGeminiHookSource(capture, structuredClone(capture)), true)
const renumbered = structuredClone(capture)
renumbered.messages.forEach((message,index)=>{message.sourceOrder=index+200;message.sourceTurnId='remounted-dom-root'})
assert.equal(helpers.matchesGeminiHookSource(capture,renumbered),true,'A unique full rendered window binds despite remounted local indexes')
assert.equal(helpers.matchesGeminiHookSource({...capture,messages:[...capture.messages,...capture.messages],networkEvidence:[...capture.networkEvidence,{...capture.networkEvidence[0],messageIndex:3}],attachmentCandidates:[...capture.attachmentCandidates,{...capture.attachmentCandidates[0],messageIndex:2}]},capture),false,'Repeated identical windows cannot bind by text alone')
for (const mutate of [c => { c.captureComplete = false }, c => { c.messages[0].sourceOrder = 8 }, c => { c.messages[0].role = 'assistant' }, c => { c.attachmentCandidates = [] }, c => { c.networkEvidence.push(c.networkEvidence[0]) }]) {
  const invalid = structuredClone(capture); mutate(invalid)
  assert.throws(() => helpers.prepareGeminiHookCapture(invalid))
}
const changed = structuredClone(capture); changed.networkEvidence[0].blocks[0].content = 'const x = 1;'
assert.equal(helpers.matchesGeminiHookSource(capture, changed), false)
assert.equal(helpers.findGeminiHookMessageIndex(prepared, prepared, 0), 0)
assert.equal(helpers.findGeminiHookMessageIndex([...prepared, ...prepared], prepared, 0), -1, 'Duplicate image-only pairs cannot bind attachments')
const other = [{ role: 'user', content: '' }, { role: 'assistant', content: 'Different answer' }]
assert.equal(helpers.findGeminiHookMessageIndex([...other, ...prepared], prepared, 0), 2, 'The unique paired answer binds a blank image prompt')

// Exposed prompt indexes skip the image-only turn. Both slots still belong to
// one rendered turn, and known neighbors must agree before filling local order.
const middle=document.createElement('main')
middle.innerHTML='<div class="conversation-container"><user-query><user-query-content id="user-query-content-0">First</user-query-content></user-query><model-response>First answer</model-response></div><div class="conversation-container"><user-query><user-query-file-preview><img data-test-id="uploaded-img" src="https://example.invalid/synthetic.png"></user-query-file-preview></user-query><model-response>Image answer</model-response></div><div class="conversation-container"><user-query><user-query-content id="user-query-content-2">Last</user-query-content></user-query><model-response>Last answer</model-response></div>'
const adapter=new GeminiAdapter()
const ordered=adapter.getRenderedMessageEntries(middle)
assert.deepEqual(Array.from(ordered,entry=>entry.message.sourceOrder),[0,1,2,3,4,5])
assert.equal(ordered[2].message.content,'')
assert.ok(ordered.every(entry=>entry.message.sourceMessageId===undefined),'Local order never becomes a synthetic native ID')
middle.querySelector('#user-query-content-2').id='user-query-content-5'
assert.equal(adapter.getRenderedMessageEntries(middle)[2].message.sourceOrder,undefined,'Conflicting known neighbors cannot be bridged')
console.log('Gemini Hook verification passed: exact POST observation, original behavior, UTF-8 chunks, buffered XHR, cleanup, image-only pairs, dense DOM, exact code and conservative attachment joins')
