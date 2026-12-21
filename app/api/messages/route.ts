import { createClient } from "@/lib/supabase/server"
import { recordGroupAuditEvent } from "@/lib/blockchain/audit"
import {
  checkAndConsumeWalletMessageSlot,
  formatRateLimitWindow,
  getWalletRateLimitKey,
  resolveWalletMessageRatePolicy,
} from "@/lib/wallet-message-rate-limit"
import { getRoomTTL } from "@/lib/ephemeral-cleanup"
import { type NextRequest, NextResponse } from "next/server"
import { validateMessage, ValidationErrorType } from "@/lib/middleware/message-validation"
import { insertMessageIdempotent } from "@/lib/messages/idempotency"
import { isMessageRowLive, MAX_BULK_DELETE_IDS } from "@/lib/messages/bulk-delete"

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient()

    const { searchParams } = new URL(request.url)
    const roomId = searchParams.get("room_id")
    const limit = Number.parseInt(searchParams.get("limit") || "50")
    const offset = Number.parseInt(searchParams.get("offset") || "0")

    if (!roomId) {
      return NextResponse.json({ error: "room_id is required" }, { status: 400 })
    }

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized. You must be logged in to view messages." }, { status: 401 })
    }

    // Verify user is a member of this room
    const { data: membership, error: memberErr } = await supabase
      .from("room_members")
      .select("id, removed_at")
      .eq("room_id", roomId)
      .eq("user_id", user.id)
      .maybeSingle()

    if (memberErr) throw memberErr

    if (!membership) {
      return NextResponse.json({ error: "Forbidden. You are not a member of this room." }, { status: 403 })
    }

    if (membership.removed_at) {
      return NextResponse.json({ error: "Forbidden. You have been removed from this room." }, { status: 403 })
    }

    const now = new Date().toISOString()
    const { data, error } = await supabase
      .from("messages")
      .select("*, profiles(display_name, avatar_url)")
      .eq("room_id", roomId)
      .or(`expires_at.is.null,expires_at.gt.${now}`)
      .or(`retention_expires_at.is.null,retention_expires_at.gt.${now}`)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1)

    if (error) throw error

    // Never expose the link to a forwarded message's source: it belongs to a
    // group the destination's members may not have access to.
    const messages = (data || []).map(
      ({ forwarded_from_message_id: _source, ...message }: Record<string, unknown>) => message,
    )

    return NextResponse.json({ messages })
  } catch (error) {
    console.error("[v0] GET /api/messages error:", error)
    return NextResponse.json({ error: "Failed to fetch messages" }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json()
    const { id, status } = body

    if (!id || !status) {
      return NextResponse.json({ error: "id and status are required" }, { status: 400 })
    }

    // Only allow updating to certain statuses
    if (!["sent", "delivered", "read"].includes(status)) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 })
    }

    // Verify message exists and user has access (implicitly via RLS or explicit check)
    // For simplicity and matching existing patterns, we'll just attempt the update
    // Supabase RLS should handle permission if configured
    const { data, error } = await supabase
      .from("messages")
      .update({ status })
      .eq("id", id)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
      .or(`retention_expires_at.is.null,retention_expires_at.gt.${new Date().toISOString()}`)
      .select()

    if (error) throw error

    if (!data || data.length === 0) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 })
    }

    return NextResponse.json({ message: data[0], success: true })
  } catch (error) {
    console.error("[v0] PATCH /api/messages error:", error)
    return NextResponse.json({ error: "Failed to update message status" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json()
    const { id, content, editWindowMinutes } = body

    if (!id || typeof content !== "string") {
      return NextResponse.json({ error: "id and content are required" }, { status: 400 })
    }

    // Validate message content for edits
    const validation = validateMessage({ content, id }, 'http')
    if (!validation.isValid) {
      const statusCode = validation.error?.type === ValidationErrorType.MESSAGE_TOO_LONG ? 413 : 400
      return NextResponse.json(
        {
          error: validation.error?.message,
          type: validation.error?.type,
          details: validation.error?.details,
        },
        { status: statusCode }
      )
    }

    // Use sanitized content
    const sanitizedContent = validation.sanitized?.content || content

    const windowMinutes = Number(editWindowMinutes ?? process.env.MESSAGE_EDIT_WINDOW_MINUTES ?? 5)
    const windowMs = windowMinutes * 60 * 1000

    const { data: existing, error: fetchErr } = await supabase
      .from("messages")
      .select("id, user_id, created_at")
      .eq("id", id)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
      .or(`retention_expires_at.is.null,retention_expires_at.gt.${new Date().toISOString()}`)
      .maybeSingle()

    if (fetchErr) throw fetchErr
    if (!existing) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 })
    }

    if (existing.user_id !== user.id) {
      return NextResponse.json({ error: "Forbidden. You can only edit your own messages." }, { status: 403 })
    }

    const createdAt = new Date(existing.created_at as string).getTime()
    const now = Date.now()
    const elapsedMs = now - createdAt

    if (elapsedMs < 0 || elapsedMs > windowMs) {
      return NextResponse.json(
        {
          error: "Edit window expired",
          code: "EDIT_WINDOW_EXPIRED",
          elapsedMs,
          windowMs,
        },
        { status: 403 },
      )
    }

    const { data, error } = await supabase
      .from("messages")
      .update({
        content: sanitizedContent,
        edited_at: new Date(now).toISOString(),
      })
      .eq("id", id)
      .select()

    if (error) throw error
    if (!data || data.length === 0) {
      return NextResponse.json({ error: "Failed to update message" }, { status: 500 })
    }

    return NextResponse.json({ message: data[0], success: true })
  } catch (error) {
    console.error("[v0] PUT /api/messages error:", error)
    return NextResponse.json({ error: "Failed to edit message" }, { status: 500 })
  }
}

