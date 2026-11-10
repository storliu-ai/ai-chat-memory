import type { ChatMessage, ExtractedConversation } from '../../shared/models'
import { decodeGeminiRpc } from './network-evidence'
import { matchesGeminiDisplay } from './network-presentation'
import { geminiEvidenceMarkdown } from './rendered-evidence'

const fail = (): never => { throw new Error('Gemini 页面消息、图片归属或历史连续性无法核对，请使用本页 DOM 或重试') }

/** Validate only framing/target/selection shape. MAIN data is untrusted and
 * cannot contribute archived text, source times or verified-network authority. */
export function inspectGeminiHookResponse(body: string, id: string): { nodeCount: number; branchId: null } {
  const payload = decodeGeminiRpc(body, 'hNvQHb')
  if (!Array.isArray(payload) || !Array.isArray(payload[0]) || !payload[0].length || payload[0].length > 5000 ||
    payload[1] !== null && (typeof payload[1] !== 'string' || !payload[1] || payload[1].length > 32_000)) return fail()
  const native = (value: unknown, prefix: string): boolean => typeof value === 'string' && new RegExp(`^${prefix}_[a-f0-9]{8,128}$`, 'i').test(value)
  for (const raw of payload[0]) {
    if (!Array.isArray(raw) || !Array.isArray(raw[0]) || raw[0][0] !== `c_${id}` || !native(raw[0][1], 'r') ||
      raw[1] != null && (!Array.isArray(raw[1]) || raw[1].length && (raw[1][0] !== `c_${id}` || !native(raw[1][1], 'r') || !native(raw[1][2], 'rc')))) return fail()
    const response = raw[3]
    if (typeof raw[2]?.[0]?.[0] !== 'string' || !Array.isArray(response) || !native(response[3], 'rc') || !Array.isArray(response[0])) return fail()
    const selected = response[0].filter((candidate: unknown) => Array.isArray(candidate) && candidate[0] === response[3])
    if (selected.length !== 1 || !Array.isArray(selected[0][1]) || selected[0][1].length !== 1 || typeof selected[0][1][0] !== 'string') return fail()
  }
  return { nodeCount: payload[0].length * 2, branchId: null }
}

/** Only a dense, complete, paired rendered sweep can save via Hook. Page-local
 * order binds this document; it is never invented or advertised as a native ID. */
export function prepareGeminiHookCapture(capture: ExtractedConversation): ChatMessage[] {
  const { messages, networkEvidence: proofs = [] } = capture
  if (!capture.captureComplete || !messages.length || messages.length % 2 || proofs.length !== messages.length / 2) return fail()
  const start = messages[0].sourceOrder
  if (start !== 0 && start !== 1) return fail()
  return messages.map((message, index) => {
    if (message.role !== (index % 2 ? 'assistant' : 'user') || message.sourceOrder !== start + index || message.contentSource || message.networkWidgetSource) return fail()
    const names = [...new Set([...(message.attachmentNames ?? []), ...(capture.attachmentCandidates ?? []).filter(candidate => candidate.messageIndex === index).map(candidate => candidate.name)])]
    let content = message.content
    if (message.role === 'user') {
      if (!content.trim() && !(capture.attachmentCandidates ?? []).some(candidate => candidate.messageIndex === index && candidate.kind === 'image')) return fail()
    } else {
      const found = proofs.filter(proof => proof.messageIndex === index)
      if (found.length !== 1) return fail()
      content = geminiEvidenceMarkdown(found[0])
      if (!content.trim()) return fail()
    }
    return { ...message, content, ...(names.length ? { attachmentNames: names } : {}) }
  })
}

/** Bind both the startup and latest rendered windows to the same dense sweep.
 * Comparing display evidence preserves code even when DOM text lacks Markdown. */
export function matchesGeminiHookSource(capture: ExtractedConversation, source: ExtractedConversation): boolean {
  if (!source.messages.length || source.messages.length % 2 || source.messages.length > capture.messages.length) return false
  let matches = 0
  // Loading older history can renumber every page-local query index. Bind one
  // unique contiguous rendered window by full paired text/code instead.
  for (let offset = 0; offset + source.messages.length <= capture.messages.length; offset += 2) {
    const same = source.messages.every((message, sourceIndex) => {
      const index = offset + sourceIndex, scanned = capture.messages[index]
      if (message.role !== (sourceIndex % 2 ? 'assistant' : 'user') || !scanned || scanned.role !== message.role) return false
      if (message.role === 'user') {
        if (message.content !== scanned.content) return false
        if (message.content.trim()) return true
        const images = (snapshot: ExtractedConversation, position: number): number => snapshot.attachmentCandidates?.filter(candidate => candidate.messageIndex === position && candidate.kind === 'image').length ?? 0
        const count = images(source, sourceIndex)
        return count > 0 && count === images(capture, index)
      }
      const current = source.networkEvidence?.filter(proof => proof.messageIndex === sourceIndex) ?? []
      const previous = capture.networkEvidence?.filter(proof => proof.messageIndex === index) ?? []
      return current.length === 1 && previous.length === 1 && matchesGeminiDisplay(current[0], previous[0])
    })
    if (same && ++matches > 1) return false
  }
  return matches === 1
}

/** Conservative attachment join, including unnamed image-only prompts. A blank
 * question needs its unique paired answer; position alone is insufficient. */
export function findGeminiHookMessageIndex(messages: readonly ChatMessage[], scanned: readonly ChatMessage[], index: number): number {
  const target = scanned[index]
  if (!target) return -1
  const candidates = messages.flatMap((message, position) => {
    if (message.role !== target.role || message.content !== target.content) return []
    if (target.sourceMessageId && message.sourceMessageId && target.sourceMessageId !== message.sourceMessageId) return []
    if (!target.content.trim()) {
      const answer = scanned[index + 1], paired = messages[position + 1]
      if (target.role !== 'user' || !answer || !paired || answer.role !== 'assistant' || paired.role !== 'assistant' || answer.content !== paired.content) return []
    }
    return [position]
  })
  if (candidates.length === 1) return candidates[0]
  const mate = index + (target.role === 'user' ? 1 : -1)
  const contextual = candidates.filter(position => {
    const other = messages[position + (target.role === 'user' ? 1 : -1)]
    return other && scanned[mate] && other.role === scanned[mate].role && other.content === scanned[mate].content
  })
  return contextual.length === 1 ? contextual[0] : -1
}
