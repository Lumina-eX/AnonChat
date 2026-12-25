import type { SupabaseClient } from "@supabase/supabase-js";

export const GROUP_NOTIFICATION_MUTE_DURATIONS = {
  one_hour: 60 * 60 * 1000,
  eight_hours: 8 * 60 * 60 * 1000,
  one_day: 24 * 60 * 60 * 1000,
} as const;

export type GroupNotificationMuteDuration =
  | keyof typeof GROUP_NOTIFICATION_MUTE_DURATIONS
  | "indefinite";

export function isGroupNotificationMuteDuration(
  value: unknown,
): value is GroupNotificationMuteDuration {
  return value === "one_hour" || value === "eight_hours" ||
    value === "one_day" || value === "indefinite";
}

export function getGroupNotificationMutedUntil(
  duration: GroupNotificationMuteDuration,
  now = Date.now(),
): string | null {
  if (duration === "indefinite") return null;
  return new Date(now + GROUP_NOTIFICATION_MUTE_DURATIONS[duration]).toISOString();
}

export function isGroupNotificationMuteActive(
  mutedUntil: string | null | undefined,
  now = Date.now(),
): boolean {
  if (mutedUntil === undefined) return false;
  if (mutedUntil === null) return true;
  const expiration = Date.parse(mutedUntil);
  return Number.isFinite(expiration) && expiration > now;
}

export async function isGroupNotificationMuted(
  supabase: SupabaseClient,
  userId: string,
  groupId: string,
  now = Date.now(),
): Promise<boolean> {
  const { data, error } = await supabase
    .from("group_notification_preferences")
    .select("muted_until")
    .eq("user_id", userId)
    .eq("group_id", groupId)
    .maybeSingle();

  if (error) throw error;
  return isGroupNotificationMuteActive(data?.muted_until, now);
}
