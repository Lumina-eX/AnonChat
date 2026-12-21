import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MessageSelectionToolbar } from "./message-selection-toolbar";

afterEach(() => {
  cleanup();
});

function renderToolbar(overrides: Partial<React.ComponentProps<typeof MessageSelectionToolbar>> = {}) {
  const props = {
    selectedCount: 3,
    deletableCount: 2,
    onCopySelected: vi.fn(),
    onClearSelection: vi.fn(),
    onExitSelectionMode: vi.fn(),
    onDeleteSelected: vi.fn(),
    ...overrides,
  };
  render(<MessageSelectionToolbar {...props} />);
  return props;
}

describe("MessageSelectionToolbar", () => {
  it("reports the number of selected messages as text", () => {
    renderToolbar();
    expect(screen.getByText("3 messages selected")).toBeDefined();
    expect(screen.getByText("2 deletable by you")).toBeDefined();
  });

  it("uses a singular label for a single selected message", () => {
    renderToolbar({ selectedCount: 1, deletableCount: 1 });
    expect(screen.getByText("1 message selected")).toBeDefined();
  });

  it("exposes copy, clear-selection and exit actions", () => {
    const props = renderToolbar();
    fireEvent.click(screen.getByRole("button", { name: "Copy selected" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(props.onCopySelected).toHaveBeenCalledTimes(1);
    expect(props.onClearSelection).toHaveBeenCalledTimes(1);
    expect(props.onExitSelectionMode).toHaveBeenCalledTimes(1);
  });

  it("hides bulk delete when none of the selected messages are deletable", () => {
    renderToolbar({ deletableCount: 0 });
    expect(screen.queryByRole("button", { name: /delete selected/i })).toBeNull();
  });

  it("requires confirmation before deleting and reports what will be removed", () => {
    const props = renderToolbar();
    const deleteButton = screen.getByRole("button", { name: /delete selected/i });
    fireEvent.click(deleteButton);
    expect(props.onDeleteSelected).not.toHaveBeenCalled();

    const dialog = screen.getByRole("alertdialog", { name: "Delete selected messages?" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(screen.getByText(/2 messages you sent/)).toBeDefined();
    expect(screen.getByText(/Messages from other members \(1\)/)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Delete messages" }));
    expect(props.onDeleteSelected).toHaveBeenCalledTimes(1);
  });

  it("allows cancelling the deletion confirmation", () => {
    const props = renderToolbar();
    fireEvent.click(screen.getByRole("button", { name: /delete selected/i }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.onDeleteSelected).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("disables destructive actions while a deletion is in flight", () => {
    renderToolbar({ isDeleting: true });
    expect(screen.getByText("Deleting…")).toBeDefined();
    expect(
      (screen.getByRole("button", { name: /deleting…/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Clear selection" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("surfaces bulk-action errors as an alert", () => {
    renderToolbar({ error: "Some messages could not be deleted." });
    expect(screen.getByRole("alert").textContent).toContain("Some messages could not be deleted.");
  });
});
