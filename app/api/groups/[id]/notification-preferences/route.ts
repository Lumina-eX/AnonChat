import { type NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getWalletAddressFromUser } from "@/lib/auth/wallet-owner";
import {
  getGroupNotificationMutedUntil,
  isGroupNotificationMuteActive,
  isGroupNotificationMuteDuration,
} from "@/lib/notifications/group-preferences";

type RouteContext = { params: Promise<{ id: string }> };
type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

async function authorizeGroupPreferenceAccess(
  groupId: string,
): Promise<
  | { supabase: SupabaseClient; userId: string }
  | { response: NextResponse }
> {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return { response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }

  const { data: room, error: roomError } = await supabase
    .from("rooms")
    .select("id, created_by, owner_wallet, is_private")
    .eq("id", groupId)
    .maybeSingle();

  if (roomError) throw roomError;
  if (!room) {
    return { response: NextResponse.json({ error: "Group not found" }, { status: 404 }) };
  }

  const walletAddress = getWalletAddressFromUser(user);
  let hasAccess =
    !room.is_private ||
    room.created_by === user.id ||
    (walletAddress !== null && room.owner_wallet === walletAddress);

  if (!hasAccess) {
    const { data: roomMembership, error: roomMembershipError } = await supabase
      .from("room_members")
      .select("id")
      .eq("room_id", groupId)
      .eq("user_id", user.id)
      .is("removed_at", null)
      .maybeSingle();

    if (roomMembershipError) throw roomMembershipError;
    hasAccess = Boolean(roomMembership);
  }

  if (!hasAccess && walletAddress) {
    const { data: walletMembership, error: walletMembershipError } = await supabase
      .from("group_membership")
      .select("id")
      .eq("group_id", groupId)
      .eq("wallet_address", walletAddress)
      .maybeSingle();

    if (walletMembershipError) throw walletMembershipError;
    hasAccess = Boolean(walletMembership);
  }

  if (!hasAccess) {
    return { response: NextResponse.json({ error: "Group access denied" }, { status: 403 }) };
  }

  return { supabase, userId: user.id };
}

export async function GET(
  _request: NextRequest,
  { params }: RouteContext,
) {
  try {
    const { id: groupId } = await params;
    if (!groupId) {
      return NextResponse.json({ error: "Group ID is required" }, { status: 400 });
    }

    const access = await authorizeGroupPreferenceAccess(groupId);
    if ("response" in access) return access.response;

    const { data, error } = await access.supabase
      .from("group_notification_preferences")
      .select("muted_until")
      .eq("user_id", access.userId)
      .eq("group_id", groupId)
      .maybeSingle();

    if (error) throw error;

    const muted = isGroupNotificationMuteActive(data?.muted_until);
    return NextResponse.json({
      muted,
      mutedUntil: muted ? data?.muted_until ?? null : null,
    });
  } catch (error) {
    console.error("[group-notification-preferences] GET failed:", error);
    return NextResponse.json(
      { error: "Failed to load group notification preferences" },
      { status: 500 },
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: RouteContext,
) {
  try {
    const { id: groupId } = await params;
    if (!groupId) {
      return NextResponse.json({ error: "Group ID is required" }, { status: 400 });
    }

    const access = await authorizeGroupPreferenceAccess(groupId);
    if ("response" in access) return access.response;

    const body = await request.json().catch(() => null);
    if (body?.duration === "unmuted") {
      const { error } = await access.supabase
        .from("group_notification_preferences")
        .delete()
        .eq("user_id", access.userId)
        .eq("group_id", groupId);

      if (error) throw error;
      return NextResponse.json({ muted: false, mutedUntil: null });
    }

    if (!isGroupNotificationMuteDuration(body?.duration)) {
      return NextResponse.json(
        { error: "Choose a supported mute duration." },
        { status: 400 },
      );
    }

    const mutedUntil = getGroupNotificationMutedUntil(body.duration);
    const { data, error } = await access.supabase
      .from("group_notification_preferences")
      .upsert(
        {
          user_id: access.userId,
          group_id: groupId,
          muted_until: mutedUntil,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,group_id" },
      )
      .select("muted_until")
      .single();

    if (error || !data) throw error ?? new Error("Preference update returned no row");

    return NextResponse.json({
      muted: true,
      mutedUntil: data.muted_until,
    });
  } catch (error) {
    console.error("[group-notification-preferences] PATCH failed:", error);
    return NextResponse.json(
      { error: "Failed to save group notification preferences" },
      { status: 500 },
    );
  }
}
