import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  getGroupNotificationMutedUntil,
  isGroupNotificationMuteActive,
  isGroupNotificationMuted,
} from "./group-preferences";

describe("group notification preferences", () => {
  it("computes each supported expiration from the save time", () => {
    const now = Date.parse("2026-12-25T00:00:00.000Z");

    expect(getGroupNotificationMutedUntil("one_hour", now)).toBe(
      "2026-12-25T01:00:00.000Z",
    );
    expect(getGroupNotificationMutedUntil("eight_hours", now)).toBe(
      "2026-12-25T08:00:00.000Z",
    );
    expect(getGroupNotificationMutedUntil("one_day", now)).toBe(
      "2026-12-26T00:00:00.000Z",
    );
    expect(getGroupNotificationMutedUntil("indefinite", now)).toBeNull();
  });

  it("treats expiry as unmuted and a null expiry as indefinite", () => {
    const now = Date.parse("2026-12-25T00:00:00.000Z");

    expect(isGroupNotificationMuteActive(null, now)).toBe(true);
    expect(isGroupNotificationMuteActive("2026-12-25T00:00:01.000Z", now)).toBe(true);
    expect(isGroupNotificationMuteActive("2026-12-25T00:00:00.000Z", now)).toBe(false);
    expect(isGroupNotificationMuteActive("2026-12-24T23:59:59.000Z", now)).toBe(false);
    expect(isGroupNotificationMuteActive(undefined, now)).toBe(false);
  });

  it("looks up preferences by both user and group independently", async () => {
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn()
        .mockResolvedValueOnce({ data: { muted_until: null }, error: null })
        .mockResolvedValueOnce({ data: null, error: null }),
    };
    const supabase = {
      from: vi.fn(() => query),
    } as unknown as SupabaseClient;

    await expect(
      isGroupNotificationMuted(supabase, "user-1", "group-a"),
    ).resolves.toBe(true);
    await expect(
      isGroupNotificationMuted(supabase, "user-1", "group-b"),
    ).resolves.toBe(false);

    expect(supabase.from).toHaveBeenCalledTimes(2);
    expect(query.eq.mock.calls).toEqual([
      ["user_id", "user-1"],
      ["group_id", "group-a"],
      ["user_id", "user-1"],
      ["group_id", "group-b"],
    ]);
  });
});
