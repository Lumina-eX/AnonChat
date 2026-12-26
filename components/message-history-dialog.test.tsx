import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MessageHistoryDialog } from "./message-history-dialog"
import type { ChatMessage } from "./chat-message-bubble"
import type { MessageRevisionHistory } from "@/lib/messages/revisions"

afterEach(() => {
  cleanup()
})

const message: ChatMessage = {
  id: "msg-1",
  author: "me",
  text: "third",
  time: "10:02",
  status: "read",
  editedAt: "2026-12-20T10:02:00.000Z",
  revisionCount: 2,
}

const history: MessageRevisionHistory = {
  messageId: "msg-1",
  current: { content: "third", editedAt: "2026-12-20T10:02:00.000Z", createdAt: "2026-12-20T10:00:00.000Z" },
  revisions: [
    { version: 1, content: "first", createdAt: "2026-12-20T10:00:00.000Z", replacedAt: "2026-12-20T10:01:00.000Z" },
    { version: 2, content: "second", createdAt: "2026-12-20T10:01:00.000Z", replacedAt: "2026-12-20T10:02:00.000Z" },
  ],
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function renderDialog(fetcher: typeof fetch, onOpenChange = vi.fn()) {
  render(<MessageHistoryDialog message={message} onOpenChange={onOpenChange} fetcher={fetcher} />)
  return onOpenChange
}

describe("MessageHistoryDialog", () => {
  it("shows a loading status, then the versions in chronological order", async () => {
    let resolve!: (res: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>((r) => (resolve = r))) as unknown as typeof fetch
    renderDialog(fetcher)

    expect(screen.getByRole("dialog", { name: "Edit history" })).toBeDefined()
    expect(screen.getByRole("status").textContent).toContain("Loading history…")
    expect(fetcher).toHaveBeenCalledWith(
      "/api/messages/msg-1/revisions",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )

    resolve(json(history))
    const list = await screen.findByRole("list", { name: "Message versions" })
    const items = within(list).getAllByRole("listitem")
    expect(items.map((li) => li.querySelector("p")?.textContent)).toEqual(["first", "second", "third"])
    expect(items[0].textContent).toContain("Original")
    expect(items[1].textContent).toContain("Version 2")
    expect(items[2].textContent).toContain("Version 3")
    const time = items[0].querySelector("time")!
    expect(time.getAttribute("dateTime")).toBe("2026-12-20T10:00:00.000Z")
    expect(time.textContent).toBe(new Date("2026-12-20T10:00:00.000Z").toLocaleString())
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("marks only the current version with a Current badge and aria-current", async () => {
    renderDialog(vi.fn(async () => json(history)) as unknown as typeof fetch)
    const list = await screen.findByRole("list", { name: "Message versions" })
    const items = within(list).getAllByRole("listitem")
    expect(items.map((li) => li.getAttribute("aria-current"))).toEqual([null, null, "true"])
    expect(within(items[2]).getByText("Current")).toBeDefined()
    expect(within(list).getAllByText("Current")).toHaveLength(1)
  })

  it("is read-only: no edit or restore buttons", async () => {
    renderDialog(vi.fn(async () => json(history)) as unknown as typeof fetch)
    await screen.findByRole("list", { name: "Message versions" })
    const buttons = screen.getAllByRole("button")
    expect(buttons.map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Close edit history"])
    expect(screen.queryByRole("button", { name: /^(edit|restore)/i })).toBeNull()
  })

  it("shows an error with Try again that fetches again", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(json({ error: "Failed to load message history" }, 500))
      .mockResolvedValueOnce(json(history)) as unknown as typeof fetch
    renderDialog(fetcher)

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("We couldn't load the history of this message.")
    fireEvent.click(within(alert).getByRole("button", { name: /try again/i }))

    await screen.findByRole("list", { name: "Message versions" })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it("treats a network failure as an error", async () => {
    renderDialog(vi.fn(async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch)
    expect((await screen.findByRole("alert")).textContent).toContain("We couldn't load the history")
  })

  it("explains when no earlier versions were saved", async () => {
    renderDialog(vi.fn(async () => json({ ...history, revisions: [] })) as unknown as typeof fetch)
    expect(await screen.findByText("Earlier versions of this message weren't saved.")).toBeDefined()
    expect(screen.queryByRole("list", { name: "Message versions" })).toBeNull()
  })

  it.each([403, 404])("says history is unavailable on %s", async (status) => {
    renderDialog(vi.fn(async () => json({ error: "nope" }, status)) as unknown as typeof fetch)
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("History isn't available for this message.")
    expect(within(alert).queryByRole("button")).toBeNull()
  })

  it("wraps long text without breaking the layout", async () => {
    const long = "x".repeat(5000)
    renderDialog(
      vi.fn(async () => json({ ...history, current: { ...history.current, content: long } })) as unknown as typeof fetch,
    )
    const text = await screen.findByText(long)
    expect(text.className).toContain("break-words")
    expect(text.className).toContain("whitespace-pre-wrap")
    expect(screen.getByTestId("message-history-body").className).toContain("overflow-y-auto")
  })

  it("is a bottom sheet on mobile and a centered dialog from sm", () => {
    renderDialog(vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch)
    const classes = screen.getByRole("dialog").className.split(/\s+/)
    expect(classes).toEqual(
      expect.arrayContaining(["fixed", "inset-x-0", "bottom-0", "rounded-t-2xl", "max-h-[85vh]"]),
    )
    expect(classes).toEqual(
      expect.arrayContaining(["sm:max-w-lg", "sm:left-1/2", "sm:top-1/2", "sm:-translate-x-1/2", "sm:-translate-y-1/2", "sm:rounded-2xl"]),
    )
  })

  it("closes with Escape", () => {
    const onOpenChange = renderDialog(vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch)
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("aborts the request when the dialog closes", async () => {
    let signal: AbortSignal | undefined
    const fetcher = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    }) as unknown as typeof fetch
    const { rerender } = render(
      <MessageHistoryDialog message={message} onOpenChange={vi.fn()} fetcher={fetcher} />,
    )
    expect(signal?.aborted).toBe(false)
    rerender(<MessageHistoryDialog message={null} onOpenChange={vi.fn()} fetcher={fetcher} />)
    await waitFor(() => expect(signal?.aborted).toBe(true))
  })
})
