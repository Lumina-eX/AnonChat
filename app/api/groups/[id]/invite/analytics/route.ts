/**
 * GET /api/groups/[id]/invite/analytics
 *
 * Aggregate invitation statistics for group owners and moderators.
 * See docs/INVITATION_ANALYTICS_API.md for the contract.
 */

import { createAdminClient, createClient } from "@/lib/supabase/server"
import { type NextRequest, NextResponse } from "next/server"
import { requireGroupRole } from "@/lib/middleware/group-roles"
import { resolveWalletFromUser } from "@/lib/auth/wallet-authorization"
import { parsePositiveInteger } from "@/lib/groups/message-statistics"
import {
  INVITATION_ANALYTICS,
  buildAnalyticsRange,
  buildInvitationAnalyticsResponse,
  type InvitationAnalyticsRow,
} from "@/lib/groups/invitation-analytics"

const MAX_PAGE = 100_000

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError) {
      return NextResponse.json(
        { error: "Unable to verify authentication" },
        { status: 401 },
      )
    }
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { id: groupId } = await params
    if (!groupId) {
      return NextResponse.json({ error: "Group ID is required" }, { status: 400 })
    }

    const { data: callerProfile, error: profileError } = await supabase
      .from("profiles")
      .select("id, wallet_address")
      .eq("id", user.id)
      .maybeSingle()

    if (profileError) {
      console.error("[groups/invite/analytics] profile lookup error:", profileError)
      return NextResponse.json(
        { error: "Failed to retrieve caller profile" },
        { status: 500 },
      )
    }

    const roleCheck = await requireGroupRole({
      supabase,
      groupId,
      minimumRole: "moderator",
      callerWallet: resolveWalletFromUser(user, callerProfile),
      userId: user.id,
    })
    if (roleCheck instanceof NextResponse) {
      return roleCheck
    }

    const { searchParams } = new URL(request.url)
    const days = Math.min(
      parsePositiveInteger(searchParams.get("days"), INVITATION_ANALYTICS.DEFAULT_DAYS),
      INVITATION_ANALYTICS.RETENTION_DAYS,
    )
    const limit = Math.min(
      parsePositiveInteger(searchParams.get("limit"), INVITATION_ANALYTICS.DEFAULT_LIMIT),
      INVITATION_ANALYTICS.MAX_LIMIT,
    )
    const page = Math.min(parsePositiveInteger(searchParams.get("page"), 1), MAX_PAGE)
    const range = buildAnalyticsRange(days)

    const { data, error } = await createAdminClient().rpc("get_invitation_analytics", {
      p_room_id: groupId,
      p_from: range.from,
      p_to: range.to,
      p_limit: limit,
      p_offset: (page - 1) * limit,
    })
    if (error) throw error

    return NextResponse.json(
      buildInvitationAnalyticsResponse({
        groupId,
        range,
        page,
        limit,
        row: data as InvitationAnalyticsRow,
      }),
    )
  } catch (error) {
    console.error("[groups/invite/analytics] GET error:", error)
    return NextResponse.json(
      { error: "Failed to fetch invitation analytics" },
      { status: 500 },
    )
  }
}
