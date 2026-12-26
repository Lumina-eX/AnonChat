import { createClient } from "@/lib/supabase/server"
import { requireGroupRole } from "@/lib/middleware/group-roles"
import {
  isMessageReportStatus,
  normalizeMessageReportReason,
} from "@/lib/messages/report-policy"
import { type NextRequest, NextResponse } from "next/server"

const MESSAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 100

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: groupId } = await params
  if (!groupId) {
    return NextResponse.json({ error: "Group ID is required" }, { status: 400 })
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
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "A JSON request body is required" }, { status: 400 })
    }

    const messageId = "message_id" in body ? body.message_id : null
    const reason = normalizeMessageReportReason("reason" in body ? body.reason : null)
    if (typeof messageId !== "string" || !MESSAGE_ID_PATTERN.test(messageId)) {
      return NextResponse.json({ error: "message_id must be a UUID" }, { status: 400 })
    }
    if (!reason) {
      return NextResponse.json(
        { error: "reason must be between 10 and 1000 characters" },
        { status: 400 },
      )
    }

    const { data, error: submitError } = await supabase.rpc("submit_message_report", {
      p_group_id: groupId,
      p_message_id: messageId,
      p_reason: reason,
    })

    if (submitError?.code === "23505") {
      return NextResponse.json(
        { error: "You already have an active report for this message" },
        { status: 409 },
      )
    }
    if (submitError?.code === "P0002") {
      return NextResponse.json({ error: "Message not found" }, { status: 404 })
    }
    if (submitError?.code === "42501") {
      return NextResponse.json({ error: "Authentication is required" }, { status: 401 })
    }
    if (submitError?.code === "22023") {
      return NextResponse.json(
        { error: "reason must be between 10 and 1000 characters" },
        { status: 400 },
      )
    }
    if (submitError) throw submitError

    const report = Array.isArray(data) ? data[0] : data
    if (!report) {
      throw new Error("Report submission returned no report")
    }

    return NextResponse.json(
      {
        report: {
          id: report.id,
          group_id: report.group_id,
          message_id: report.message_id,
          reason: report.reason,
          status: report.status,
          created_at: report.created_at,
        },
      },
      { status: 201 },
    )
  } catch (error) {
    console.error(`[message-reports] POST group=${groupId} error:`, error)
    return NextResponse.json({ error: "Failed to submit message report" }, { status: 500 })
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: groupId } = await params
  if (!groupId) {
    return NextResponse.json({ error: "Group ID is required" }, { status: 400 })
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

    const roleCheck = await requireGroupRole({
      supabase,
      groupId,
      minimumRole: "moderator",
      userId: user.id,
    })
    if (roleCheck instanceof NextResponse) return roleCheck

    const { searchParams } = new URL(request.url)
    const rawLimit = searchParams.get("limit")
    const rawOffset = searchParams.get("offset")
    const limit = rawLimit === null ? DEFAULT_PAGE_SIZE : Number(rawLimit)
    const offset = rawOffset === null ? 0 : Number(rawOffset)
    const status = searchParams.get("status")

    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      return NextResponse.json({ error: "limit must be an integer between 1 and 100" }, { status: 400 })
    }
    if (!Number.isInteger(offset) || offset < 0) {
      return NextResponse.json({ error: "offset must be a non-negative integer" }, { status: 400 })
    }
    if (status !== null && !isMessageReportStatus(status)) {
      return NextResponse.json({ error: "Invalid report status filter" }, { status: 400 })
    }

    let reportQuery = supabase
      .from("message_reports")
      .select("id, group_id, message_id, reason, status, created_at, updated_at, reviewed_at")
      .eq("group_id", groupId)

    if (status) reportQuery = reportQuery.eq("status", status)
    reportQuery = reportQuery
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + limit)

    const { data: rows, error: reportsError } = await reportQuery
    if (reportsError) throw reportsError

    const hasMore = (rows ?? []).length > limit
    const reports = (rows ?? []).slice(0, limit)
    const messageIds = reports.map((report: { message_id: string }) => report.message_id)
    const reportIds = reports.map((report: { id: string }) => report.id)

    let messages: Array<{ id: string; content: string; created_at: string }> = []
    let events: Array<{
      report_id: string
      from_status: string
      to_status: string
      created_at: string
    }> = []

    if (messageIds.length > 0) {
      const now = new Date().toISOString()
      const { data, error } = await supabase
        .from("messages")
        .select("id, content, created_at")
        .eq("room_id", groupId)
        .in("id", messageIds)
        .or(`expires_at.is.null,expires_at.gt.${now}`)
        .or(`retention_expires_at.is.null,retention_expires_at.gt.${now}`)

      if (error) throw error
      messages = data ?? []

      const { data: eventRows, error: eventsError } = await supabase
        .from("message_report_events")
        .select("report_id, from_status, to_status, created_at")
        .eq("group_id", groupId)
        .in("report_id", reportIds)
        .order("created_at", { ascending: true })

      if (eventsError) throw eventsError
      events = eventRows ?? []
    }

    const messagesById = new Map(
      messages.map((message) => [message.id, message] as const),
    )
    const eventsByReportId = new Map<string, typeof events>()
    for (const event of events) {
      const history = eventsByReportId.get(event.report_id) ?? []
      history.push(event)
      eventsByReportId.set(event.report_id, history)
    }

    return NextResponse.json({
      reports: reports.map((report: {
        id: string
        group_id: string
        message_id: string
        reason: string
        status: string
        created_at: string
        updated_at: string
        reviewed_at: string | null
      }) => ({
        id: report.id,
        group_id: report.group_id,
        message_id: report.message_id,
        reason: report.reason,
        status: report.status,
        created_at: report.created_at,
        updated_at: report.updated_at,
        reviewed_at: report.reviewed_at,
        message: messagesById.get(report.message_id) ?? null,
        status_history: eventsByReportId.get(report.id) ?? [],
      })),
      has_more: hasMore,
      next_offset: hasMore ? offset + reports.length : null,
    })
  } catch (error) {
    console.error(`[message-reports] GET group=${groupId} error:`, error)
    return NextResponse.json({ error: "Failed to fetch message reports" }, { status: 500 })
  }
}
