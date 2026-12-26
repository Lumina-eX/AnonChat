import dns, { type LookupAddress } from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type Socket } from "node:net";
import { isBlockedAddress, isBlockedHostname } from "@/lib/link-preview/ip";
import { parseMetadata } from "@/lib/link-preview/parse-metadata";
import type {
  LinkPreviewResponse,
  LinkPreviewUnavailableReason,
} from "@/lib/link-preview/types";
import { isSafeHttpUrl } from "@/lib/link-preview/urls";

/** Server-only: SSRF-safe fetcher for link preview metadata. */

export const FETCH_TIMEOUT_MS = 5_000;
export const MAX_READ_BYTES = 512 * 1024;
export const MAX_DECLARED_BYTES = 5 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const ALLOWED_PORTS: readonly number[] = [80, 443];
export const USER_AGENT = "AnonChatLinkPreview/1.0";

const HTML_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml"]);

/** Same shape as `dns.lookup(hostname, { all: true }, callback)`. */
export type LookupAllFunction = (
  hostname: string,
  options: { all: true; family?: number },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export interface FetchLinkMetadataOptions {
  /** DNS resolver; defaults to `dns.lookup`. */
  lookup?: LookupAllFunction;
  /** Address filter applied to every resolved and connected IP; defaults to `isBlockedAddress`. */
  isBlocked?: (ip: string) => boolean;
  /** Total time budget for all hops, including connect and read. */
  timeoutMs?: number;
  /** Maximum body bytes read before the connection is closed. */
  maxBytes?: number;
  /** Maximum number of redirects followed. */
  maxRedirects?: number;
  /** Ports that may be contacted; defaults to 80 and 443. Only tests should change it. */
  allowedPorts?: readonly number[];
}

class PreviewError extends Error {
  constructor(readonly reason: LinkPreviewUnavailableReason) {
    super(reason);
    this.name = "PreviewError";
  }
}

type HopResult = { kind: "redirect"; location: string } | { kind: "html"; html: string };

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

function defaultPort(url: URL): number {
  return url.protocol === "https:" ? 443 : 80;
}

/** Step 1: validation before any connection is opened. */
function assertAllowedTarget(
  url: URL,
  isBlocked: (ip: string) => boolean,
  allowedPorts: readonly number[],
): void {
  if (!isSafeHttpUrl(url)) throw new PreviewError("blocked");
  const port = url.port ? Number(url.port) : defaultPort(url);
  if (!allowedPorts.includes(port)) throw new PreviewError("blocked");
  const host = stripBrackets(url.hostname);
  if (isBlockedHostname(host)) throw new PreviewError("blocked");
  // IP literals skip DNS, so check them against the active filter here too.
  if (isIP(host) && isBlocked(host)) throw new PreviewError("blocked");
}

type NodeLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * Step 2: a `lookup` for `http.request` that resolves every address and
 * fails when any of them is blocked. Supports both Node call forms
 * (`options.all` true or false). Because the connection uses the address
 * validated here, DNS rebinding cannot swap in a private IP.
 */
function createSafeLookup(lookupAll: LookupAllFunction, isBlocked: (ip: string) => boolean) {
  return (
    hostname: string,
    options: dns.LookupOptions | NodeLookupCallback,
    maybeCallback?: NodeLookupCallback,
  ) => {
    const callback = (typeof options === "function" ? options : maybeCallback) as NodeLookupCallback;
    const opts: dns.LookupOptions = typeof options === "function" ? {} : options ?? {};
    const family =
      opts.family === "IPv4" ? 4 : opts.family === "IPv6" ? 6 : typeof opts.family === "number" ? opts.family : 0;

    lookupAll(hostname, { all: true, family }, (error, addresses) => {
      if (error) return callback(error, []);
      if (!Array.isArray(addresses) || addresses.length === 0) {
        const notFound = new Error(`No addresses for host`) as NodeJS.ErrnoException;
        notFound.code = "ENOTFOUND";
        return callback(notFound, []);
      }
      if (addresses.some((entry) => isBlocked(entry.address))) {
        return callback(new PreviewError("blocked"), []);
      }
      if (opts.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

function requestHop(
  url: URL,
  deadline: number,
  settings: Required<Omit<FetchLinkMetadataOptions, "lookup">> & { lookup: LookupAllFunction },
): Promise<HopResult> {
  return new Promise<HopResult>((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new PreviewError("timeout"));

    let settled = false;
    const client = url.protocol === "https:" ? https : http;
    const request = client.request({
      protocol: url.protocol,
      hostname: stripBrackets(url.hostname),
      port: url.port ? Number(url.port) : defaultPort(url),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      agent: false,
      lookup: createSafeLookup(settings.lookup, settings.isBlocked) as unknown as typeof dns.lookup,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Encoding": "identity",
      },
    });

    const finish = (error: PreviewError | null, result?: HopResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.destroy();
      if (error) reject(error);
      else resolve(result as HopResult);
    };

    const timer = setTimeout(() => finish(new PreviewError("timeout")), remaining);

    request.on("socket", (socket: Socket) => {
      // Defense in depth: verify the address actually connected to.
      socket.once("connect", () => {
        const remote = socket.remoteAddress;
        if (!remote || settings.isBlocked(remote)) finish(new PreviewError("blocked"));
      });
    });

    request.on("error", (error: Error) => {
      finish(error instanceof PreviewError ? error : new PreviewError("http_error"));
    });

    request.on("response", (response: IncomingMessage) => {
      response.on("error", () => finish(new PreviewError("http_error")));
      response.on("aborted", () => finish(new PreviewError("http_error")));
      const status = response.statusCode ?? 0;

      if (status >= 300 && status < 400) {
        const location = response.headers.location;
        response.resume();
        if (!location) return finish(new PreviewError("http_error"));
        return finish(null, { kind: "redirect", location });
      }
      if (status < 200 || status >= 300) return finish(new PreviewError("http_error"));

      const contentType = (response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (!HTML_CONTENT_TYPES.has(contentType)) return finish(new PreviewError("not_html"));

      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_DECLARED_BYTES) {
        return finish(new PreviewError("too_large"));
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let tail = "";
      const done = () => finish(null, { kind: "html", html: Buffer.concat(chunks).toString("utf8") });

      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        const take = Math.min(chunk.length, settings.maxBytes - total);
        const part = take < chunk.length ? chunk.subarray(0, take) : chunk;
        chunks.push(part);
        total += part.length;

        const window = tail + part.toString("latin1");
        tail = window.slice(-8);
        if (total >= settings.maxBytes || /<\/head\s*>/i.test(window)) done();
      });
      response.on("end", done);
    });

    request.end();
  });
}

function unavailable(url: string, reason: LinkPreviewUnavailableReason): LinkPreviewResponse {
  return { status: "unavailable", url, reason };
}

/**
 * Fetches a page and returns normalized preview metadata. Never throws for
 * network or content problems; returns `{ status: "unavailable", reason }`.
 */
export async function fetchLinkMetadata(
  url: string,
  options: FetchLinkMetadataOptions = {},
): Promise<LinkPreviewResponse> {
  const settings = {
    lookup: options.lookup ?? (dns.lookup as unknown as LookupAllFunction),
    isBlocked: options.isBlocked ?? isBlockedAddress,
    timeoutMs: options.timeoutMs ?? FETCH_TIMEOUT_MS,
    maxBytes: options.maxBytes ?? MAX_READ_BYTES,
    maxRedirects: options.maxRedirects ?? MAX_REDIRECTS,
    allowedPorts: options.allowedPorts ?? ALLOWED_PORTS,
  };

  let original: URL;
  try {
    original = new URL(url);
  } catch {
    return unavailable(url, "invalid_url");
  }
  if (!isSafeHttpUrl(original)) return unavailable(url, "invalid_url");

  const deadline = Date.now() + settings.timeoutMs;
  let current = original;

  try {
    for (let redirects = 0; ; redirects++) {
      assertAllowedTarget(current, settings.isBlocked, settings.allowedPorts);
      const hop = await requestHop(current, deadline, settings);
      if (hop.kind === "html") {
        const parsed = parseMetadata(hop.html, current.href);
        if (parsed.status !== "ok") return unavailable(original.href, parsed.reason);
        return {
          status: "ok",
          url: original.href,
          hostname: stripBrackets(original.hostname),
          ...parsed.metadata,
        };
      }
      if (redirects >= settings.maxRedirects) throw new PreviewError("too_many_redirects");
      let next: URL;
      try {
        next = new URL(hop.location, current);
      } catch {
        throw new PreviewError("blocked");
      }
      current = next;
    }
  } catch (error) {
    if (error instanceof PreviewError) return unavailable(original.href, error.reason);
    throw error;
  }
}
