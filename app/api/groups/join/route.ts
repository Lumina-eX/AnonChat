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
import { notifyGroupAdded } from "@/lib/notifications/service";

export async function POST(request: NextRequest) {
  // Set once an invite code is being used, so unexpected errors are counted.
  let attempt: { eventKey: string; code: string } | null = null;

  try {
    const supabase = await createClient();

    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    if (!body) {
      return NextResponse.json(
        { error: "Request body is required" },
        { status: 400 },
      );
    }

    const { code } = body as { code?: string };

    if (typeof code === "string" && code.trim()) {
      attempt = {
        code,
        eventKey: buildInvitationEventKey({
          userId: user.id,
          code,
          idempotencyKey: request.headers.get("Idempotency-Key"),
        }),
      };
    }

    const validation = await validateInviteCode(supabase, code ?? "");

    if (!validation.valid) {
      const outcome = outcomeForInvalidInvite(validation.status);
      if (attempt && outcome) {
        await recordInvitationEvent(attempt.eventKey, attempt.code, outcome);
      }
      console.warn(
        `[groups/join] Invalid invite attempt — user: ${user.id}, code: ${
          code ?? "(none)"
        }, reason: ${validation.error}`,
      );
      return NextResponse.json(
        { error: validation.error },
        { status: validation.status },
      );
    }

    const { roomId, inviteCode } = validation;

    // Verify the group still exists
    const { data: group } = await supabase
      .from("rooms")
      .select("id, name")
      .eq("id", roomId)
      .maybeSingle();

    if (!group) {
      return NextResponse.json({ error: "Group not found" }, { status: 404 });
    }

    // Insert membership record
    const { data: membership, error: membershipError } = await supabase
      .from("room_members")
      .insert({ user_id: user.id, room_id: roomId })
      .select("user_id, room_id, joined_at")
      .single();

    if (membershipError) {
      // Unique constraint violation — user is already a member.
      // Not an analytics event: no join was attempted, and retries land here.
      if (membershipError.code === "23505") {
        console.info(
          `[groups/join] User ${user.id} is already a member of group ${roomId}`,
        );
        return NextResponse.json({
          success: true,
          message: "Already a member",
        });
      }
      throw membershipError;
    }

    if (attempt) {
      await recordInvitationEvent(attempt.eventKey, attempt.code, "joined");
    }

    // Atomically increment invite usage count (non-blocking on failure)
    await incrementInviteUseCount(supabase, inviteCode);

    console.info(
      `[groups/join] User ${user.id} joined group ${roomId} via invite code ${inviteCode}`,
    );

    const auditEvent = await recordGroupAuditEvent({
      supabase,
      groupId: roomId,
      eventType: "member_joined",
      actorUserId: user.id,
      targetUserId: user.id,
      metadata: {
        invite_code_used: inviteCode,
        membership_user_id: membership.user_id,
        membership_room_id: membership.room_id,
      },
    });

    const notification = await notifyGroupAdded(
      supabase,
      user.id,
      group.id,
      group.name,
    );

    if (!notification.delivered && notification.deliveryError) {
      console.warn(
        `[groups/join] Notification stored but realtime delivery failed for user ${user.id}: ${notification.deliveryError}`,
      );
    }

    return NextResponse.json({
      success: true,
      group: { id: group.id, name: group.name },
      membership: {
        user_id: membership.user_id,
        group_id: membership.room_id,
        joined_at: membership.joined_at,
      },
      audit: auditEvent ?? undefined,
      notification: notification.notification ?? undefined,
    });
  } catch (error) {
    console.error("[groups/join] POST /api/groups/join error:", error);
    // Ignored by the database if this attempt was already recorded as a join.
    if (attempt) {
      await recordInvitationEvent(attempt.eventKey, attempt.code, "failed");
    }
    return NextResponse.json(
      { error: "Failed to join group" },
      { status: 500 },
    );
  }
}
