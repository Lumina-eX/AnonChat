import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createNotification } from "./service";

const { isMuted, pushRealtime, createAdminClient } = vi.hoisted(() => ({
  isMuted: vi.fn(),
  pushRealtime: vi.fn(),
  createAdminClient: vi.fn(() => ({})),
}));

vi.mock("./group-preferences", () => ({
  isGroupNotificationMuted: isMuted,
}));

vi.mock("./dispatch", () => ({
  pushNotificationRealtime: pushRealtime,
  pushMemberRemovalRealtime: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createAdminClient,
}));

describe("group notification mute delivery", () => {
  beforeEach(() => {
    isMuted.mockReset();
    pushRealtime.mockReset();
    createAdminClient.mockClear();
  });

  it("does not persist or dispatch a notification for a muted group", async () => {
    isMuted.mockResolvedValue(true);
    const from = vi.fn();

    const result = await createNotification(
      { from } as unknown as SupabaseClient,
      {
        userId: "user-1",
        groupId: "group-muted",
        type: "ownership_transferred",
        title: "Ownership transferred",
        body: "A group update",
      },
    );

    expect(result).toMatchObject({
      notification: null,
      delivered: false,
      deliveryError: null,
      suppressed: true,
    });
    expect(isMuted).toHaveBeenCalledWith({}, "user-1", "group-muted");
    expect(from).not.toHaveBeenCalled();
    expect(pushRealtime).not.toHaveBeenCalled();
  });
});
