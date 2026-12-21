"use client";

import React, { useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useFocusTrap } from "@/lib/a11y";
import { AlertTriangle, Copy, ListChecks, Loader2, Trash2, X } from "lucide-react";

export interface MessageSelectionToolbarProps {
  /** Messages currently selected (existing, loaded ones only). */
  selectedCount: number;
  /**
   * How many of the selected messages the current user owns and may delete.
   * When zero the delete action is hidden: there is nothing the backend
   * would allow us to remove.
   */
  deletableCount: number;
  /** True while a bulk delete request is in flight. */
  isDeleting?: boolean;
  /** Optional error surfaced by the last bulk action, if any. */
  error?: string | null;
  onCopySelected: () => void;
  onClearSelection: () => void;
  onExitSelectionMode: () => void;
  /** Called after the user confirms deletion in the dialog. */
  onDeleteSelected: () => void;
}

/**
 * Bulk-action toolbar shown while message selection mode is active and at
 * least one message is selected. Reports the selection size to screen readers
 * and offers copy / delete / clear actions.
 */
export function MessageSelectionToolbar({
  selectedCount,
  deletableCount,
  isDeleting = false,
  error = null,
  onCopySelected,
  onClearSelection,
  onExitSelectionMode,
  onDeleteSelected,
}: MessageSelectionToolbarProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);

  useFocusTrap(dialogRef, confirmOpen, {
    onEscape: () => setConfirmOpen(false),
    returnFocusRef: deleteButtonRef,
  });

  const mixedSelection = deletableCount > 0 && deletableCount < selectedCount;

  return (
    <section
      aria-label="Message selection actions"
      className="border-b border-border/70 bg-primary/5 px-4 sm:px-5 py-2.5 backdrop-blur-sm"
    >
      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
          <ListChecks className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {selectedCount === 1 ? "1 message selected" : `${selectedCount} messages selected`}
          </span>
          {mixedSelection && (
            <span className="text-muted-foreground font-normal">
              {deletableCount} deletable by you
            </span>
          )}
        </span>

        <div
          role="toolbar"
          aria-label="Bulk message actions"
          className="ml-auto flex flex-wrap items-center gap-1.5 sm:gap-2"
        >
          <button
            type="button"
            onClick={onCopySelected}
            disabled={selectedCount === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            Copy selected
          </button>

          {deletableCount > 0 && (
            <button
              ref={deleteButtonRef}
              type="button"
              onClick={() => setConfirmOpen(true)}
              disabled={isDeleting}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/20",
                isDeleting && "cursor-not-allowed opacity-60",
              )}
            >
              {isDeleting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {isDeleting ? "Deleting…" : "Delete selected"}
            </button>
          )}

          <button
            type="button"
            onClick={onClearSelection}
            disabled={selectedCount === 0 || isDeleting}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            Clear selection
          </button>

          <button
            type="button"
            onClick={onExitSelectionMode}
            disabled={isDeleting}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            Done
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-2 flex items-center gap-1 text-[11px] font-medium text-destructive">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}

      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div
            ref={dialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="bulk-delete-title"
            aria-describedby="bulk-delete-description"
            className="w-full max-w-sm rounded-2xl border border-border/70 bg-card p-4 shadow-xl"
          >
            <div className="flex items-start gap-3">
              <span className="rounded-full bg-destructive/10 p-2 text-destructive shrink-0" aria-hidden="true">
                <Trash2 className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <h2 id="bulk-delete-title" className="text-sm font-semibold text-foreground">
                  Delete selected messages?
                </h2>
                <p id="bulk-delete-description" className="mt-1 text-xs text-muted-foreground">
                  This permanently removes{" "}
                  {deletableCount === 1
                    ? "1 message you sent"
                    : `${deletableCount} messages you sent`}
                  {mixedSelection
                    ? `. Messages from other members (${selectedCount - deletableCount}) are not affected and stay in the group.`
                    : " from this group."}
                  {" "}
                  This cannot be undone.
                </p>
              </div>
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmOpen(false)}
                className="rounded-lg border border-border/80 px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmOpen(false);
                  onDeleteSelected();
                }}
                className="rounded-lg bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-opacity hover:opacity-90"
              >
                Delete {deletableCount === 1 ? "message" : "messages"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
