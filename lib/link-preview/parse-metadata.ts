import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  type LinkMetadata,
} from "@/lib/link-preview/types";

const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_SITE_NAME_LENGTH = 80;
const MAX_RAW_TEXT_LENGTH = 4096;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  deg: "°",
  times: "×",
  divide: "÷",
  iexcl: "¡",
  iquest: "¿",
  aacute: "á",
  eacute: "é",
  iacute: "í",
  oacute: "ó",
  uacute: "ú",
  ntilde: "ñ",
  Aacute: "Á",
  Eacute: "É",
  Iacute: "Í",
  Oacute: "Ó",
  Uacute: "Ú",
  Ntilde: "Ñ",
  uuml: "ü",
  ouml: "ö",
  auml: "ä",
  ccedil: "ç",
};

function fromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(code);
}

/** Decodes common named entities and numeric (`&#..;`, `&#x..;`) entities. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (entity, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      return fromCodePoint(parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10));
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}

/** Decodes entities, strips tags, collapses whitespace and trims. */
function normalizeText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  // Bound the work: only the start of a value can end up in the output.
  const text = decodeHtmlEntities(raw.slice(0, MAX_RAW_TEXT_LENGTH))
    .replace(/<\/?[a-z!?][^<>]{0,1024}>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || undefined;
}

function truncate(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max - 1).join("").trimEnd() + "…";
}

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/**
 * Returns the index of the `>` closing the tag that starts at `start`,
 * honoring quoted attribute values, or -1. Linear in the input.
 */
function findTagEnd(html: string, start: number): number {
  let quote = "";
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
}

/** Parses `name="value"`, `name='value'` and `name=value` attributes. Linear in the tag. */
function parseAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  // Skip "<" and the tag name.
  let i = 1;
  while (i < tag.length && !isSpace(tag[i]) && tag[i] !== ">" && tag[i] !== "/") i++;

  while (i < tag.length) {
    while (i < tag.length && (isSpace(tag[i]) || tag[i] === "/")) i++;
    if (i >= tag.length || tag[i] === ">") break;

    const nameStart = i;
    while (i < tag.length && !isSpace(tag[i]) && tag[i] !== "=" && tag[i] !== ">" && tag[i] !== "/") i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    while (i < tag.length && isSpace(tag[i])) i++;

    let value = "";
    if (tag[i] === "=") {
      i++;
      while (i < tag.length && isSpace(tag[i])) i++;
      const quote = tag[i];
      if (quote === '"' || quote === "'") {
        const end = tag.indexOf(quote, i + 1);
        value = tag.slice(i + 1, end < 0 ? tag.length : end);
        i = end < 0 ? tag.length : end + 1;
      } else {
        const valueStart = i;
        while (i < tag.length && !isSpace(tag[i]) && tag[i] !== ">") i++;
        value = tag.slice(valueStart, i);
      }
    }
    if (name && !(name in attributes)) attributes[name] = value;
  }
  return attributes;
}

function resolveImage(raw: string | undefined, baseUrl: string): string | undefined {
  if (!raw) return undefined;
  const value = decodeHtmlEntities(raw).trim();
  if (!value) return undefined;
  try {
    const url = new URL(value, baseUrl);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return undefined;
    return url.href.length <= MAX_IMAGE_URL_LENGTH ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export type ParseMetadataResult =
  | { status: "ok"; metadata: LinkMetadata }
  | { status: "unavailable"; reason: "no_metadata" };

/**
 * Extracts Open Graph, Twitter and basic HTML metadata from the `<head>` of a
 * document. Returns plain, length-limited strings only; never HTML.
 */
export function parseMetadata(html: string, finalUrl: string): ParseMetadataResult {
  const headEnd = html.search(/<\/head\s*>/i);
  let head = headEnd >= 0 ? html.slice(0, headEnd) : html;
  // Ignore anything inside scripts, styles and comments.
  head = head
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|noscript|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");

  const meta: Record<string, string> = {};
  const lower = head.toLowerCase();
  for (let start = lower.indexOf("<meta"); start >= 0; start = lower.indexOf("<meta", start + 1)) {
    const next = lower[start + 5];
    if (next !== undefined && !isSpace(next) && next !== "/" && next !== ">") continue;
    const end = findTagEnd(head, start);
    if (end < 0) break;
    const attrs = parseAttributes(head.slice(start, end + 1));
    start = end;
    const key = (attrs.property ?? attrs.name ?? "").trim().toLowerCase();
    if (!key || attrs.content === undefined) continue;
    if (!(key in meta)) meta[key] = attrs.content;
  }

  let rawTitle: string | undefined;
  const titleStart = lower.indexOf("<title");
  if (titleStart >= 0) {
    const openEnd = findTagEnd(head, titleStart);
    const close = openEnd >= 0 ? lower.indexOf("</title", openEnd) : -1;
    if (close >= 0) rawTitle = head.slice(openEnd + 1, close);
  }

  const pick = (...values: Array<string | undefined>) => {
    for (const value of values) {
      const text = normalizeText(value);
      if (text) return text;
    }
    return undefined;
  };

  const title = truncate(pick(meta["og:title"], meta["twitter:title"], rawTitle), MAX_TITLE_LENGTH);
  const description = truncate(
    pick(meta["og:description"], meta["twitter:description"], meta["description"]),
    MAX_DESCRIPTION_LENGTH,
  );

  if (!title && !description) return { status: "unavailable", reason: "no_metadata" };

  const metadata: LinkMetadata = {};
  if (title) metadata.title = title;
  if (description) metadata.description = description;
  const siteName = truncate(pick(meta["og:site_name"]), MAX_SITE_NAME_LENGTH);
  if (siteName) metadata.siteName = siteName;
  const image =
    resolveImage(meta["og:image"], finalUrl) ??
    resolveImage(meta["og:image:secure_url"], finalUrl) ??
    resolveImage(meta["twitter:image"], finalUrl);
  if (image) metadata.image = image;

  return { status: "ok", metadata };
}
