import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/supabase/server", () => ({ createAdminClient: vi.fn() }))

import { createAdminClient } from "@/lib/supabase/server"
import {
  buildAnalyticsRange,
  buildInvitationAnalyticsResponse,
  buildInvitationEventKey,
  outcomeForInvalidInvite,
  purgeExpiredInvitationEvents,
  recordInvitationEvent,
} from "@/lib/groups/invitation-analytics"

const adminMock = vi.mocked(createAdminClient)
const base = { userId: "user-1", code: "code-1", now: 0 }

describe("buildInvitationEventKey", () => {
  it("is stable for the same Idempotency-Key, however much later", () => {
    const first = buildInvitationEventKey({ ...base, idempotencyKey: "k" })
    const later = buildInvitationEventKey({ ...base, idempotencyKey: " k ", now: 1e9 })
    expect(later).toBe(first)
  })

  it("is scoped to the user, code and key", () => {
    const keys = [
      { ...base, idempotencyKey: "k" },
      { ...base, idempotencyKey: "other" },
      { ...base, idempotencyKey: "k", userId: "user-2" },
      { ...base, idempotencyKey: "k", code: "code-2" },
    ].map(buildInvitationEventKey)
    expect(new Set(keys).size).toBe(4)
  })

  it("falls back to a five-minute window without a key", () => {
    const first = buildInvitationEventKey(base)
    expect(buildInvitationEventKey({ ...base, now: 299_999 })).toBe(first)
    expect(buildInvitationEventKey({ ...base, now: 300_000 })).not.toBe(first)
  })

  it("does not contain its inputs", () => {
    expect(buildInvitationEventKey(base)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe("outcomeForInvalidInvite", () => {
  it.each([
    [400, null],
    [404, null],
    [410, "rejected"],
    [500, "failed"],
  ])("maps %i to %s", (status, outcome) => {
    expect(outcomeForInvalidInvite(status)).toBe(outcome)
  })
})

describe("best-effort writes", () => {
  it("never throws when recording or purging fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    adminMock.mockImplementation(() => {
      throw new Error("missing service role key")
    })
    await expect(recordInvitationEvent("k", "c", "joined")).resolves.toBeUndefined()
    await expect(purgeExpiredInvitationEvents()).resolves.toEqual({
      success: false,
      deleted: 0,
    })
  })

  it("purges events older than 90 days", async () => {
    const lt = vi.fn(async () => ({ count: 3, error: null }))
    const from = vi.fn(() => ({ delete: () => ({ lt }) }))
    adminMock.mockReturnValue({ from } as never)

    const now = Date.parse("2026-12-18T00:00:00.000Z")
    expect(await purgeExpiredInvitationEvents(now)).toEqual({ success: true, deleted: 3 })
    expect(from).toHaveBeenCalledWith("invitation_analytics_events")
    expect(lt).toHaveBeenCalledWith("occurred_at", "2026-09-19T00:00:00.000Z")
  })
})

describe("buildInvitationAnalyticsResponse", () => {
  const range = buildAnalyticsRange(30, Date.parse("2026-12-18T00:00:00.000Z"))

  it("calculates conversion rates and pagination", () => {
    const response = buildInvitationAnalyticsResponse({
      groupId: "room_1",
      range,
      page: 1,
      limit: 1,
      row: {
        totals: { total: 3, joined: 2, rejected: 1, failed: 0 },
        code_count: 2,
        codes: [
          { invite_ref: "ref", status: "active", created_at: null, total: 2, joined: 1, rejected: 1, failed: 0 },
        ],
      },
    })
    expect(response.timeRange.from).toBe("2026-11-18T00:00:00.000Z")
    expect(response.statistics.conversionRate).toBe(0.6667)
    expect(response.codes[0].conversionRate).toBe(0.5)
    expect(response.pagination).toEqual({ page: 1, limit: 1, total: 2, hasMore: true })
  })

  it("returns zeros when there are no events", () => {
    const response = buildInvitationAnalyticsResponse({
      groupId: "room_1",
      range,
      page: 1,
      limit: 50,
      row: { totals: { total: 0, joined: 0, rejected: 0, failed: 0 }, code_count: 0, codes: [] },
    })
    expect(response.statistics.conversionRate).toBe(0)
    expect(response.codes).toEqual([])
    expect(response.pagination.hasMore).toBe(false)
  })
})
