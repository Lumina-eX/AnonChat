import { createClient } from "@/lib/supabase/server";
import { type NextRequest, NextResponse } from "next/server";
import {
  validateInviteCode,
  incrementInviteUseCount,
} from "@/lib/groups/invite";
import {
  buildInvitationEventKey,
  outcomeForInvalidInvite,
  recordInvitationEvent,
} from "@/lib/groups/invitation-analytics";
import { recordGroupAuditEvent } from "@/lib/blockchain/audit";
import { insertRoomActivity } from "@/lib/activity/room-activity";
import { notifyGroupAdded } from "@/lib/notifications/service";
import { type SupabaseClient } from "@supabase/supabase-js";

export async function POST(request: NextRequest) {
  // Set once an invite code is being used, so unexpected errors are counted.
  let attempt: { eventKey: string; code: string } | null = null;

  try {
    const supabase = await createClient();

    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await request.json();
    const { inviteCode, groupId } = body as {
      inviteCode?: string;
      groupId?: string;
    };

    if (!inviteCode && !groupId) {
      return NextResponse.json(
        { error: "inviteCode or groupId is required" },
        { status: 400 },
      );
    }

    let roomId: string | undefined = groupId;
    let validatedCode: string | undefined;

    if (inviteCode) {
      if (typeof inviteCode === "string" && inviteCode.trim()) {
        attempt = {
          code: inviteCode,
          eventKey: buildInvitationEventKey({
            userId: user.id,
            code: inviteCode,
            idempotencyKey: request.headers.get("Idempotency-Key"),
          }),
        };
      }

      const validation = await validateInviteCode(supabase, inviteCode);

      if (!validation.valid) {
        const outcome = outcomeForInvalidInvite(validation.status);
        if (attempt && outcome) {
          await recordInvitationEvent(attempt.eventKey, attempt.code, outcome);
        }
        console.warn(
          `[rooms/join] Invalid invite attempt — user: ${user.id}, code: ${inviteCode}, reason: ${validation.error}`,
        );
        return NextResponse.json(
          { error: validation.error },
          { status: validation.status },
        );
      }

      roomId = validation.roomId;
      validatedCode = validation.inviteCode;
    }

    if (!roomId) {
      return NextResponse.json({ error: "Room not found" }, { status: 404 });
    }

    // verify room exists
    const { data: room } = await supabase
      .from("rooms")
      .select("id, name")
      .eq("id", roomId)
      .maybeSingle();
    if (!room)
      return NextResponse.json({ error: "Room not found" }, { status: 404 });

    // insert membership
    const { data: membership, error: membershipError } = await supabase
      .from("room_members")
      .insert({ user_id: user.id, room_id: roomId })
      .select();

    if (membershipError) {
      // unique violation -> already a member.
      // Not an analytics event: no join was attempted, and retries land here.
      if (membershipError.code === "23505") {
        return NextResponse.json({
          message: "Already a member",
          success: true,
        });
      }
      throw membershipError;
    }

    if (attempt) {
      await recordInvitationEvent(attempt.eventKey, attempt.code, "joined");
    }

    // Best-effort: log the join event (separate from chat messages)
    try {
      await insertRoomActivity(supabase as unknown as SupabaseClient, {
        room_id: roomId,
        event_type: "user_joined",
        actor_user_id: user.id,
        metadata: { via: validatedCode ? "invite" : "direct" },
      });
    } catch (e) {
      console.warn("[activity] failed to insert user_joined log", e);
    }

    if (validatedCode) {
      await incrementInviteUseCount(supabase, validatedCode);
      console.info(
        `[rooms/join] User ${user.id} joined room ${roomId} via invite code ${validatedCode}`,
      );
    }

    const auditEvent = await recordGroupAuditEvent({
      supabase,
      groupId: roomId as string,
      eventType: "member_joined",
      actorUserId: user.id,
      targetUserId: user.id,
      metadata: {
        invite_code_used: validatedCode ?? null,
        membership_id: membership?.[0]?.id ?? null,
      },
    });

    const notification = await notifyGroupAdded(
      supabase,
      user.id,
      roomId,
      room.name,
    );

    if (!notification.delivered && notification.deliveryError) {
      console.warn(
        `[rooms/join] Notification stored but realtime delivery failed for user ${user.id}: ${notification.deliveryError}`,
      );
    }

    return NextResponse.json({
      success: true,
      membership: membership?.[0],
      audit: auditEvent ?? undefined,
      notification: notification.notification ?? undefined,
    });
  } catch (error) {
    console.error("POST /api/rooms/join error:", error);
    // Ignored by the database if this attempt was already recorded as a join.
    if (attempt) {
      await recordInvitationEvent(attempt.eventKey, attempt.code, "failed");
    }
    return NextResponse.json({ error: "Failed to join room" }, { status: 500 });
  }
}
