import type { ExportData } from '../shared/models'
import { createConversationId, sha256Hex } from '../utils/hash'
import type { SharedEnvironmentData } from './shared-directory-service'
import { completeBackupAccounts } from './data-management-service'

/** Keep version-1 restores lossless even when two environments use the same
 * account key for different labels or different copies of a conversation. */
export async function combineBackupEnvironments(groups: SharedEnvironmentData[]): Promise<ExportData> {
  const sources = groups.map(group => {
    const accounts = [...group.accounts]
    completeBackupAccounts(accounts, group.conversations)
    return { ...group, accounts }
  })
  const environments: NonNullable<ExportData['environments']> = []
  const data: ExportData = { version: 1, exportedAt: Date.now(), environments, accounts: [], conversations: [] }
  const reserved = new Set(sources.flatMap(group => group.accounts.map(account => account.id)))
  const usedAccounts = new Set<string>()
  const usedConversations = new Set<string>()
  for (const { environment, accounts, conversations } of sources) {
    const mapping = new Map<string, string>()
    for (const account of accounts) {
      if (mapping.has(account.id)) throw new Error('同一环境中存在重复账户')
      let id = account.id
      if (usedAccounts.has(id)) {
        const prefix = 'backup:' + await sha256Hex(JSON.stringify([environment.id, account.id]))
        id = prefix
        let suffix = 0
        while (reserved.has(id) || usedAccounts.has(id)) id = `${prefix}:${++suffix}`
      }
      usedAccounts.add(id)
      mapping.set(account.id, id)
      data.accounts.push({ ...account, id })
    }
    const conversationIds: string[] = []
    for (const row of conversations) {
      const accountId = mapping.get(row.accountId)
      if (!accountId) throw new Error(`环境“${environment.label}”的对话缺少账户记录`)
      const id = await createConversationId(row.platform, accountId, row.conversationId)
      if (usedConversations.has(id)) throw new Error('同一环境中存在重复对话身份')
      usedConversations.add(id)
      conversationIds.push(id)
      data.conversations.push({ ...row, accountId, id })
    }
    environments.push({
      ...environment, conversationCount: conversationIds.length, conversationIds,
      accounts: Array.from(mapping, ([sourceId, backupId]) => ({ sourceId, backupId })),
    })
  }
  return data
}
