import assert from 'node:assert/strict'
import { verificationModule } from './load-verification-module.mjs'

const source = 'https://chatgpt.com/c/synthetic-source'
const endpoint = 'https://chatgpt.com/backend-api/conversations/synthetic-source/messages?before=synthetic-cursor'
const body = JSON.stringify({ messages: [{ id: 'synthetic-message', content: '合成正文 🧪' }], page_info: {} })
const pause = () => new Promise(resolve => setTimeout(resolve, 5))

function pageHarness({ deferred = false } = {}) {
  const packets = [], calls = [], timeouts = new Map(), intervals = new Map(), events = new Map()
  let timer = 0, resolveFetch
  const location = { origin: 'https://chatgpt.com', pathname: '/c/synthetic-source', href: source }
  const nativeFetch = (...args) => {
    const response = new Response(body, { headers: { 'content-type': 'application/json' } })
    const promise = deferred ? new Promise(resolve => { resolveFetch = () => resolve(response) }) : Promise.resolve(response)
    calls.push({ args, promise }); return promise
  }
  class XHR extends EventTarget {
    responseType = ''
    status = 200
    responseText = body
    response = JSON.parse(body)
    open(...args) { this.args = args; this.responseURL = new URL(args[1], source).href }
    send(...args) { this.sent = args }
    getResponseHeader(name) { assert.equal(name, 'content-type'); return 'application/json' }
  }
  const nativeOpen = XHR.prototype.open, nativeSend = XHR.prototype.send
  const window = {
    postMessage: (packet, origin) => { assert.equal(origin, location.origin); packets.push(structuredClone(packet)) },
    addEventListener: (type, callback) => events.set(type, callback),
    removeEventListener: type => events.delete(type),
  }
  const globals = { location, window, fetch: nativeFetch, Request, Response, XMLHttpRequest: XHR,
    setTimeout: callback => { timeouts.set(++timer, callback); return timer }, clearTimeout: id => timeouts.delete(id),
    setInterval: callback => { intervals.set(++timer, callback); return timer }, clearInterval: id => intervals.delete(id) }
  // Both exported functions must survive serialization without module closures.
  const module = verificationModule('src/adapters/chatgpt/network-hook.ts', globals)
  // Function globals live in the module VM, so expose its mutable global for assertions.
  const context = module.installChatGPTHook.constructor('return globalThis')()
  return { module, context, packets, calls, XHR, nativeFetch, nativeOpen, nativeSend, location, intervals, timeouts, events,
    resolve: () => resolveFetch(), install: () => module.installChatGPTHook('synthetic-job', 'synthetic-source'),
    stop: (seal = false) => module.removeChatGPTHook('synthetic-job', seal) }
}

let page = pageHarness()
assert.equal(page.context.fetch, page.nativeFetch, 'Opening the page alone must not install wrappers')
assert.equal(page.install(), true)
assert.equal(page.install(), false, 'Repeated installation must not stack wrappers')
const observed = page.context.fetch(endpoint)
assert.equal(observed, page.calls.at(-1).promise, 'Keep the native fetch promise and its rejection behavior')
assert.equal(await (await observed).text(), body, 'The native page must receive its original readable body')
for (let round = 0; round < 100 && !page.packets.some(packet => packet.kind === 'end'); round++) await pause()
assert.equal(page.packets[0].kind, 'begin')
assert.equal(page.packets.filter(packet => packet.kind === 'chunk').map(packet => packet.text).join(''), body)
assert.equal(page.packets.at(-1).bytes, new TextEncoder().encode(body).byteLength)
const matched = page.packets.length
for (const [url, options] of [
  ['https://chatgpt.com/backend-api/conversations/another/messages'],
  ['https://chatgpt.com/backend-api/me'],
  [endpoint, { method: 'POST', body: 'synthetic-request-body' }],
  ['https://chatgpt.com.evil.test/backend-api/conversations/synthetic-source/messages'],
]) await (await page.context.fetch(url, options)).text()
await pause()
assert.equal(page.packets.length, matched, 'Unrelated routes, conversations, origins and POST bodies must not be observed')
const xhr = new page.XHR()
xhr.open('GET', endpoint, true)
xhr.send()
xhr.dispatchEvent(new Event('loadend'))
assert.equal(page.packets.at(-1).kind, 'end')
assert.equal(page.packets.filter(packet => packet.kind === 'begin').length, 2)
assert.equal(page.stop(true).stopped, true)
assert.equal(page.context.fetch, page.nativeFetch)
assert.equal(page.XHR.prototype.open, page.nativeOpen)
assert.equal(page.XHR.prototype.send, page.nativeSend)
assert.equal(page.context.__AI_CHAT_MEMORY_TARGET_HOOK__, undefined)
assert.equal(page.intervals.size + page.timeouts.size + page.events.size, 0, 'Cleanup removes expiry, route watching and unload listeners')

page = pageHarness({ deferred: true })
page.install()
const pending = page.context.fetch(endpoint)
assert.equal(page.stop(true).stopped, false, 'Sealing must wait for in-flight target requests')
page.resolve()
await (await pending).text()
for (let round = 0; round < 100 && !page.packets.some(packet => packet.kind === 'end'); round++) await pause()
const laterWrapper = () => undefined
page.context.fetch = laterWrapper
assert.equal(page.stop().stopped, true)
assert.equal(page.context.fetch, laterWrapper, 'Do not overwrite wrappers installed later by the page')

