/**
 * Per-device list of messages whose link preview was hidden. Stored in
 * localStorage; never changes the message or the database.
 */

export const HIDDEN_PREVIEWS_STORAGE_KEY = "anonchat.hiddenLinkPreviews.v1";
export const MAX_HIDDEN_PREVIEWS = 500;

function readIds(): string[] {
  try {
    const raw = window.localStorage.getItem(HIDDEN_PREVIEWS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** Returns true when the preview for `messageId` was hidden on this device. */
export function isLinkPreviewHidden(messageId: string): boolean {
  return readIds().includes(messageId);
}

/** Hides the preview for `messageId`, keeping at most the newest 500 ids. */
export function hideLinkPreview(messageId: string): void {
  try {
    const ids = readIds().filter((id) => id !== messageId);
    ids.push(messageId);
    const trimmed = ids.slice(-MAX_HIDDEN_PREVIEWS);
    window.localStorage.setItem(HIDDEN_PREVIEWS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // localStorage unavailable (private mode, SSR, quota): hide for this render only.
  }
}
