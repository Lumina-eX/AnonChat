import { createClient } from "@/lib/supabase/server"
import { buildRevisionHistory, type MessageRevisionRow } from "@/lib/messages/revisions"
import { type NextRequest, NextResponse } from "next/server"

/**
 * GET /api/messages/[messageId]/revisions
 * Returns the current text of one of the caller's own messages plus its stored
 * previous versions, oldest first. See docs/MESSAGE_EDIT_HISTORY.md.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ messageId: string }> },
) {
  try {
    const { messageId } = await params
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    if (!messageId) {
      return NextResponse.json({ error: "Message ID is required" }, { status: 400 })
    }

    const now = new Date().toISOString()
    const { data: message, error: messageError } = await supabase
      .from("messages")
      .select("id, room_id, user_id, content, created_at, edited_at")
      .eq("id", messageId)
      .or(`expires_at.is.null,expires_at.gt.${now}`)
      .or(`retention_expires_at.is.null,retention_expires_at.gt.${now}`)
      .maybeSingle()

    if (messageError) throw messageError

    if (!message) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 })
    }

    if (message.user_id !== user.id) {
      return NextResponse.json(
        { error: "You can only view the history of your own messages." },
        { status: 403 },
      )
    }

    const { data: membership, error: memberError } = await supabase
      .from("room_members")
      .select("id, removed_at")
      .eq("room_id", message.room_id)
      .eq("user_id", user.id)
      .maybeSingle()

    if (memberError) throw memberError

    if (!membership) {
      return NextResponse.json({ error: "Forbidden. You are not a member of this room." }, { status: 403 })
    }

    if (membership.removed_at) {
      return NextResponse.json({ error: "Forbidden. You have been removed from this room." }, { status: 403 })
    }

    const { data: rows, error: revisionsError } = await supabase
      .from("message_revisions")
      .select("version, content, version_created_at, replaced_at")
      .eq("message_id", messageId)
      .order("version", { ascending: true })

    if (revisionsError) throw revisionsError

    return NextResponse.json(
      buildRevisionHistory(message, (rows ?? []) as MessageRevisionRow[]),
      { status: 200, headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    console.error("[v0] GET /api/messages/[messageId]/revisions error:", error)
    return NextResponse.json({ error: "Failed to load message history" }, { status: 500 })
  }
}
