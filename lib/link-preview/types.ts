/** Reasons a link preview is not available. */
export type LinkPreviewUnavailableReason =
  | "blocked"
  | "timeout"
  | "not_html"
  | "too_large"
  | "http_error"
  | "too_many_redirects"
  | "no_metadata"
  | "invalid_url";

export const LINK_PREVIEW_UNAVAILABLE_REASONS: readonly LinkPreviewUnavailableReason[] = [
  "blocked",
  "timeout",
  "not_html",
  "too_large",
  "http_error",
  "too_many_redirects",
  "no_metadata",
  "invalid_url",
];

/** Normalized metadata. Every field is plain text (never HTML). */
export interface LinkMetadata {
  title?: string;
  description?: string;
  siteName?: string;
  /** Absolute https URL, never fetched by the server. */
  image?: string;
}

export interface LinkPreviewOk extends LinkMetadata {
  status: "ok";
  url: string;
  hostname: string;
}

export interface LinkPreviewUnavailable {
  status: "unavailable";
  url: string;
  reason: LinkPreviewUnavailableReason;
}

export type LinkPreviewResponse = LinkPreviewOk | LinkPreviewUnavailable;

export const MAX_TITLE_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 240;
