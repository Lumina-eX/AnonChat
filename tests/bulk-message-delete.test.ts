import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
}))
vi.mock("@/lib/blockchain/audit", () => ({ recordGroupAuditEvent: vi.fn() }))
vi.mock("@/lib/wallet-message-rate-limit", () => ({
  checkAndConsumeWalletMessageSlot: vi.fn(),
  formatRateLimitWindow: vi.fn(),
  getWalletRateLimitKey: vi.fn(),
  resolveWalletMessageRatePolicy: vi.fn(),
}))
vi.mock("@/lib/ephemeral-cleanup", () => ({ getRoomTTL: vi.fn() }))
vi.mock("@/lib/middleware/message-validation", () => ({
  validateMessage: vi.fn(),
  ValidationErrorType: { MESSAGE_TOO_LONG: "message_too_long" },
}))
vi.mock("@/lib/messages/idempotency", () => ({ insertMessageIdempotent: vi.fn() }))

import { createClient } from "@/lib/supabase/server"
import { DELETE } from "@/app/api/messages/route"
import { MAX_BULK_DELETE_IDS } from "@/lib/messages/bulk-delete"

type MessageRow = {
  id: string
  user_id: string
  expires_at?: string | null
  retention_expires_at?: string | null
}

interface MessagesTableState {
  user: { id: string } | null
  rows: MessageRow[]
  selectError?: unknown
  deleteError?: unknown
}

const state: MessagesTableState = { user: { id: "user-1" }, rows: [] }
const calls: { selectedIds: string[] | null; deletedIds: string[] | null } = {
  selectedIds: null,
  deletedIds: null,
}

function useMessagesTable(overrides: Partial<MessagesTableState> = {}) {
  Object.assign(state, { user: { id: "user-1" }, rows: [], ...overrides })
  calls.selectedIds = null
  calls.deletedIds = null

  vi.mocked(createClient).mockResolvedValue({
    auth: {
      getUser: async () => ({ data: { user: state.user }, error: null }),
    },
    from: (table: string) => {
      if (table !== "messages") {
        throw new Error(`unexpected table ${table}`)
      }
      const chain: Record<string, unknown> = {}
      let deleting = false

      const settle = async () =>
        deleting
          ? { data: null, error: state.deleteError ?? null }
          : { data: state.rows, error: state.selectError ?? null }

      chain.delete = () => {
        deleting = true
        return chain
      }
      chain.select = () => chain
      chain.in = (_field: string, ids: string[]) => {
        if (deleting) calls.deletedIds = ids
        else calls.selectedIds = ids
        chain.then = (resolve: (value: unknown) => void, reject: (reason?: unknown) => void) =>
          settle().then(resolve, reject)
        return chain
      }

      return chain
    },
  } as never)
}

const del = (body: unknown) =>
  DELETE(
    new NextRequest("http://localhost/api/messages", {
      method: "DELETE",
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )

beforeEach(() => {
  vi.clearAllMocks()
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {})
  }
})

describe("DELETE /api/messages bulk deletion", () => {
  it("returns 401 when signed out", async () => {
    useMessagesTable({ user: null })
    const response = await del({ ids: ["m1"] })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "Unauthorized" })
    expect(calls.selectedIds).toBeNull()
  })

  it.each([
    ["missing ids", undefined],
    ["non-array ids", { ids: "m1" }],
    ["empty ids", { ids: [] }],
    ["ids without valid entries", { ids: ["", 42] }],
  ])("returns 400 for %s", async (_name, body) => {
    useMessagesTable()
    const response = await del(body)
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBeDefined()
    expect(calls.selectedIds).toBeNull()
  })

  it("rejects requests targeting more messages than the bulk limit", async () => {
    useMessagesTable()
    const response = await del({ ids: Array.from({ length: MAX_BULK_DELETE_IDS + 1 }, (_, i) => `m${i}`) })
    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe("TOO_MANY_IDS")
  })

  it("deletes only messages owned by the caller and still live", async () => {
    useMessagesTable({
      rows: [
        { id: "mine-1", user_id: "user-1", expires_at: null, retention_expires_at: null },
        { id: "mine-2", user_id: "user-1", expires_at: null, retention_expires_at: null },
        { id: "theirs", user_id: "user-2", expires_at: null, retention_expires_at: null },
        { id: "expired", user_id: "user-1", expires_at: "2020-01-01T00:00:00Z" },
        { id: "retention-gone", user_id: "user-1", retention_expires_at: "2020-01-01T00:00:00Z" },
      ],
    })

    const response = await del({ ids: ["mine-1", "theirs", "expired", "retention-gone", "mine-2"] })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.success).toBe(true)
    // Duplicate ids are collapsed and ids are looked up exactly once.
    expect(calls.selectedIds).toEqual(["mine-1", "theirs", "expired", "retention-gone", "mine-2"])
    expect(calls.deletedIds).toEqual(["mine-1", "mine-2"])
    expect(body.deleted_ids).toEqual(["mine-1", "mine-2"])
    expect(body.skipped_ids).toEqual(["theirs", "expired", "retention-gone"])
    expect(body.deleted_count).toBe(2)
    expect(body.skipped_count).toBe(3)
  })

  it("keeps messages that expire in the future deletable", async () => {
    useMessagesTable({
      rows: [
        {
          id: "ephemeral",
          user_id: "user-1",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    })
    const response = await del({ ids: ["ephemeral"] })
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.deleted_ids).toEqual(["ephemeral"])
  })

  it("protects foreign messages without issuing a delete at all", async () => {
    useMessagesTable({
      rows: [{ id: "theirs", user_id: "user-2" }],
    })
    const response = await del({ ids: ["theirs"] })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.deleted_ids).toEqual([])
    expect(body.skipped_ids).toEqual(["theirs"])
    expect(calls.deletedIds).toBeNull()
  })

  it("reports unknown message ids as skipped", async () => {
    useMessagesTable({ rows: [] })
    const response = await del({ ids: ["ghost"] })
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.deleted_ids).toEqual([])
    expect(body.skipped_ids).toEqual(["ghost"])
  })

  it("returns a generic 500 when the lookup fails", async () => {
    useMessagesTable({ selectError: { message: "db down" } })
    const response = await del({ ids: ["m1"] })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Failed to delete messages" })
  })

  it("returns a generic 500 when the delete fails", async () => {
    useMessagesTable({
      rows: [{ id: "m1", user_id: "user-1" }],
      deleteError: { message: "delete blocked" },
    })
    const response = await del({ ids: ["m1"] })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Failed to delete messages" })
  })

  it("handles malformed request bodies as a validation error", async () => {
    useMessagesTable()
    const response = await del(undefined)
    expect(response.status).toBe(400)
    expect(calls.selectedIds).toBeNull()
  })
})
