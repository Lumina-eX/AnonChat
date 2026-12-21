/**
 * Upper bound on how many messages a single bulk-delete request may target.
 * Keeps the request body, the `id IN (...)` lookup and the delete itself
 * bounded so bulk actions stay responsive for clients.
 *
 * Route files may only export HTTP handlers, so this lives here and is shared
 * by the API route and its tests.
 */
export const MAX_BULK_DELETE_IDS = 100

/** True when a message row has not yet been removed by an expiry/retention policy. */
export function isMessageRowLive(row: {
  expires_at?: string | null
  retention_expires_at?: string | null
}): boolean {
  const now = new Date()
  if (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) return false
  if (row.retention_expires_at && new Date(row.retention_expires_at).getTime() <= now.getTime()) {
    return false
  }
  return true
}