for (const cause of ['route', 'pagehide', 'expiry']) {
  page = pageHarness({ deferred: true })
  page.install()
  const response = page.context.fetch(endpoint)
  if (cause === 'route') { page.location.pathname = '/c/another'; [...page.intervals.values()][0]() }
  else if (cause === 'pagehide') page.events.get('pagehide')()
  else [...page.timeouts.values()][0]()
  const count = page.packets.length
  page.resolve(); await (await response).text(); await pause()
  assert.equal(page.packets.length, count, 'Cancelled reads cannot leak late response chunks')
  assert.equal(page.context.fetch, page.nativeFetch)
  assert.equal(page.context.__AI_CHAT_MEMORY_TARGET_HOOK__, undefined)
}

page = pageHarness()
page.location.pathname = '/c/another'
assert.equal(page.install(), false, 'Injection must fail closed on a different current conversation')

function sessionHarness(platform = 'chatgpt') {
  const commands = [], messages = [], responses = [], failures = []
  let sequence = 0, busy = false
  const chrome = {
    scripting: { executeScript: async command => {
      commands.push(command)
      if (command.world === 'ISOLATED') return [{ frameId: 0, documentId: 'synthetic-native-document', result: true }]
      assert.deepEqual([...command.target.documentIds], ['synthetic-native-document'])
      return [{ frameId: 0, result: ['installChatGPTHook', 'installGeminiHook'].includes(command.func.name) ? true : { stopped: !busy, sequence, pending: busy ? 1 : 0 } }]
    } },
    tabs: { sendMessage: async (tabId, message, target) => { assert.equal(tabId, 7); assert.equal(target.documentId, 'synthetic-native-document'); messages.push(message); return true } },
  }
  const { NetworkHookSession } = verificationModule('src/background/network-hook-session.ts', { chrome })
  const session = new NetworkHookSession(7, 'synthetic-job', 'synthetic-source', 'synthetic-token', {
    response: (...args) => responses.push(args), failure: message => failures.push(message),
  }, platform)
  return { session, commands, messages, responses, failures, packet: packet => { sequence++; session.accept({ jobId: 'synthetic-job', sequence, ...packet }) }, setBusy: value => { busy = value } }
}
let transport = sessionHarness()
await transport.session.connect()
assert.equal(transport.messages[0].enabled, true, 'Bridge must be ready before main-world injection')
transport.packet({ kind: 'begin', requestId: 1, url: endpoint })
transport.packet({ kind: 'chunk', requestId: 1, text: body.slice(0, 30) })
transport.packet({ kind: 'chunk', requestId: 1, text: body.slice(30) })
transport.packet({ kind: 'end', requestId: 1, bytes: new TextEncoder().encode(body).byteLength })
assert.equal(transport.responses.length, 1)
assert.equal(transport.responses[0][0], body)
assert.equal(transport.responses[0][1], 'messages')
assert.equal(transport.responses[0][3].before, 'synthetic-cursor')
assert.equal(transport.session.pendingCount, 0)
transport.setBusy(true)
assert.equal(await transport.session.seal(), false)
transport.setBusy(false)
assert.equal(await transport.session.seal(), true)
assert.equal(transport.messages.at(-1).enabled, false)
await transport.session.disconnect()
assert.equal(transport.failures.length, 0)

transport = sessionHarness('gemini')
await transport.session.connect()
assert.equal(transport.commands.find(command => command.world === 'MAIN').func.name, 'installGeminiHook')
transport.packet({ kind: 'begin', requestId: 1, url: 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=hNvQHb' })
transport.packet({ kind: 'chunk', requestId: 1, text: body })
transport.packet({ kind: 'end', requestId: 1, bytes: new TextEncoder().encode(body).byteLength })
assert.equal(transport.responses.length, 1)
assert.equal(transport.responses[0][1], 'initial')
assert.equal(await transport.session.seal(), true)
await transport.session.disconnect()

for (const malformed of [
  { jobId: 'another', sequence: 1, kind: 'begin', requestId: 1, url: endpoint },
  { jobId: 'synthetic-job', sequence: 2, kind: 'begin', requestId: 1, url: endpoint },
  { jobId: 'synthetic-job', sequence: 1, kind: 'begin', requestId: 1, url: endpoint.replace('synthetic-source', 'another') },
  { jobId: 'synthetic-job', sequence: 1, kind: 'chunk', requestId: 1, text: 'orphan' },
]) {
  transport = sessionHarness(); await transport.session.connect()
  transport.session.accept(malformed)
  assert.equal(transport.failures.length, 1, 'Reject cross-job packets, missing sequences, wrong targets and orphan chunks')
  assert.equal(transport.session.pendingCount, 0)
  await transport.session.disconnect()
}
console.log('network hook verification passed: native fetch/XHR behavior, exact targets, original bodies, bounded packet assembly, document binding, sealing, cancellation and restoration')
