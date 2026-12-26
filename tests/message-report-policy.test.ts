import { describe, expect, it } from "vitest"
import {
  isMessageReportStatus,
  normalizeMessageReportReason,
} from "../lib/messages/report-policy"

describe("message report request policy", () => {
  it("trims and enforces the documented reason bounds", () => {
    expect(normalizeMessageReportReason("  This is a valid reason.  ")).toBe("This is a valid reason.")
    expect(normalizeMessageReportReason("short")).toBeNull()
    expect(normalizeMessageReportReason(`x${"a".repeat(1000)}`)).toBeNull()
    expect(normalizeMessageReportReason("😀".repeat(10))).toBe("😀".repeat(10))
  })

  it("accepts only supported statuses", () => {
    expect(isMessageReportStatus("open")).toBe(true)
    expect(isMessageReportStatus("in_review")).toBe(true)
    expect(isMessageReportStatus("resolved")).toBe(true)
    expect(isMessageReportStatus("dismissed")).toBe(true)
    expect(isMessageReportStatus("pending")).toBe(false)
  })
})
