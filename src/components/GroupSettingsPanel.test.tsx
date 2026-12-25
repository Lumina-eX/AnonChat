import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { GroupSettingsPanel } from "./GroupSettingsPanel";

const response = (data: unknown, ok = true) =>
  ({ ok, json: async () => data }) as Response;

describe("GroupSettingsPanel notification preferences", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("saves the selected mute duration and updates the sidebar immediately", async () => {
    const onMutedChange = vi.fn();
    const mutedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    fetchMock
      .mockResolvedValueOnce(response({ muted: false, mutedUntil: null }))
      .mockResolvedValueOnce(response({ muted: true, mutedUntil }));

    render(
      <GroupSettingsPanel
        isOpen
        onClose={vi.fn()}
        roomName="Group A"
        groupId="group-a"
        onMutedChange={onMutedChange}
      />,
    );

    await screen.findByText("Notifications for this group are on.");
    fireEvent.change(screen.getByLabelText("Mute duration"), {
      target: { value: "eight_hours" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Mute notifications" }));

    await waitFor(() =>
      expect(onMutedChange).toHaveBeenCalledWith(
        "group-a",
        true,
        mutedUntil,
      ),
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/groups/group-a/notification-preferences",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ duration: "eight_hours" }),
      }),
    );
    expect(screen.getByText(/Muted until/)).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Group notifications muted.");
  });

  it("keeps the saved UI state when an update fails", async () => {
    const onMutedChange = vi.fn();
    fetchMock
      .mockResolvedValueOnce(response({ muted: false, mutedUntil: null }))
      .mockResolvedValueOnce(response({ error: "Unable to save preference" }, false));

    render(
      <GroupSettingsPanel
        isOpen
        onClose={vi.fn()}
        roomName="Group B"
        groupId="group-b"
        onMutedChange={onMutedChange}
      />,
    );

    await screen.findByText("Notifications for this group are on.");
    fireEvent.click(screen.getByRole("button", { name: "Mute notifications" }));

    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Unable to save preference",
    );
    expect(screen.getByText("Notifications for this group are on.")).toBeDefined();
    expect(onMutedChange).not.toHaveBeenCalledWith("group-b", true, expect.anything());
  });

  it("allows an existing mute to be removed", async () => {
    const onMutedChange = vi.fn();
    fetchMock
      .mockResolvedValueOnce(response({ muted: true, mutedUntil: null }))
      .mockResolvedValueOnce(response({ muted: false, mutedUntil: null }));

    render(
      <GroupSettingsPanel
        isOpen
        onClose={vi.fn()}
        roomName="Group C"
        groupId="group-c"
        onMutedChange={onMutedChange}
      />,
    );

    await screen.findByText("Muted indefinitely.");
    fireEvent.click(screen.getByRole("button", { name: "Unmute group" }));
    await waitFor(() =>
      expect(onMutedChange).toHaveBeenCalledWith("group-c", false, null),
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/groups/group-c/notification-preferences",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ duration: "unmuted" }),
      }),
    );
    expect(screen.getByText("Notifications for this group are on.")).toBeDefined();
  });
});
