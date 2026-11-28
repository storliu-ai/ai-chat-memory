import {
  openDatabase,
  requestToPromise,
  STORE_NAME,
  transactionToPromise,
} from '../db/database'
import {
  APP_SETTINGS_KEY,
  type AppSettings,
  type Conversation,
} from '../shared/models'

interface LegacyFilePermissionSettings extends Omit<AppSettings, 'fileSavePolicy'> {
  fileSavePolicy?: unknown
}

export interface FilePermissionMigrationResult {
  changed: boolean
  grantedPermissions: number
}

export function needsLegacyImportantFilePermission(
  conversation: Pick<Conversation, 'important' | 'fileAttachmentPermission'>,
): boolean {
  return (
    conversation.important === true &&
    conversation.fileAttachmentPermission !== true
  )
}

/**
 * Versions that offered `important-only` implicitly authorized files whenever
 * a conversation was important. Convert that implicit rule into explicit
 * per-conversation permissions without touching content or user timestamps.
 */
export async function migrateImportantOnlyFilePermissions(): Promise<FilePermissionMigrationResult> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction(
      [STORE_NAME.SETTINGS, STORE_NAME.CONVERSATIONS],
      'readwrite',
    )
    const settingsStore = transaction.objectStore(STORE_NAME.SETTINGS)
    const completion = transactionToPromise(transaction)
    void completion.catch(() => undefined)
    const settings = await requestToPromise<LegacyFilePermissionSettings | undefined>(
      settingsStore.get(APP_SETTINGS_KEY),
    )

    if (settings?.fileSavePolicy !== 'important-only') {
      await completion
      return { changed: false, grantedPermissions: 0 }
    }

    const conversationStore = transaction.objectStore(STORE_NAME.CONVERSATIONS)
    const conversations = await requestToPromise<Conversation[]>(conversationStore.getAll())
    const conversationsToUpdate = conversations.filter(
      needsLegacyImportantFilePermission,
    )
    const writes: Promise<unknown>[] = [
      requestToPromise(settingsStore.put({
        ...settings,
        key: APP_SETTINGS_KEY,
        fileSavePolicy: 'per-conversation',
      })),
      ...conversationsToUpdate.map((conversation) =>
        requestToPromise(conversationStore.put({
          ...conversation,
          fileAttachmentPermission: true,
        }))),
    ]
    await Promise.all([...writes, completion])
    return {
      changed: true,
      grantedPermissions: conversationsToUpdate.length,
    }
  } finally {
    database.close()
  }
}
