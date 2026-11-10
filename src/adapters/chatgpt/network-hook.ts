import type { NetworkHookPacket } from '../../shared/network-capture'

interface HookControl {
  jobId: string
  stop: () => { stopped: boolean; sequence: number; pending: number }
  seal: () => { stopped: boolean; sequence: number; pending: number }
}
type HookWindow = typeof globalThis & { __AI_CHAT_MEMORY_TARGET_HOOK__?: HookControl }

/** Serialized by chrome.scripting: keep every runtime dependency inside this function.
 * Only explicit current-conversation GETs are observed; no request is initiated. */
export function installChatGPTHook(jobId: string, conversationId: string): boolean {
  const scope = globalThis as HookWindow
  if (location.origin !== 'https://chatgpt.com' || location.pathname !== `/c/${conversationId}` || scope.__AI_CHAT_MEMORY_TARGET_HOOK__) return false
  const originalFetch = scope.fetch
  const originalOpen = XMLHttpRequest.prototype.open
  const originalSend = XMLHttpRequest.prototype.send
  const originalThen = Promise.prototype.then
  const post = window.postMessage.bind(window)
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>()
  const watches = new Map<XMLHttpRequest, () => void>()
  const requests = new WeakMap<XMLHttpRequest, { url: string; method: string }>()
  let active = true, sequence = 0, serial = 0, pending = 0, total = 0
  const maximum = 64 * 1024 * 1024
  const current = (): boolean => active && location.origin === 'https://chatgpt.com' && location.pathname === `/c/${conversationId}`
  const emit = (packet: Omit<NetworkHookPacket, 'jobId' | 'sequence'>): void => {
    if (active) post({ type: 'AI_CHAT_MEMORY_NETWORK_HOOK_PACKET', ...packet, jobId, sequence: ++sequence }, location.origin)
  }
  const matches = (value: string): boolean => {
    try {
      const url = new URL(value, location.href)
      const parts = url.pathname.split('/')
      return url.origin === 'https://chatgpt.com' && !url.username && !url.password && !url.port &&
        parts[1] === 'backend-api' && ['conversation', 'conversations'].includes(parts[2]) &&
        decodeURIComponent(parts[3]) === conversationId && (parts.length === 4 || parts.length === 5 && parts[4] === 'messages')
    } catch { return false }
  }
  const stop = (): { stopped: boolean; sequence: number; pending: number } => {
    active = false
    clearTimeout(expiry); clearInterval(routeTimer)
    window.removeEventListener('pagehide', stop)
    for (const reader of readers) void reader.cancel().catch(() => undefined)
    readers.clear()
    for (const [xhr, handler] of watches) xhr.removeEventListener('loadend', handler)
    watches.clear()
    if (scope.fetch === fetchHook) scope.fetch = originalFetch
    if (XMLHttpRequest.prototype.open === openHook) XMLHttpRequest.prototype.open = originalOpen
    if (XMLHttpRequest.prototype.send === sendHook) XMLHttpRequest.prototype.send = originalSend
    if (scope.__AI_CHAT_MEMORY_TARGET_HOOK__?.jobId === jobId) delete scope.__AI_CHAT_MEMORY_TARGET_HOOK__
    return { stopped: true, sequence, pending }
  }
  const fail = (): void => { emit({ kind: 'error' }); stop() }
  const chunk = (requestId: number, text: string): void => {
    for (let offset = 0; offset < text.length; offset += 32_768) emit({ kind: 'chunk', requestId, text: text.slice(offset, offset + 32_768) })
  }
  async function read(response: Response, requestId: number, url: string): Promise<void> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      if (!current()) return
      if (response.status !== 200 || !matches(response.url || url) || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) throw new Error()
      reader = response.clone().body?.getReader()
      if (!reader) throw new Error()
      readers.add(reader)
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let bytes = 0
      while (current()) {
        const part = await reader.read()
        if (part.done) break
        bytes += part.value.byteLength; total += part.value.byteLength
        if (bytes > maximum || total > maximum * 2) throw new Error()
        chunk(requestId, decoder.decode(part.value, { stream: true }))
      }
      if (current()) { chunk(requestId, decoder.decode()); emit({ kind: 'end', requestId, bytes }) }
    } catch { if (active) fail() }
    finally { pending--; if (reader) { readers.delete(reader); void reader.cancel().catch(() => undefined) } }
  }
  function fetchHook(this: unknown, ...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
    const promise = Reflect.apply(originalFetch, this, args) as ReturnType<typeof fetch>
    try {
      const input = args[0]
      const request = input instanceof Request ? input : null
      const value = typeof input === 'string' ? input : input instanceof URL ? input.href : request?.url
      const method = args[1]?.method ?? request?.method ?? 'GET'
      if (current() && String(method).toUpperCase() === 'GET' && value && matches(value)) {
        if (pending >= 4 || serial >= 2048) { fail(); return promise }
        const requestId = ++serial, url = new URL(value, location.href).href
        pending++; emit({ kind: 'begin', requestId, url })
        const observed = Reflect.apply(originalThen, promise, [
          (response: Response) => read(response, requestId, url),
          () => { pending--; if (active) fail() },
        ]) as Promise<unknown>
        void observed.catch(() => { if (active) fail() })
      }
    } catch { if (active) fail() }
    return promise
  }
  function openHook(this: XMLHttpRequest, ...args: [method: string, url: string | URL, async?: boolean, username?: string | null, password?: string | null]): void {
    // Forward optional native arguments unchanged; never inspect their values.
    Reflect.apply(originalOpen, this, args)
    const [method, url] = args
    try { requests.set(this, { method, url: new URL(url, location.href).href }) } catch { requests.delete(this) }
  }
  function sendHook(this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['send']>): void {
    const request = requests.get(this)
    if (current() && request?.method.toUpperCase() === 'GET' && matches(request.url)) {
      if (pending >= 4 || serial >= 2048 || watches.has(this)) fail()
      else {
        const requestId = ++serial
        pending++; emit({ kind: 'begin', requestId, url: request.url })
        const handler = (): void => {
          watches.delete(this); pending--
          if (!current()) return
          try {
            if (this.status !== 200 || !matches(this.responseURL) || !/^application\/json(?:;|$)/i.test(this.getResponseHeader('content-type') ?? '')) throw new Error()
            const body = this.responseType === 'json' ? JSON.stringify(this.response) : ['', 'text'].includes(this.responseType) ? this.responseText : null
            if (typeof body !== 'string' || body.length > maximum) throw new Error()
            const bytes = new TextEncoder().encode(body).byteLength
            total += bytes
            if (bytes > maximum || total > maximum * 2) throw new Error()
            chunk(requestId, body); emit({ kind: 'end', requestId, bytes })
          } catch { fail() }
        }
        watches.set(this, handler)
        this.addEventListener('loadend', handler, { once: true })
      }
    }
    Reflect.apply(originalSend, this, args)
  }
  const expiry = setTimeout(fail, 300_000)
  const routeTimer = setInterval(() => { if (!current()) fail() }, 250)
  try {
    Object.defineProperty(scope, '__AI_CHAT_MEMORY_TARGET_HOOK__', { configurable: true, value: {
      jobId, stop, seal: () => pending ? { stopped: false, sequence, pending } : stop(),
    } satisfies HookControl })
    scope.fetch = fetchHook
    XMLHttpRequest.prototype.open = openHook as XMLHttpRequest['open']
    XMLHttpRequest.prototype.send = sendHook
    window.addEventListener('pagehide', stop, { once: true })
    return true
  } catch { stop(); return false }
}

/** Also serialized: restore only this task's wrappers, preserving later page changes. */
export function removeChatGPTHook(jobId: string, seal = false): { stopped: boolean; sequence: number; pending: number } | null {
  const state = (globalThis as HookWindow).__AI_CHAT_MEMORY_TARGET_HOOK__
  return state?.jobId === jobId ? seal ? state.seal() : state.stop() : null
}
