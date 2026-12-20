import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
}))
vi.mock("@/lib/blockchain/audit", () => ({ recordGroupAuditEvent: vi.fn() }))
vi.mock("@/lib/activity/room-activity", () => ({ insertRoomActivity: vi.fn() }))
vi.mock("@/lib/notifications/service", () => ({
  notifyGroupAdded: vi.fn(async () => ({ notification: null, delivered: true })),
}))

import { createAdminClient, createClient } from "@/lib/supabase/server"
import { recordGroupAuditEvent } from "@/lib/blockchain/audit"
import { GET } from "@/app/api/groups/[id]/invite/analytics/route"
import { POST as joinGroup } from "@/app/api/groups/join/route"
import { POST as joinRoom } from "@/app/api/rooms/join/route"

const OWNER_WALLET = `G${"A".repeat(55)}`
const CALLER_WALLET = `G${"B".repeat(55)}`
const CODE = "11111111-2222-3333-4444-555555555555"

type Result = { data: unknown; error?: unknown }

const adminRpc = vi.fn()

function useSupabase(
  tables: Record<string, Result>,
  user: { id: string } | null = { id: "user-1" },
) {
  vi.mocked(createClient).mockResolvedValue({
    auth: { getUser: async () => ({ data: { user }, error: null }) },
    rpc: async () => ({ error: null }),
    from: (table: string) => {
      const result = { error: null, ...(tables[table] ?? { data: null }) }
      const query: Record<string, unknown> = {
        maybeSingle: async () => result,
        single: async () => result,
        then: (resolve: (value: unknown) => void) => resolve(result),
      }
      for (const method of ["select", "insert", "update", "eq", "is", "order", "limit"]) {
        query[method] = () => query
      }
      return query
    },
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {})
  }
  adminRpc.mockReset().mockResolvedValue({ data: null, error: null })
  vi.mocked(createAdminClient).mockReturnValue({ rpc: adminRpc } as never)
})

describe("GET /api/groups/[id]/invite/analytics", () => {
  const get = (query = "") =>
    GET(new NextRequest(`http://localhost/api/groups/room_1/invite/analytics${query}`), {
      params: Promise.resolve({ id: "room_1" }),
    })

  const asRole = (role: string | null, wallet = CALLER_WALLET) =>
    useSupabase({
      rooms: { data: { id: "room_1", owner_wallet: OWNER_WALLET, created_by: "owner-1" } },
      profiles: { data: { id: "user-1", wallet_address: wallet } },
      group_membership: { data: role ? { role } : null },
    })

  beforeEach(() => {
    adminRpc.mockResolvedValue({
      error: null,
      data: {
        totals: { total: 4, joined: 3, rejected: 1, failed: 0 },
        code_count: 1,
        codes: [
          {
            invite_ref: "abc", status: "active", created_at: "2026-12-01T00:00:00Z",
            total: 4, joined: 3, rejected: 1, failed: 0,
            code: CODE, wallet_address: CALLER_WALLET,
          },
        ],
      },
    })
  })

  it("returns 401 when signed out", async () => {
    useSupabase({}, null)
    const response = await get()
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "Unauthorized" })
    expect(adminRpc).not.toHaveBeenCalled()
  })

  it.each([["member"], [null]])("returns the standard 403 for role %s", async (role) => {
    asRole(role)
    const response = await get()
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: "Unauthorized" })
    expect(adminRpc).not.toHaveBeenCalled()
  })

  it.each([
    ["moderator", CALLER_WALLET],
    [null, OWNER_WALLET],
  ])("allows role %s with wallet %s", async (role, wallet) => {
    asRole(role, wallet)
    const response = await get()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.statistics).toEqual({
      totalAttempts: 4, successfulJoins: 3, rejectedAttempts: 1, failedAttempts: 0, conversionRate: 0.75,
    })
    expect(body.codes[0].inviteRef).toBe("abc")
    expect(JSON.stringify(body)).not.toContain(CODE)
    expect(JSON.stringify(body)).not.toContain(CALLER_WALLET)
  })

  it("caps the range and page size", async () => {
    asRole("moderator")
    const body = await (await get("?days=9999&limit=9999&page=2")).json()
    expect(body.timeRange.days).toBe(90)
    expect(adminRpc).toHaveBeenCalledWith(
      "get_invitation_analytics",
      expect.objectContaining({ p_room_id: "room_1", p_limit: 100, p_offset: 100 }),
    )
  })

  it("returns a generic 500 when the query fails", async () => {
    asRole("moderator")
    adminRpc.mockResolvedValue({ data: null, error: { message: "secret detail" } })
    const response = await get()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Failed to fetch invitation analytics" })
  })
})

