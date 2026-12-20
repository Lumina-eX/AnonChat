/**
 * URL detection for chat messages. Pure functions shared by client and server.
 *
 * Message content is stored HTML-escaped by `sanitizeInput`
 * (lib/middleware/message-validation.ts), so URLs reach the client with
 * `&amp;`, `&lt;`, `&gt;`, `&quot;` and `&#x27;`. Only those five entities are
 * decoded when building an `href`; the visible text is left as it was.
 */

/** Maximum number of link previews requested per message. Every URL is still clickable. */
export const MAX_PREVIEWS_PER_MESSAGE = 1;

/** Maximum number of clickable links per message. Extra URLs stay plain text. */
export const MAX_LINKS_PER_MESSAGE = 20;

/** Maximum accepted URL length, in characters. */
export const MAX_URL_LENGTH = 2048;

export type MessageSegment =
  | { type: "text"; value: string }
  | { type: "link"; value: string; href: string };

const STORED_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
};

/** Decodes only the five entities produced by `sanitizeInput`. */
export function decodeStoredEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#x27);/g, (entity) => STORED_ENTITIES[entity]);
}

/**
 * Returns true only for absolute http(s) URLs with a host, without
 * credentials and at most MAX_URL_LENGTH characters long.
 */
export function isSafeHttpUrl(url: string | URL): boolean {
  const raw = typeof url === "string" ? url : url.href;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) return false;

  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.hostname) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.href.length > MAX_URL_LENGTH) return false;
  return true;
}

// A URL runs until whitespace, a raw `<`, `>` or `"`, or the escaped form of
// those characters (`&lt;`, `&gt;`, `&quot;`) as stored by sanitizeInput.
const URL_PATTERN = /https?:\/\/(?:(?!&lt;|&gt;|&quot;)[^\s<>"])+/gi;

const TRAILING_PUNCTUATION = ".,;:!?";
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function count(text: string, char: string): number {
  let n = 0;
  for (const c of text) if (c === char) n++;
  return n;
}

/** Removes trailing punctuation and unbalanced closing characters from a raw match. */
function trimCandidate(raw: string): string {
  let value = raw;
  for (;;) {
    if (value.endsWith("&#x27;")) {
      // Escaped apostrophe: drop it when the URL has an unpaired quote.
      if (count(decodeStoredEntities(value), "'") % 2 === 1) {
        value = value.slice(0, -"&#x27;".length);
        continue;
      }
      break;
    }

    const last = value[value.length - 1];
    if (TRAILING_PUNCTUATION.includes(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === "'") {
      if (count(value, "'") % 2 === 1) {
        value = value.slice(0, -1);
        continue;
      }
      break;
    }
    const opener = CLOSERS[last];
    if (opener && count(value, last) > count(value, opener)) {
      value = value.slice(0, -1);
      continue;
    }
    break;
  }
  return value;
}

/** Builds a validated href from a raw (possibly escaped) URL, or null. */
function toSafeHref(raw: string): string | null {
  const decoded = decodeStoredEntities(raw);
  if (decoded.length > MAX_URL_LENGTH) return null;
  try {
    const parsed = new URL(decoded);
    return isSafeHttpUrl(parsed) ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * Splits message text into text and link segments. `value` is the text
 * exactly as displayed; `href` is decoded and validated. At most
 * MAX_LINKS_PER_MESSAGE links are produced; the rest stays text.
 */
export function splitMessageLinks(text: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  let buffer = "";
  let cursor = 0;
  let links = 0;

  const pushText = (value: string) => {
    buffer += value;
  };
  const flush = () => {
    if (buffer) segments.push({ type: "text", value: buffer });
    buffer = "";
  };

  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    if (links >= MAX_LINKS_PER_MESSAGE) break;

    const value = trimCandidate(match[0]);
    const href = toSafeHref(value);
    if (!href) continue;

    pushText(text.slice(cursor, match.index));
    flush();
    segments.push({ type: "link", value, href });
    links++;
    cursor = match.index + value.length;
    // Re-scan anything trimmed off the end of the match.
    URL_PATTERN.lastIndex = cursor;
  }

  pushText(text.slice(cursor));
  flush();
  return segments;
}

/** Returns the first MAX_PREVIEWS_PER_MESSAGE unique safe URLs in a message. */
export function getPreviewCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (const segment of splitMessageLinks(text)) {
    if (segment.type !== "link" || candidates.includes(segment.href)) continue;
    candidates.push(segment.href);
    if (candidates.length >= MAX_PREVIEWS_PER_MESSAGE) break;
  }
  return candidates;
}