/**
 * DELETE /api/messages — bulk delete messages owned by the caller.
 *
 * Body: { ids: string[] }
 *
 * Only messages authored by the authenticated user are removed. Ids the
 * caller does not own (or that no longer exist / already expired) are skipped
 * and reported back so the client can keep them visible and protected.
 */
export async function DELETE(request: NextRequest) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json().catch(() => null)
    const ids = body?.ids

    if (!Array.isArray(ids) || ids.length === 0) {
      return NextResponse.json(
        { error: "ids must be a non-empty array of message ids" },
        { status: 400 },
      )
    }

    const uniqueIds = Array.from(new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0)))

    if (uniqueIds.length === 0) {
      return NextResponse.json({ error: "ids must contain at least one valid message id" }, { status: 400 })
    }

    if (uniqueIds.length > MAX_BULK_DELETE_IDS) {
      return NextResponse.json(
        {
          error: `Too many message ids. Bulk deletion accepts at most ${MAX_BULK_DELETE_IDS} messages per request.`,
          code: "TOO_MANY_IDS",
          limit: MAX_BULK_DELETE_IDS,
        },
        { status: 400 },
      )
    }

    const { data: rows, error: fetchErr } = await supabase
      .from("messages")
      .select("id, user_id, expires_at, retention_expires_at")
      .in("id", uniqueIds)

    if (fetchErr) throw fetchErr

    const deletableIds = (rows || [])
      .filter((row: { user_id?: string | null }) => row.user_id === user.id)
      .filter((row: { expires_at?: string | null; retention_expires_at?: string | null }) => isMessageRowLive(row))
      .map((row: { id: string }) => row.id)

    const skippedIds = uniqueIds.filter((id) => !deletableIds.includes(id))

    if (deletableIds.length === 0) {
      return NextResponse.json(
        {
          success: true,
          deleted_ids: [],
          skipped_ids: skippedIds,
          deleted_count: 0,
          skipped_count: skippedIds.length,
        },
        { status: 200 },
      )
    }

    const { error: deleteErr } = await supabase
      .from("messages")
      .delete()
      .in("id", deletableIds)

    if (deleteErr) throw deleteErr

    return NextResponse.json(
      {
        success: true,
        deleted_ids: deletableIds,
        skipped_ids: skippedIds,
        deleted_count: deletableIds.length,
        skipped_count: skippedIds.length,
      },
      { status: 200 },
    )
  } catch (error) {
    console.error("[v0] DELETE /api/messages error:", error)
    return NextResponse.json({ error: "Failed to delete messages" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json()
    const {
      room_id,
      content,
      is_ephemeral = false,
      reply_to_id = null,
      // Optional client-generated UUID. When provided, the server will return
      // the existing message instead of inserting a duplicate on retries.
      idempotency_key,
    } = body

    if (!room_id || !content) {
      return NextResponse.json({ error: "room_id and content are required" }, { status: 400 })
    }

    // Validate message content (idempotency_key passes through as an optional field)
    const validation = validateMessage(
      { content, roomId: room_id, ...(idempotency_key ? { idempotency_key } : {}) },
      "http",
    )
    if (!validation.isValid) {
      const statusCode = validation.error?.type === ValidationErrorType.MESSAGE_TOO_LONG ? 413 : 400
      return NextResponse.json(
        {
          error: validation.error?.message,
          type: validation.error?.type,
          details: validation.error?.details,
        },
        { status: statusCode },
      )
    }

    // Use sanitized content
    const sanitizedContent = validation.sanitized?.content || content

    const walletKey = getWalletRateLimitKey(user)
    const policy = resolveWalletMessageRatePolicy(walletKey, room_id)
    const rate = await checkAndConsumeWalletMessageSlot(walletKey, room_id, policy)
    if (!rate.allowed) {
      console.warn(
        `[wallet-msg-rate-limit] violation limit=${policy.limit} windowSec=${policy.windowSec} walletPrefix=${walletKey.slice(0, 10)} room_id=${room_id}`,
      )
      return NextResponse.json(
        {
          error: "Rate limit exceeded",
          limit: policy.limit,
          window: formatRateLimitWindow(policy.windowSec),
        },
        { status: 429 },
      )
    }

    const { data: membership, error: memberErr } = await supabase
      .from("room_members")
      .select("id, removed_at")
      .eq("room_id", room_id)
      .eq("user_id", user.id)
      .maybeSingle()

    if (memberErr) throw memberErr

    if (membership?.removed_at) {
      return NextResponse.json(
        { error: "You have been removed from this room and cannot send messages" },
        { status: 403 },
      )
    }

    if (!membership) {
      const { data: insertedMembership, error: insertMemberErr } = await supabase
        .from("room_members")
        .insert({
          room_id,
          user_id: user.id,
        })
        .select("id")
        .single()
      if (insertMemberErr) throw insertMemberErr

      await recordGroupAuditEvent({
        supabase,
        groupId: room_id,
        eventType: "member_joined",
        actorUserId: user.id,
        targetUserId: user.id,
        metadata: {
          membership_id: insertedMembership?.id ?? null,
          source: "message_send_auto_join",
        },
      })
    }

    // Prepare message data
    const messageData: Record<string, unknown> = {
      user_id: user.id,
      room_id,
      content: sanitizedContent,
      is_encrypted: false,
      status: "sent",
    }

    if (reply_to_id) {
      messageData.reply_to_id = reply_to_id
    }

    // Handle ephemeral messages
    if (is_ephemeral) {
      const ttl = await getRoomTTL(room_id)
      messageData.is_ephemeral = true
      messageData.expires_at = new Date(Date.now() + ttl * 1000).toISOString()
    }

    const { data: retentionPolicy, error: retentionPolicyError } = await supabase
      .from("message_retention_policies")
      .select("enabled, retention_seconds")
      .eq("room_id", room_id)
      .maybeSingle()

    if (retentionPolicyError) throw retentionPolicyError
    if (retentionPolicy?.enabled) {
      messageData.retention_expires_at = new Date(
        Date.now() + retentionPolicy.retention_seconds * 1000,
      ).toISOString()
    }

    // Attach idempotency key when the client provided one
    if (idempotency_key) {
      messageData.idempotency_key = idempotency_key
    }

    // --- Idempotent insert ---
    // insertMessageIdempotent performs a pre-check for the key, then inserts.
    // On a concurrent collision (race condition) it catches the 23505 unique
    // violation and returns the winning row, so the client always receives a
    // valid message object regardless of how many retries were made.
    const { message: savedMessage, isDuplicate, error: insertError } =
      await insertMessageIdempotent(supabase, messageData as any, "http")

    if (insertError || !savedMessage) {
      throw new Error(insertError ?? "Insert returned no data")
    }

    // 200 for duplicate (idempotent replay), 201 for new creation
    const status = isDuplicate ? 200 : 201
    return NextResponse.json({ message: savedMessage, success: true, duplicate: isDuplicate }, { status })
  } catch (error) {
    console.error("[v0] POST /api/messages error:", error)
    return NextResponse.json({ error: "Failed to create message" }, { status: 500 })
  }
}
