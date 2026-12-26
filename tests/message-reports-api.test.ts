import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }))
vi.mock("@/lib/middleware/group-roles", () => ({ requireGroupRole: vi.fn() }))

import { createClient } from "@/lib/supabase/server"
import { requireGroupRole } from "@/lib/middleware/group-roles"
import {
  GET as listReports,
  POST as submitReport,
} from "@/app/api/groups/[id]/reports/route"
import { PATCH as updateReport } from "@/app/api/groups/[id]/reports/[reportId]/route"

const createClientMock = vi.mocked(createClient)
const requireGroupRoleMock = vi.mocked(requireGroupRole)

const USER_ID = "00000000-0000-4000-8000-000000000001"
const MESSAGE_ID = "00000000-0000-4000-8000-000000000010"
const REPORT_ID = "00000000-0000-4000-8000-000000000020"

type DbResult = { data: unknown; error?: { code?: string; message?: string } | null }

function makeSupabase(options: {
  user?: { id: string } | null
  tables?: Record<string, DbResult>
  rpcResult?: DbResult
}) {
  const calls: Array<{ table: string; method: string; value?: unknown }> = []
  const from = vi.fn((table: string) => {
    const result = options.tables?.[table] ?? { data: null, error: null }
    const query: Record<string, any> = {
      select: (value: string) => {
        calls.push({ table, method: "select", value })
        return query
      },
      eq: (column: string, value: unknown) => {
        calls.push({ table, method: "eq", value: { column, value } })
        return query
      },
      in: (column: string, value: unknown) => {
        calls.push({ table, method: "in", value: { column, value } })
        return query
      },
      or: () => query,
      order: () => query,
      range: () => query,
      insert: (value: unknown) => {
        calls.push({ table, method: "insert", value })
        return query
      },
      maybeSingle: async () => result,
      then: (resolve: (value: DbResult) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(result).then(resolve, reject),
    }
    return query
  })

  return {
    calls,
    client: {
      auth: {
        getUser: async () => ({
          data: { user: options.user ?? null },
          error: null,
        }),
      },
      from,
      rpc: vi.fn(async () => options.rpcResult ?? { data: null, error: null }),
    },
  }
}

function request(path: string, method: string, body?: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

const groupParams = { params: Promise.resolve({ id: "group-1" }) }
const reportParams = {
  params: Promise.resolve({ id: "group-1", reportId: REPORT_ID }),
}

beforeEach(() => {
  vi.clearAllMocks()
  requireGroupRoleMock.mockResolvedValue({
    authorized: true,
    role: "moderator",
    ownerWallet: "GOWNER",
    ownerUserId: "owner-id",
  } as never)
})

describe("message report APIs", () => {
  it("creates reports only for active members and never returns reporter identity", async () => {
    const supabase = makeSupabase({
      user: { id: USER_ID },
      rpcResult: {
        data: [{
          id: REPORT_ID,
          group_id: "group-1",
          message_id: MESSAGE_ID,
          reason: "This message contains harassment.",
          status: "open",
          created_at: "2026-12-01T10:00:00Z",
        }],
      },
    })
    createClientMock.mockResolvedValue(supabase.client as never)

    const response = await submitReport(
      request("/api/groups/group-1/reports", "POST", {
        message_id: MESSAGE_ID,
        reason: "  This message contains harassment.  ",
      }),
      groupParams,
    )
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.report).toMatchObject({
      id: REPORT_ID,
      group_id: "group-1",
      message_id: MESSAGE_ID,
      reason: "This message contains harassment.",
      status: "open",
    })
    expect(body.report).not.toHaveProperty("reporter_user_id")
    expect(supabase.client.rpc).toHaveBeenCalledWith("submit_message_report", {
      p_group_id: "group-1",
      p_message_id: MESSAGE_ID,
      p_reason: "This message contains harassment.",
    })
  })

  it("rejects invalid reasons, inaccessible messages, and duplicate active reports", async () => {
    const invalidReasonClient = makeSupabase({ user: { id: USER_ID } })
    createClientMock.mockResolvedValue(invalidReasonClient.client as never)
    const invalidReason = await submitReport(
      request("/api/groups/group-1/reports", "POST", {
        message_id: MESSAGE_ID,
        reason: "bad",
      }),
      groupParams,
    )
    expect(invalidReason.status).toBe(400)
    expect(invalidReasonClient.client.rpc).not.toHaveBeenCalled()

    const inaccessibleClient = makeSupabase({
      user: { id: USER_ID },
      rpcResult: {
        data: null,
        error: { code: "P0002", message: "Message not found" },
      },
    })
    createClientMock.mockResolvedValue(inaccessibleClient.client as never)
    const inaccessible = await submitReport(
      request("/api/groups/group-1/reports", "POST", {
        message_id: MESSAGE_ID,
        reason: "This message contains harassment.",
      }),
      groupParams,
    )
    expect(inaccessible.status).toBe(404)
    expect(inaccessibleClient.client.rpc).toHaveBeenCalledWith("submit_message_report", {
      p_group_id: "group-1",
      p_message_id: MESSAGE_ID,
      p_reason: "This message contains harassment.",
    })

    const duplicateClient = makeSupabase({
      user: { id: USER_ID },
      rpcResult: {
          data: null,
          error: { code: "23505", message: "duplicate active report" },
      },
    })
    createClientMock.mockResolvedValue(duplicateClient.client as never)
    const duplicate = await submitReport(
      request("/api/groups/group-1/reports", "POST", {
        message_id: MESSAGE_ID,
        reason: "This message contains harassment.",
      }),
      groupParams,
    )
    expect(duplicate.status).toBe(409)
  })

  it("restricts report lists to moderators and omits reporter identity", async () => {
    const forbidden = NextResponse.json({ error: "Forbidden" }, { status: 403 })
    requireGroupRoleMock.mockResolvedValue(forbidden as never)
    const unauthorizedClient = makeSupabase({ user: { id: USER_ID } })
    createClientMock.mockResolvedValue(unauthorizedClient.client as never)
    const denied = await listReports(
      request("/api/groups/group-1/reports", "GET"),
      groupParams,
    )
    expect(denied.status).toBe(403)
    expect(unauthorizedClient.client.from).not.toHaveBeenCalled()

    requireGroupRoleMock.mockResolvedValue({
      authorized: true,
      role: "moderator",
      ownerWallet: null,
      ownerUserId: null,
    } as never)
    const reviewerClient = makeSupabase({
      user: { id: USER_ID },
      tables: {
        message_reports: {
          data: [{
            id: REPORT_ID,
            group_id: "group-1",
            message_id: MESSAGE_ID,
            reason: "This message contains harassment.",
            status: "open",
            created_at: "2026-12-01T10:00:00Z",
            updated_at: "2026-12-01T10:00:00Z",
            reviewed_at: null,
            reporter_user_id: USER_ID,
          }],
        },
        messages: { data: [] },
        message_report_events: { data: [] },
      },
    })
    createClientMock.mockResolvedValue(reviewerClient.client as never)
    const response = await listReports(
      request("/api/groups/group-1/reports", "GET"),
      groupParams,
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.reports[0]).toMatchObject({ id: REPORT_ID, message: null })
    expect(body.reports[0]).not.toHaveProperty("reporter_user_id")
    expect(reviewerClient.calls.find((call) => call.table === "message_reports" && call.method === "select")?.value)
      .not.toContain("reporter_user_id")
  })

  it("returns conflicts for invalid status transitions", async () => {
    requireGroupRoleMock.mockResolvedValue({
      authorized: true,
      role: "moderator",
      ownerWallet: null,
      ownerUserId: null,
    } as never)
    const supabase = makeSupabase({
      user: { id: USER_ID },
      rpcResult: {
        data: null,
        error: { code: "22023", message: "Invalid message report status transition" },
      },
    })
    createClientMock.mockResolvedValue(supabase.client as never)

    const response = await updateReport(
      request(`/api/groups/group-1/reports/${REPORT_ID}`, "PATCH", { status: "resolved" }),
      reportParams,
    )

    expect(response.status).toBe(409)
    expect(supabase.client.rpc).toHaveBeenCalledWith(
      "transition_message_report_status",
      { p_group_id: "group-1", p_report_id: REPORT_ID, p_status: "resolved" },
    )
  })
})
