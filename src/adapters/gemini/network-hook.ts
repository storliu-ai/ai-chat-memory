import type { NetworkHookPacket } from '../../shared/network-capture'

/** Serialized into MAIN only after explicit task startup. All runtime helpers
 * stay inside this function; requests, bodies and authentication are untouched. */
export function installGeminiHook(jobId: string, conversationId: string): boolean {
  const scope = globalThis as typeof globalThis & { __AI_CHAT_MEMORY_TARGET_HOOK__?: { jobId: string; stop: () => State; seal: () => State } }
  type State = { stopped: boolean; sequence: number; pending: number }
  const route = /^(?:\/u\/\d+)?\/app\/([a-f0-9]{8,128})\/?$/i.exec(location.pathname)
  if (location.origin !== 'https://gemini.google.com' || route?.[1] !== conversationId || scope.__AI_CHAT_MEMORY_TARGET_HOOK__) return false
  const href = location.href, origin = location.origin
  const originalFetch = scope.fetch, originalOpen = XMLHttpRequest.prototype.open, originalSend = XMLHttpRequest.prototype.send
  const originalThen = Promise.prototype.then, post = window.postMessage.bind(window)
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>()
  const watches = new Map<XMLHttpRequest, () => void>()
  const requests = new WeakMap<XMLHttpRequest, { url: string; method: string }>()
  const maximum = 64 * 1024 * 1024
  let active = true, pending = 0, sequence = 0, serial = 0, total = 0
  const current = (): boolean => active && location.href === href
  const matches = (value: string): boolean => {
    try {
      const url = new URL(value, href)
      return url.origin === origin && !url.username && !url.password && !url.port && url.pathname === '/_/BardChatUi/data/batchexecute' &&
        url.searchParams.getAll('rpcids').length === 1 && url.searchParams.get('rpcids') === 'hNvQHb'
    } catch { return false }
  }
  const emit = (packet: Omit<NetworkHookPacket, 'jobId' | 'sequence'>): void => {
    if (active) post({ type: 'AI_CHAT_MEMORY_NETWORK_HOOK_PACKET', ...packet, jobId, sequence: ++sequence }, origin)
  }
  const stop = (): State => {
    active = false; clearTimeout(expiry); clearInterval(routeTimer)
    window.removeEventListener('pagehide', stop)
    for (const reader of readers) void reader.cancel().catch(() => undefined)
    readers.clear()
    for (const cancel of watches.values()) cancel()
    watches.clear()
    if (scope.fetch === fetchHook) scope.fetch = originalFetch
    if (XMLHttpRequest.prototype.open === openHook) XMLHttpRequest.prototype.open = originalOpen
    if (XMLHttpRequest.prototype.send === sendHook) XMLHttpRequest.prototype.send = originalSend
    if (scope.__AI_CHAT_MEMORY_TARGET_HOOK__?.jobId === jobId) delete scope.__AI_CHAT_MEMORY_TARGET_HOOK__
    return { stopped: true, sequence, pending }
  }
  const fail = (): void => { emit({ kind: 'error' }); stop() }
  const charge = (bytes: number): void => { total += bytes; if (total > maximum * 2) throw new Error() }
  const chunk = (requestId: number, text: string): void => {
    for (let offset = 0; offset < text.length; offset += 32_768) {
      // Avoid splitting a UTF-16 surrogate pair at the transport boundary.
      let end = Math.min(text.length, offset + 32_768)
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
      emit({ kind: 'chunk', requestId, text: text.slice(offset, end) })
      offset = end - 32_768
    }
  }
  async function read(response: Response, requestId: number, url: string): Promise<void> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      if (!current()) return
      if (response.status !== 200 || !matches(response.url || url) || !/^(?:application\/json|text\/plain)(?:;|$)/i.test(response.headers.get('content-type') ?? '')) throw new Error()
      reader = response.clone().body?.getReader()
      if (!reader) throw new Error()
      readers.add(reader)
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let bytes = 0
      while (current()) {
        let part: ReadableStreamReadResult<Uint8Array>
        try { part = await reader.read() } catch { break } // Strict framing in the worker rejects incomplete prefixes.
        if (part.done) break
        bytes += part.value.byteLength; charge(part.value.byteLength)
        if (bytes > maximum) throw new Error()
        chunk(requestId, decoder.decode(part.value, { stream: true }))
      }
      if (current()) { chunk(requestId, decoder.decode()); emit({ kind: 'end', requestId, bytes }) }
    } catch { if (active) fail() }
    finally { pending--; if (reader) { readers.delete(reader); void reader.cancel().catch(() => undefined) } }
  }
  function fetchHook(this: unknown, ...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
    const promise = Reflect.apply(originalFetch, this, args) as ReturnType<typeof fetch>
    try {
      const input = args[0], request = input instanceof Request ? input : null
      const value = typeof input === 'string' ? input : input instanceof URL ? input.href : request?.url
      const method = args[1]?.method ?? request?.method ?? 'GET'
      if (current() && String(method).toUpperCase() === 'POST' && value && matches(value)) {
        if (pending >= 4 || serial >= 2048) { fail(); return promise }
        const requestId = ++serial, url = new URL(value, href).href
        pending++; emit({ kind: 'begin', requestId, url })
        const observed = Reflect.apply(originalThen, promise, [(response: Response) => read(response, requestId, url), () => { pending--; if (active) fail() }]) as Promise<unknown>
        void observed.catch(() => { if (active) fail() })
      }
    } catch { if (active) fail() }
    return promise
  }
  function openHook(this: XMLHttpRequest, ...args: [method: string, url: string | URL, async?: boolean, username?: string | null, password?: string | null]): void {
    Reflect.apply(originalOpen, this, args)
    try { requests.set(this, { method: args[0], url: new URL(args[1], href).href }) } catch { requests.delete(this) }
  }
  function sendHook(this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['send']>): void {
    const request = requests.get(this)
    if (current() && request?.method.toUpperCase() === 'POST' && matches(request.url)) {
      if (pending >= 4 || serial >= 2048 || watches.has(this)) fail()
      else {
        const requestId = ++serial
        pending++; emit({ kind: 'begin', requestId, url: request.url })
        let prefix = '', previous = 0, readable = false, invalid = false
        const progress = (): void => {
          if (!current() || invalid) return
          try {
            if (this.status !== 200) return
            if (!/^(?:application\/json|text\/plain)(?:;|$)/i.test(this.getResponseHeader('content-type') ?? '') || !matches(this.responseURL)) throw new Error()
            readable = true
            if (!readable || !['', 'text'].includes(this.responseType)) return
            const body = this.responseText
            if (body.length > maximum || body.length < prefix.length) throw new Error()
            const bytes = new TextEncoder().encode(body).byteLength
            charge(Math.max(0, bytes - previous)); previous = bytes
            if (bytes > maximum) throw new Error()
            prefix = body
          } catch { invalid = true }
        }
        const cancel = (): void => {
          this.removeEventListener('progress', progress); this.removeEventListener('readystatechange', progress); this.removeEventListener('loadend', finish)
          prefix = ''
        }
        const finish = (): void => {
          progress(); pending--; watches.delete(this)
          const body = prefix; cancel()
          if (!current()) return
          if (invalid || !readable || !body) { fail(); return }
          chunk(requestId, body); emit({ kind: 'end', requestId, bytes: previous })
        }
        watches.set(this, cancel)
        this.addEventListener('progress', progress); this.addEventListener('readystatechange', progress); this.addEventListener('loadend', finish, { once: true })
      }
    }
    Reflect.apply(originalSend, this, args)
  }
  const expiry = setTimeout(fail, 300_000), routeTimer = setInterval(() => { if (!current()) fail() }, 250)
  try {
    Object.defineProperty(scope, '__AI_CHAT_MEMORY_TARGET_HOOK__', { configurable: true, value: { jobId, stop, seal: () => pending ? { stopped: false, sequence, pending } : stop() } })
    scope.fetch = fetchHook; XMLHttpRequest.prototype.open = openHook as XMLHttpRequest['open']; XMLHttpRequest.prototype.send = sendHook
    window.addEventListener('pagehide', stop, { once: true })
    return true
  } catch { stop(); return false }
}
