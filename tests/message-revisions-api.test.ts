import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }))

import { createClient } from "@/lib/supabase/server"
import { GET } from "@/app/api/messages/[messageId]/revisions/route"
import { buildRevisionHistory } from "@/lib/messages/revisions"

const createClientMock = vi.mocked(createClient)

const USER = "user-1"
const MESSAGE_ID = "msg-1"

const ownMessage = {
  id: MESSAGE_ID,
  room_id: "room-1",
  user_id: USER,
  content: "third",
  created_at: "2026-12-20T10:00:00.000Z",
  edited_at: "2026-12-20T10:02:00.000Z",
}

type Result = { data: unknown; error?: unknown }

/** Chainable stand-in for a Supabase query; records every filter call. */
function makeQuery(result: Result, calls: string[]) {
  const settled = { data: result.data, error: result.error ?? null }
  const query = {
    select: (cols: string) => (calls.push(`select:${cols}`), query),
    eq: (col: string, value: unknown) => (calls.push(`eq:${col}=${value}`), query),
    or: (filter: string) => (calls.push(`or:${filter.split(".")[0]}`), query),
    order: (col: string, opts: { ascending: boolean }) => (
      calls.push(`order:${col}:${opts.ascending ? "asc" : "desc"}`), query
    ),
    maybeSingle: async () => settled,
    then: (resolve: (value: typeof settled) => unknown) => resolve(settled),
  }
  return query
}

function makeSupabase(params: { user?: { id: string } | null; tables?: Record<string, Result> }) {
  const calls: Record<string, string[]> = {}
  const client = {
    auth: { getUser: async () => ({ data: { user: params.user ?? null }, error: null }) },
    from: vi.fn((table: string) => {
      calls[table] ??= []
      return makeQuery(params.tables?.[table] ?? { data: null }, calls[table])
    }),
  }
  createClientMock.mockResolvedValue(client as never)
  return { client, calls }
}

function request() {
  return GET(new NextRequest(`http://localhost/api/messages/${MESSAGE_ID}/revisions`), {
    params: Promise.resolve({ messageId: MESSAGE_ID }),
  })
}

const activeMember = { data: { id: "m-1", removed_at: null } }

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  createClientMock.mockReset()
})

describe("GET /api/messages/[messageId]/revisions", () => {
  it("returns 401 without a user", async () => {
    const { client } = makeSupabase({ user: null })
    const res = await request()
    expect(res.status).toBe(401)
    expect(client.from).not.toHaveBeenCalled()
  })

  it("returns 404 for a missing or expired message, filtering by expiry", async () => {
    const { calls } = makeSupabase({ user: { id: USER }, tables: { messages: { data: null } } })
    const res = await request()
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "Message not found" })
    expect(calls.messages).toContain("or:expires_at")
    expect(calls.messages).toContain("or:retention_expires_at")
    expect(calls.message_revisions).toBeUndefined()
  })

  it("returns 403 for someone else's message", async () => {
    const { calls } = makeSupabase({
      user: { id: "user-2" },
      tables: { messages: { data: ownMessage }, room_members: activeMember },
    })
    const res = await request()
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: "You can only view the history of your own messages." })
    expect(calls.message_revisions).toBeUndefined()
  })

  it("returns 403 for a member removed from the room", async () => {
    const { calls } = makeSupabase({
      user: { id: USER },
      tables: {
        messages: { data: ownMessage },
        room_members: { data: { id: "m-1", removed_at: "2026-12-20T11:00:00.000Z" } },
      },
    })
    const res = await request()
    expect(res.status).toBe(403)
    expect(calls.message_revisions).toBeUndefined()
  })

  it("returns 403 when the author is no longer a member", async () => {
    makeSupabase({
      user: { id: USER },
      tables: { messages: { data: ownMessage }, room_members: { data: null } },
    })
    expect((await request()).status).toBe(403)
  })

  it("returns versions in ascending order even when rows arrive unordered", async () => {
    const { calls } = makeSupabase({
      user: { id: USER },
      tables: {
        messages: { data: ownMessage },
        room_members: activeMember,
        message_revisions: {
          data: [
            { version: 2, content: "second", version_created_at: "2026-12-20T10:01:00Z", replaced_at: "2026-12-20T10:02:00Z" },
            { version: 1, content: "first", version_created_at: "2026-12-20T10:00:00Z", replaced_at: "2026-12-20T10:01:00Z" },
          ],
        },
      },
    })
    const res = await request()
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(await res.json()).toEqual({
      messageId: MESSAGE_ID,
      current: {
        content: "third",
        editedAt: "2026-12-20T10:02:00.000Z",
        createdAt: "2026-12-20T10:00:00.000Z",
      },
      revisions: [
        { version: 1, content: "first", createdAt: "2026-12-20T10:00:00.000Z", replacedAt: "2026-12-20T10:01:00.000Z" },
        { version: 2, content: "second", createdAt: "2026-12-20T10:01:00.000Z", replacedAt: "2026-12-20T10:02:00.000Z" },
      ],
    })
    expect(calls.message_revisions).toContain(`eq:message_id=${MESSAGE_ID}`)
    expect(calls.message_revisions).toContain("order:version:asc")
  })

  it("returns an empty list when no revisions were stored", async () => {
    makeSupabase({
      user: { id: USER },
      tables: {
        messages: { data: { ...ownMessage, edited_at: null } },
        room_members: activeMember,
        message_revisions: { data: [] },
      },
    })
    const res = await request()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.revisions).toEqual([])
    expect(body.current.editedAt).toBeNull()
  })

  it("returns 500 when Supabase fails", async () => {
    makeSupabase({
      user: { id: USER },
      tables: {
        messages: { data: ownMessage },
        room_members: activeMember,
        message_revisions: { data: null, error: { message: "boom" } },
      },
    })
    const res = await request()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "Failed to load message history" })
    expect(console.error).toHaveBeenCalled()
  })
})

describe("buildRevisionHistory", () => {
  it("sorts by version and keeps the current content separate", () => {
    const history = buildRevisionHistory(ownMessage, [
      { version: 3, content: "c", version_created_at: "2026-12-20T10:03:00Z", replaced_at: "2026-12-20T10:04:00Z" },
      { version: 1, content: "a", version_created_at: "2026-12-20T10:01:00Z", replaced_at: "2026-12-20T10:02:00Z" },
      { version: 2, content: "b", version_created_at: "2026-12-20T10:02:00Z", replaced_at: "2026-12-20T10:03:00Z" },
    ])
    expect(history.revisions.map((r) => r.version)).toEqual([1, 2, 3])
    expect(history.current.content).toBe("third")
  })
})