describe.each([
  ["groups/join", joinGroup, "code"],
  ["rooms/join", joinRoom, "inviteCode"],
])("POST /api/%s event recording", (route, handler, field) => {
  const join = (body: unknown = { [field]: CODE }, key = "attempt-1") =>
    handler(
      new NextRequest(`http://localhost/api/${route}`, {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify(body),
      }),
    )

  const invite = { code: CODE, room_id: "room_1", is_active: true, use_count: 0 }
  const tables = (overrides: Record<string, Result> = {}) => ({
    invites: { data: invite },
    rooms: { data: { id: "room_1", name: "Group" } },
    room_members: { data: { user_id: "user-1", room_id: "room_1" } },
    ...overrides,
  })
  const outcomes = () => adminRpc.mock.calls.map(([, args]) => args.p_outcome)

  it("records a successful join", async () => {
    useSupabase(tables())
    expect((await join()).status).toBe(200)
    expect(outcomes()).toEqual(["joined"])
  })

  it("reuses the event key for a retry with the same Idempotency-Key", async () => {
    useSupabase(tables())
    await join()
    await join()
    await join(undefined, "attempt-2")
    const keys = adminRpc.mock.calls.map(([, args]) => args.p_event_key)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })

  it.each([
    ["expired", { expires_at: "2020-01-01T00:00:00Z" }],
    ["deactivated", { is_active: false }],
    ["exhausted", { max_uses: 1, use_count: 1 }],
  ])("records an %s code as rejected", async (_name, change) => {
    useSupabase(tables({ invites: { data: { ...invite, ...change } } }))
    expect((await join()).status).toBe(410)
    expect(outcomes()).toEqual(["rejected"])
  })

  it("records a database failure as failed", async () => {
    useSupabase(tables({ room_members: { data: null, error: { code: "XX000" } } }))
    expect((await join()).status).toBe(500)
    expect(outcomes()).toEqual(["failed"])
  })

  it("keeps the same key when an error follows a successful join", async () => {
    useSupabase(tables())
    vi.mocked(recordGroupAuditEvent).mockRejectedValueOnce(new Error("audit down"))
    expect((await join()).status).toBe(500)
    expect(outcomes()).toEqual(["joined", "failed"])
    const [first, second] = adminRpc.mock.calls.map(([, args]) => args.p_event_key)
    expect(second).toBe(first) // the database then ignores the second event
  })

  it("records nothing for unknown codes or existing members", async () => {
    useSupabase(tables({ invites: { data: null } }))
    expect((await join()).status).toBe(404)
    useSupabase(tables({ room_members: { data: null, error: { code: "23505" } } }))
    expect((await join()).status).toBe(200)
    expect(adminRpc).not.toHaveBeenCalled()
  })

  it("still joins when analytics is unavailable", async () => {
    useSupabase(tables())
    adminRpc.mockRejectedValue(new Error("down"))
    expect((await join()).status).toBe(200)
  })
})

it("does not record joins made without an invite code", async () => {
  useSupabase({
    rooms: { data: { id: "room_1", name: "Group" } },
    room_members: { data: [{ id: "m1" }] },
  })
  const response = await joinRoom(
    new NextRequest("http://localhost/api/rooms/join", {
      method: "POST",
      body: JSON.stringify({ groupId: "room_1" }),
    }),
  )
  expect(response.status).toBe(200)
  expect(adminRpc).not.toHaveBeenCalled()
})
