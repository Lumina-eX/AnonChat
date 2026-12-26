"use client";

import { useEffect, useState } from "react";
import type { LinkPreviewOk } from "@/lib/link-preview/types";

export const CLIENT_TIMEOUT_MS = 8_000;
const MAX_CACHED_URLS = 200;

export type LinkPreviewData = Pick<
  LinkPreviewOk,
  "url" | "hostname" | "title" | "description" | "siteName" | "image"
>;

export type LinkPreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ok"; data: LinkPreviewData }
  | { status: "unavailable" };

type Settled = Extract<LinkPreviewState, { status: "ok" | "unavailable" }>;

const UNAVAILABLE: Settled = { status: "unavailable" };

// URL -> request, shared by every bubble so the same link is fetched once.
const cache = new Map<string, Promise<Settled>>();

const optionalString = (value: unknown) => value === undefined || typeof value === "string";

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** Validates the API response shape; anything unexpected becomes `unavailable`. */
export function parseLinkPreviewResponse(body: unknown): Settled {
  if (!body || typeof body !== "object") return UNAVAILABLE;
  const value = body as Record<string, unknown>;
  if (value.status !== "ok") return UNAVAILABLE;
  if (typeof value.url !== "string" || typeof value.hostname !== "string" || !value.hostname) {
    return UNAVAILABLE;
  }
  if (!optionalString(value.title) || !optionalString(value.description) || !optionalString(value.siteName) || !optionalString(value.image)) {
    return UNAVAILABLE;
  }
  if (!value.title && !value.description) return UNAVAILABLE;

  const data: LinkPreviewData = { url: value.url, hostname: value.hostname };
  if (value.title) data.title = value.title as string;
  if (value.description) data.description = value.description as string;
  if (value.siteName) data.siteName = value.siteName as string;
  if (typeof value.image === "string" && isHttpsUrl(value.image)) data.image = value.image;
  return { status: "ok", data };
}

async function requestPreview(url: string): Promise<Settled> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
  try {
    const response = await fetch(`/api/link-preview?url=${encodeURIComponent(url)}`, {
      signal: controller.signal,
      credentials: "same-origin",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseLinkPreviewResponse(await response.json());
  } finally {
    clearTimeout(timer);
  }
}

/** Loads a preview once per URL; transport failures are not cached so they can be retried later. */
export function loadLinkPreview(url: string): Promise<Settled> {
  const existing = cache.get(url);
  if (existing) return existing;

  const pending = requestPreview(url).catch(() => {
    cache.delete(url);
    return UNAVAILABLE;
  });
  cache.set(url, pending);
  while (cache.size > MAX_CACHED_URLS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return pending;
}

/** Test helper: forget cached previews. */
export function clearLinkPreviewCache(): void {
  cache.clear();
}

/** Returns the preview state for `url`; pass null to skip the request. */
export function useLinkPreview(url: string | null): LinkPreviewState {
  const [state, setState] = useState<LinkPreviewState>({ status: "idle" });

  useEffect(() => {
    if (!url) {
      setState({ status: "idle" });
      return;
    }
    let active = true;
    setState({ status: "loading" });
    loadLinkPreview(url).then((result) => {
      if (active) setState(result);
    });
    return () => {
      active = false;
    };
  }, [url]);

  return state;
}
