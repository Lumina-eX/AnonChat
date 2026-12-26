export const MESSAGE_REPORT_REASON_MIN_LENGTH = 10
export const MESSAGE_REPORT_REASON_MAX_LENGTH = 1000

export const MESSAGE_REPORT_STATUSES = [
  "open",
  "in_review",
  "resolved",
  "dismissed",
] as const

export type MessageReportStatus = (typeof MESSAGE_REPORT_STATUSES)[number]

export function normalizeMessageReportReason(value: unknown): string | null {
  if (typeof value !== "string") return null

  const reason = value.trim()
  const reasonLength = Array.from(reason).length
  if (
    reasonLength < MESSAGE_REPORT_REASON_MIN_LENGTH ||
    reasonLength > MESSAGE_REPORT_REASON_MAX_LENGTH
  ) {
    return null
  }

  return reason
}

export function isMessageReportStatus(value: unknown): value is MessageReportStatus {
  return (
    typeof value === "string" &&
    MESSAGE_REPORT_STATUSES.includes(value as MessageReportStatus)
  )
}
