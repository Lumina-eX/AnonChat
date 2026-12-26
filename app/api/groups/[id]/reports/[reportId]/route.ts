import { createClient } from "@/lib/supabase/server"
import { requireGroupRole } from "@/lib/middleware/group-roles"
import { isMessageReportStatus } from "@/lib/messages/report-policy"
import { type NextRequest, NextResponse } from "next/server"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; reportId: string }> },
) {
  const { id: groupId, reportId } = await params
  if (!groupId || !reportId || !UUID_PATTERN.test(reportId)) {
    return NextResponse.json({ error: "Group ID and report ID are required" }, { status: 400 })
  }

  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json().catch(() => null)
    const status = body && typeof body === "object" && "status" in body
      ? body.status
      : null
    if (!isMessageReportStatus(status)) {
      return NextResponse.json(
        { error: "status must be open, in_review, resolved, or dismissed" },
        { status: 400 },
      )
    }

    const roleCheck = await requireGroupRole({
      supabase,
      groupId,
      minimumRole: "moderator",
      userId: user.id,
    })
    if (roleCheck instanceof NextResponse) return roleCheck

    const { data, error } = await supabase.rpc("transition_message_report_status", {
      p_group_id: groupId,
      p_report_id: reportId,
      p_status: status,
    })

    if (error?.code === "P0002") {
      return NextResponse.json({ error: "Message report not found" }, { status: 404 })
    }
    if (error?.code === "42501") {
      return NextResponse.json({ error: "Only group moderators and owners can review reports" }, { status: 403 })
    }
    if (error?.code === "22023") {
      return NextResponse.json({ error: "Invalid message report status transition" }, { status: 409 })
    }
    if (error) throw error

    const report = Array.isArray(data) ? data[0] : data
    if (!report) {
      throw new Error("Report status transition returned no report")
    }

    return NextResponse.json({ report })
  } catch (error) {
    console.error(`[message-reports] PATCH group=${groupId} report=${reportId} error:`, error)
    return NextResponse.json({ error: "Failed to update message report" }, { status: 500 })
  }
}
