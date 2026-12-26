import { type NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { fetchLinkMetadata } from "@/lib/link-preview/fetch-metadata";
import type { LinkPreviewResponse } from "@/lib/link-preview/types";
import { isSafeHttpUrl } from "@/lib/link-preview/urls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CACHE_MAX_ENTRIES = 500;
const OK_TTL_MS = 60 * 60 * 1000;
const UNAVAILABLE_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_USERS = 10_000;

// In-memory, per instance. See docs/LINK_PREVIEWS.md.
const cache = new Map<string, { value: LinkPreviewResponse; expiresAt: number }>();
const inFlight = new Map<string, Promise<LinkPreviewResponse>>();
const lookupsByUser = new Map<string, number[]>();

function readCache(key: string): LinkPreviewResponse | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  // Refresh recency for LRU eviction.
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function writeCache(key: string, value: LinkPreviewResponse) {
  const ttl = value.status === "ok" ? OK_TTL_MS : UNAVAILABLE_TTL_MS;
  cache.delete(key);
  cache.set(key, { value, expiresAt: Date.now() + ttl });
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Sliding-window limit of preview lookups per user. Returns false when exceeded. */
function consumeLookup(userId: string): boolean {
  const now = Date.now();
  const recent = (lookupsByUser.get(userId) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    lookupsByUser.set(userId, recent);
    return false;
  }
  recent.push(now);
  lookupsByUser.delete(userId);
  lookupsByUser.set(userId, recent);
  while (lookupsByUser.size > RATE_LIMIT_MAX_USERS) {
    const oldest = lookupsByUser.keys().next().value;
    if (oldest === undefined) break;
    lookupsByUser.delete(oldest);
  }
  return true;
}

function json(body: LinkPreviewResponse) {
  return NextResponse.json(body, {
    status: 200,
    headers: { "Cache-Control": "private, max-age=600" },
  });
}

function errorResponse(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return errorResponse("Unauthorized", 401);

  const raw = request.nextUrl.searchParams.get("url");
  if (!raw) return errorResponse("The url query parameter is required.", 400);
  if (!isSafeHttpUrl(raw)) return errorResponse("Only absolute http and https URLs can be previewed.", 400);

  const target = new URL(raw);
  target.hash = "";
  const key = target.href;

  const cached = readCache(key);
  if (cached) return json(cached);

  if (!consumeLookup(user.id)) {
    return NextResponse.json(
      { error: "Too many link previews. Try again in a minute." },
      { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } },
    );
  }

  let pending = inFlight.get(key);
  if (!pending) {
    pending = fetchLinkMetadata(key)
      .catch((error: unknown): LinkPreviewResponse => {
        // Log only the host, never the full URL.
        console.error("[link-preview] unexpected error", {
          host: target.hostname,
          error: error instanceof Error ? error.name : typeof error,
        });
        return { status: "unavailable", url: key, reason: "http_error" };
      })
      .then((result) => {
        writeCache(key, result);
        return result;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }

  return json(await pending);
}
