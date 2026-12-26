/**
 * Message version history (#322).
 *
 * Previous texts of an edited message are stored by the database trigger in
 * scripts/026_message_revisions.sql. These helpers shape what
 * GET /api/messages/[messageId]/revisions returns.
 */

/** The message fields the history needs. */
export interface RevisionSourceMessage {
  id: string
  content: string
  created_at: string
  edited_at?: string | null
}

/** A row of public.message_revisions. */
export interface MessageRevisionRow {
  version: number
  content: string
  version_created_at: string
  replaced_at: string
}

export interface MessageRevision {
  version: number
  content: string
  /** When this text started to be the message's content. */
  createdAt: string
  /** When this text was replaced by the next version. */
  replacedAt: string
}

export interface MessageRevisionHistory {
  messageId: string
  current: {
    content: string
    editedAt: string | null
    createdAt: string
  }
  /** Stored previous versions, oldest first. */
  revisions: MessageRevision[]
}

function toIso(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString()
}

/** Builds the API response, ordering revisions by version (oldest first). */
export function buildRevisionHistory(
  message: RevisionSourceMessage,
  rows: readonly MessageRevisionRow[],
): MessageRevisionHistory {
  const revisions = [...rows]
    .sort((a, b) => a.version - b.version)
    .map((row) => ({
      version: row.version,
      content: row.content,
      createdAt: toIso(row.version_created_at),
      replacedAt: toIso(row.replaced_at),
    }))

  return {
    messageId: message.id,
    current: {
      content: message.content,
      editedAt: message.edited_at ? toIso(message.edited_at) : null,
      createdAt: toIso(message.created_at),
    },
    revisions,
  }
}
