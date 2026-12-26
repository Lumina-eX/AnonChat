export interface MessageHistoryCursor {
  created_at: string;
  id: string;
}

export function isMessageHistoryCursor(value: unknown): value is MessageHistoryCursor {
  if (!value || typeof value !== "object") return false;

  const cursor = value as Record<string, unknown>;
  return (
    typeof cursor.created_at === "string" &&
    Number.isFinite(Date.parse(cursor.created_at)) &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(cursor.created_at) &&
    typeof cursor.id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cursor.id)
  );
}
