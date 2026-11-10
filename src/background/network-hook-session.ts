import { installChatGPTHook, removeChatGPTHook } from '../adapters/chatgpt/network-hook'
import { installGeminiHook } from '../adapters/gemini/network-hook'
import { matchGeminiCaptureEndpoint } from '../adapters/gemini/capture-urls'
import { matchChatGPTCaptureEndpoint, type CaptureEndpoint } from '../adapters/chatgpt/network-response'
import { readChatGPTPaginationRequest, type NetworkRequestEvidence } from '../adapters/chatgpt/network-evidence'
import { NETWORK_HOOK_BRIDGE, type NetworkHookPacket } from '../shared/network-capture'

interface Callbacks {
  response: (body: string, endpoint: CaptureEndpoint, bytes: number, pagination: NetworkRequestEvidence) => void
  failure: (message: string) => void
}

export async function removeInterruptedHook(tabId: number, jobId: string): Promise<void> {
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'MAIN', func: removeChatGPTHook, args: [jobId, false] }).catch(() => undefined)
}

/** Exact-document injection and bounded untrusted page transport. This never
 * authorizes CDP provenance or supplies unrendered text to persistence. */
export class NetworkHookSession {
  documentId = ''
  sealed = false
  private closed = false
  private sequence = 0
  private total = 0
  private readonly requests = new Map<number, { parts: string[]; length: number; endpoint: CaptureEndpoint; pagination: NetworkRequestEvidence }>()
  private readonly tabId: number
  private readonly jobId: string
  private readonly conversationId: string
  private readonly documentToken: string
  private readonly callbacks: Callbacks
  private readonly platform: 'chatgpt' | 'gemini'
  constructor(tabId: number, jobId: string, conversationId: string, documentToken: string, callbacks: Callbacks, platform: 'chatgpt' | 'gemini' = 'chatgpt') {
    this.platform = platform
    this.tabId = tabId; this.jobId = jobId; this.conversationId = conversationId; this.documentToken = documentToken; this.callbacks = callbacks
  }
  get pendingCount(): number { return this.requests.size }
  async connect(): Promise<void> {
    const bindings = await chrome.scripting.executeScript({ target: { tabId: this.tabId, frameIds: [0] }, world: 'ISOLATED', func: () => true })
    const binding = bindings.find(entry => entry.frameId === 0)
    if (!binding?.documentId) throw new Error('无法绑定当前文档，请重新加载扩展并刷新页面后重试')
    this.documentId = binding.documentId
    const ready: unknown = await chrome.tabs.sendMessage(this.tabId, { type: NETWORK_HOOK_BRIDGE, enabled: true, jobId: this.jobId, documentToken: this.documentToken }, { documentId: this.documentId })
    if (ready !== true) throw new Error('页面采集桥接尚未就绪，请重新加载扩展并刷新页面后重试')
    const installed = await chrome.scripting.executeScript({ target: { tabId: this.tabId, documentIds: [this.documentId] }, world: 'MAIN', func: this.platform === 'gemini' ? installGeminiHook : installChatGPTHook, args: [this.jobId, this.conversationId] })
    if (installed.length !== 1 || installed[0].result !== true) throw new Error('无法安装当前对话的临时监听，请结束其他采集后重试')
  }
  accept(packet: NetworkHookPacket): void {
    if (this.closed || this.sealed) return
    try {
      if (packet.jobId !== this.jobId || !Number.isSafeInteger(packet.sequence) || packet.sequence !== this.sequence + 1 || packet.sequence > 100_000) throw new Error()
      this.sequence = packet.sequence
      if (packet.kind === 'error') throw new Error()
      if (!Number.isSafeInteger(packet.requestId) || packet.requestId! < 1 || packet.requestId! > 2048) throw new Error()
      const id = packet.requestId!
      if (packet.kind === 'begin') {
        if (this.requests.has(id) || this.requests.size >= 4 || typeof packet.url !== 'string' || packet.url.length > 32_000) throw new Error()
        const endpoint = (this.platform === 'gemini' ? matchGeminiCaptureEndpoint : matchChatGPTCaptureEndpoint)(packet.url, { mode: 'conversation', id: this.conversationId })
        if (!endpoint) throw new Error()
        this.requests.set(id, { parts: [], length: 0, endpoint, pagination: this.platform === 'gemini' ? {} : readChatGPTPaginationRequest(packet.url) })
        return
      }
      const request = this.requests.get(id)
      if (!request) throw new Error()
      if (packet.kind === 'chunk') {
        if (typeof packet.text !== 'string' || packet.text.length > 32_768) throw new Error()
        const cost = new TextEncoder().encode(packet.text).byteLength
        request.length += cost; this.total += cost
        if (request.length > 64 * 1024 * 1024 || this.total > 128 * 1024 * 1024) throw new Error()
        request.parts.push(packet.text)
      } else if (packet.kind === 'end') {
        const body = request.parts.join('')
        this.requests.delete(id)
        const bytes = new TextEncoder().encode(body).byteLength
        if (!Number.isSafeInteger(packet.bytes) || packet.bytes !== bytes || bytes > 64 * 1024 * 1024) throw new Error()
        this.callbacks.response(body, request.endpoint, bytes, request.pagination)
      } else throw new Error()
    } catch {
      this.closed = true; this.requests.clear()
      this.callbacks.failure('当前对话响应读取或传输未通过校验，请重试，或选择刷新补采')
    }
  }
  /** Restore first, then drain all already-posted packets before any save gate. */
  async seal(): Promise<boolean> {
    if (this.sealed) return true
    if (this.closed) throw new Error('临时接口监听已结束')
    const result = await chrome.scripting.executeScript({ target: { tabId: this.tabId, documentIds: [this.documentId] }, world: 'MAIN', func: removeChatGPTHook, args: [this.jobId, true] })
    const state = result[0]?.result
    if (!state) throw new Error('页面或临时监听已失效，请重新采集')
    if (!state.stopped) return false
    const deadline = Date.now() + 10_000
    while (this.sequence < state.sequence && !this.closed && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
    if (this.closed || this.sequence !== state.sequence || this.requests.size) throw new Error('接口响应尚未传输完整，本次未保存')
    this.sealed = true
    await chrome.tabs.sendMessage(this.tabId, { type: NETWORK_HOOK_BRIDGE, enabled: false, jobId: this.jobId, documentToken: this.documentToken }, { documentId: this.documentId }).catch(() => undefined)
    return true
  }
  async disconnect(): Promise<void> {
    this.closed = true; this.requests.clear()
    if (!this.documentId) return
    await chrome.scripting.executeScript({ target: { tabId: this.tabId, documentIds: [this.documentId] }, world: 'MAIN', func: removeChatGPTHook, args: [this.jobId, false] }).catch(() => undefined)
    await chrome.tabs.sendMessage(this.tabId, { type: NETWORK_HOOK_BRIDGE, enabled: false, jobId: this.jobId, documentToken: this.documentToken }, { documentId: this.documentId }).catch(() => undefined)
  }
}
