import { createHash } from "crypto"
import { createAdminClient } from "@/lib/supabase/server"

const DAY_MS = 24 * 60 * 60 * 1000

export const INVITATION_ANALYTICS = {
  /** Raw events are purged after this long, so it also caps the query range. */
  RETENTION_DAYS: 90,
  DEFAULT_DAYS: 30,
  DEFAULT_LIMIT: 50,
  MAX_LIMIT: 100,
  /** Without an Idempotency-Key, repeats in the same window count once. */
  FALLBACK_WINDOW_MS: 5 * 60 * 1000,
} as const

export type InvitationOutcome = "joined" | "rejected" | "failed"

type Counts = { total: number; joined: number; rejected: number; failed: number }

/** Shape returned by the get_invitation_analytics SQL function. */
export type InvitationAnalyticsRow = {
  totals: Counts
  code_count: number
  codes: Array<
    Counts & { invite_ref: string; status: string; created_at: string | null }
  >
}

/**
 * Builds the de-duplication key for one join attempt. It is scoped to the user
 * and code, so one caller's key can never suppress another caller's event. Only
 * the digest is stored, never its inputs.
 */
export function buildInvitationEventKey(params: {
  userId: string
  code: string
  idempotencyKey?: string | null
  now?: number
}): string {
  const clientKey = params.idempotencyKey?.trim()
  const attempt = clientKey
    ? ["key", clientKey]
    : [
        "window",
        Math.floor(
          (params.now ?? Date.now()) / INVITATION_ANALYTICS.FALLBACK_WINDOW_MS,
        ),
      ]

  return createHash("sha256")
    .update(JSON.stringify([params.userId, params.code.trim(), ...attempt]))
    .digest("hex")
}

/**
 * Maps a failed invite validation to an outcome. Missing (400) and unknown or
 * deleted (404) codes return null: they belong to no group, so nobody could be
 * shown the event.
 */
export function outcomeForInvalidInvite(status: number): InvitationOutcome | null {
  if (status === 410) return "rejected"
  if (status >= 500) return "failed"
  return null
}

/** Records one attempt. Never throws: analytics must not break joining. */
export async function recordInvitationEvent(
  eventKey: string,
  code: string,
  outcome: InvitationOutcome,
): Promise<void> {
  try {
    const { error } = await createAdminClient().rpc("record_invitation_event", {
      p_event_key: eventKey,
      p_code: code.trim(),
      p_outcome: outcome,
    })
    if (error) {
      console.error("[invitation-analytics] failed to record event:", error.code)
    }
  } catch {
    console.error("[invitation-analytics] failed to record event")
  }
}

/** Deletes raw events past retention. Never throws, so other cron work continues. */
export async function purgeExpiredInvitationEvents(
  now = Date.now(),
): Promise<{ success: boolean; deleted: number }> {
  const cutoff = new Date(
    now - INVITATION_ANALYTICS.RETENTION_DAYS * DAY_MS,
  ).toISOString()

  try {
    const { count, error } = await createAdminClient()
      .from("invitation_analytics_events")
      .delete({ count: "exact" })
      .lt("occurred_at", cutoff)
    if (error) throw error
    return { success: true, deleted: count ?? 0 }
  } catch (error) {
    console.error("[invitation-analytics] retention purge failed:", error)
    return { success: false, deleted: 0 }
  }
}

export function buildAnalyticsRange(days: number, now = Date.now()) {
  return {
    from: new Date(now - days * DAY_MS).toISOString(),
    to: new Date(now).toISOString(),
    days,
  }
}

function toStatistics({ total, joined, rejected, failed }: Counts) {
  return {
    totalAttempts: total,
    successfulJoins: joined,
    rejectedAttempts: rejected,
    failedAttempts: failed,
    conversionRate: total > 0 ? Math.round((joined / total) * 10000) / 10000 : 0,
  }
}

/** Maps fields explicitly, so a new database column is never exposed by accident. */
export function buildInvitationAnalyticsResponse(params: {
  groupId: string
  range: ReturnType<typeof buildAnalyticsRange>
  page: number
  limit: number
  row: InvitationAnalyticsRow
}) {
  const { groupId, range, page, limit, row } = params
  return {
    groupId,
    timeRange: range,
    statistics: toStatistics(row.totals),
    codes: row.codes.map((code) => ({
      inviteRef: code.invite_ref,
      status: code.status,
      createdAt: code.created_at,
      ...toStatistics(code),
    })),
    pagination: {
      page,
      limit,
      total: row.code_count,
      hasMore: page * limit < row.code_count,
    },
  }
}
