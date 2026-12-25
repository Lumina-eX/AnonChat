import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pushMemberRemovalRealtime } from "./dispatch";

const { isMuted, createAdminClient } = vi.hoisted(() => ({
  isMuted: vi.fn(),
  createAdminClient: vi.fn(() => ({})),
}));

vi.mock("./group-preferences", () => ({
  isGroupNotificationMuted: isMuted,
}));

vi.mock("@/lib/supabase/server", () => ({
  createAdminClient,
}));

describe("group-scoped realtime notification dispatch", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    isMuted.mockReset().mockResolvedValue(true);
    createAdminClient.mockClear();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not dispatch a group-removal notification when muted", async () => {
    await expect(
      pushMemberRemovalRealtime("user-1", "group-a", {
        targetWallet: "GABC",
        removedBy: "user-2",
      }),
    ).resolves.toMatchObject({
      delivered: false,
      error: null,
      suppressed: true,
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
