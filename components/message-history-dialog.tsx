"use client"

import { useEffect, useState } from "react"
import * as Dialog from "@radix-ui/react-dialog"
import { AlertCircle, History, Loader2, RefreshCw, X } from "lucide-react"
import { cn } from "@/lib/utils"
import type { ChatMessage } from "@/components/chat-message-bubble"
import type { MessageRevisionHistory } from "@/lib/messages/revisions"

export interface MessageHistoryDialogProps {
  /** The message whose history to show; the dialog is open while non-null. */
  message: ChatMessage | null
  onOpenChange: (open: boolean) => void
  /** Injected in tests; defaults to the global fetch. */
  fetcher?: typeof fetch
}

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "unavailable" }
  | { kind: "ready"; history: MessageRevisionHistory }

interface VersionItem {
  key: string
  label: string
  content: string
  at: string
  isCurrent: boolean
}

function toVersionItems(history: MessageRevisionHistory): VersionItem[] {
  const items: VersionItem[] = history.revisions.map((revision, index) => ({
    key: `v${revision.version}`,
    label: index === 0 ? "Original" : `Version ${index + 1}`,
    content: revision.content,
    at: revision.createdAt,
    isCurrent: false,
  }))
  items.push({
    key: "current",
    label: `Version ${items.length + 1}`,
    content: history.current.content,
    at: history.current.editedAt ?? history.current.createdAt,
    isCurrent: true,
  })
  return items
}

/** Read-only viewer for the previous versions of one of your edited messages. */
export function MessageHistoryDialog({ message, onOpenChange, fetcher }: MessageHistoryDialogProps) {
  const messageId = message?.id ?? null
  const [state, setState] = useState<LoadState>({ kind: "loading" })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!messageId) return
    const controller = new AbortController()
    const doFetch = fetcher ?? fetch
    setState({ kind: "loading" })

    void (async () => {
      try {
        const res = await doFetch(`/api/messages/${encodeURIComponent(messageId)}/revisions`, {
          signal: controller.signal,
          cache: "no-store",
        })
        if (controller.signal.aborted) return
        if (res.status === 403 || res.status === 404) {
          setState({ kind: "unavailable" })
          return
        }
        if (!res.ok) {
          setState({ kind: "error", message: "We couldn't load the history of this message." })
          return
        }
        const history = (await res.json()) as MessageRevisionHistory
        if (!controller.signal.aborted) setState({ kind: "ready", history })
      } catch {
        if (!controller.signal.aborted) {
          setState({ kind: "error", message: "We couldn't load the history of this message." })
        }
      }
    })()

    return () => controller.abort()
  }, [messageId, fetcher, attempt])

  return (
    <Dialog.Root open={message !== null} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className={cn(
            // Mobile: bottom sheet.
            "fixed inset-x-0 bottom-0 z-50 flex max-h-[85vh] flex-col rounded-t-2xl",
            // Desktop: centered dialog.
            "sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-[calc(100%-2rem)] sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl",
            "border border-border/60 bg-card p-5 shadow-xl",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
          )}
        >
          <div className="mb-4 flex items-center justify-between gap-2 border-b border-border/60 pb-3">
            <div className="flex items-center gap-2">
              <History className="h-5 w-5 text-primary" aria-hidden="true" />
              <Dialog.Title className="text-sm font-semibold">Edit history</Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close edit history"
                className="rounded-md p-1 text-muted-foreground hover:bg-muted/40 hover:text-foreground"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="sr-only">
            Earlier versions of your message, oldest first. They are read-only.
          </Dialog.Description>

          <div className="min-h-0 flex-1 overflow-y-auto" data-testid="message-history-body">
            {state.kind === "loading" && (
              <div className="flex flex-col items-center justify-center gap-2 py-10 text-muted-foreground" role="status">
                <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
                <p className="text-xs">Loading history…</p>
              </div>
            )}

            {state.kind === "error" && (
              <div className="flex flex-col items-center gap-3 py-8 text-center" role="alert">
                <AlertCircle className="h-8 w-8 text-destructive" aria-hidden="true" />
                <p className="text-sm text-muted-foreground">{state.message}</p>
                <button
                  type="button"
                  onClick={() => setAttempt((n) => n + 1)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium hover:bg-muted/40"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Try again
                </button>
              </div>
            )}

            {state.kind === "unavailable" && (
              <div className="flex flex-col items-center gap-2 py-8 text-center" role="alert">
                <AlertCircle className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
                <p className="text-sm text-muted-foreground">History isn&apos;t available for this message.</p>
              </div>
            )}

            {state.kind === "ready" && state.history.revisions.length === 0 && (
              <p className="py-8 text-center text-sm text-muted-foreground" role="status">
                Earlier versions of this message weren&apos;t saved.
              </p>
            )}

            {state.kind === "ready" && state.history.revisions.length > 0 && (
              <ol aria-label="Message versions" className="space-y-3">
                {toVersionItems(state.history).map((item) => (
                  <li
                    key={item.key}
                    aria-current={item.isCurrent ? "true" : undefined}
                    className={cn(
                      "rounded-xl border p-3",
                      item.isCurrent ? "border-primary/70 bg-primary/5" : "border-border/60",
                    )}
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{item.label}</span>
                      {item.isCurrent && (
                        <span className="rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground">
                          Current
                        </span>
                      )}
                      <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{item.content}</p>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
