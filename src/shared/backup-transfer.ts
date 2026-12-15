import type { ExportData } from './models'

// File and Blob travel by structured clone on the service worker message port.
// Chrome runtime JSON messages cannot carry a whole large attachment archive.
export const BACKUP_TRANSFER = 'conversation-json-backup'

export interface BackupDownload {
  blob: Blob
  environmentCount: number
  conversationCount: number
}

export function createBackupBlob(data: ExportData): Blob {
  const parts: BlobPart[] = [
    `{"version":1,"exportedAt":${data.exportedAt},`,
    ...(data.environments ? ['"environments":', JSON.stringify(data.environments), ','] : []),
    '"accounts":',
    JSON.stringify(data.accounts),
    ',"conversations":[',
  ]
  for (const [index, record] of data.conversations.entries()) {
    if (index > 0) parts.push(',')
    parts.push(JSON.stringify(record))
  }
  parts.push(']}')
  return new Blob(parts, { type: 'application/json' })
}
