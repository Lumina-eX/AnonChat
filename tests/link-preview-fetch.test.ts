// @vitest-environment node
import http, { type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchLinkMetadata,
  type FetchLinkMetadataOptions,
  type LookupAllFunction,
} from "@/lib/link-preview/fetch-metadata";
import { isBlockedAddress } from "@/lib/link-preview/ip";

const HOST = "preview.test";
let server: http.Server;
let port: number;
let base: string;
let lastHeaders: IncomingHttpHeaders | null = null;
let bigBodyClosedEarly: Promise<boolean> | null = null;

const OG_PAGE = `<!doctype html><html><head>
  <title>Fallback</title>
  <meta property="og:title" content="Local &amp; Safe">
  <meta property="og:description" content="A test page">
  <meta property="og:site_name" content="Preview Test">
  <meta property="og:image" content="https://cdn.example.com/a.png">
</head><body>hello</body></html>`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    lastHeaders = req.headers;
    const path = req.url ?? "/";
    if (path === "/og") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(OG_PAGE);
    } else if (path === "/to-private") {
      res.writeHead(302, { Location: "http://10.0.0.1/" });
      res.end();
    } else if (path.startsWith("/hop/")) {
      const n = Number(path.slice(5));
      res.writeHead(302, { Location: n > 1 ? `/hop/${n - 1}` : "/og" });
      res.end();
    } else if (path === "/png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.alloc(100));
    } else if (path === "/declared-huge") {
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": String(6 * 1024 * 1024) });
      res.write("<html><head>");
      // Never finishes; the client must not read it.
    } else if (path === "/big") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.write(`<html><head><meta property="og:title" content="Early">`);
      const chunk = Buffer.alloc(64 * 1024, " ");
      let written = 0;
      bigBodyClosedEarly = new Promise((resolve) => {
        res.on("close", () => resolve(written < 2 * 1024 * 1024));
        // Write in paced chunks so an early disconnect is observable.
        const writeMore = () => {
          if (res.destroyed) return;
          if (written >= 2 * 1024 * 1024) {
            res.end(`<meta property="og:description" content="Late"></head></html>`);
            return;
          }
          written += chunk.length;
          res.write(chunk);
          setTimeout(writeMore, 2);
        };
        writeMore();
      });
    } else if (path === "/slow") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.write("<html><head>");
      // Never ends.
    } else if (path === "/error") {
      res.writeHead(500, { "Content-Type": "text/html" });
      res.end(OG_PAGE);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://${HOST}:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  lastHeaders = null;
});

const localLookup: LookupAllFunction = (_hostname, _options, callback) => {
  callback(null, [{ address: "127.0.0.1", family: 4 }]);
};

/** Allows only the local test server; everything else uses the real block list. */
function options(overrides: FetchLinkMetadataOptions = {}): FetchLinkMetadataOptions {
  return {
    lookup: localLookup,
    isBlocked: (ip) => (ip === "127.0.0.1" ? false : isBlockedAddress(ip)),
    timeoutMs: 2000,
    allowedPorts: [port],
    ...overrides,
  };
}

describe("fetchLinkMetadata", () => {
  it("returns normalized metadata for a page with og tags", async () => {
    const result = await fetchLinkMetadata(`${base}/og`, options());
    expect(result).toEqual({
      status: "ok",
      url: `${base}/og`,
      hostname: HOST,
      title: "Local & Safe",
      description: "A test page",
      siteName: "Preview Test",
      image: "https://cdn.example.com/a.png",
    });
  });

  it("sends a fixed user agent, html accept, identity encoding and no cookies", async () => {
    await fetchLinkMetadata(`${base}/og`, options());
    expect(lastHeaders?.["user-agent"]).toBe("AnonChatLinkPreview/1.0");
    expect(lastHeaders?.accept).toBe("text/html,application/xhtml+xml");
    expect(lastHeaders?.["accept-encoding"]).toBe("identity");
    expect(lastHeaders?.cookie).toBeUndefined();
  });

  it("blocks a redirect to a private IP", async () => {
    const result = await fetchLinkMetadata(`${base}/to-private`, options());
    expect(result).toMatchObject({ status: "unavailable", reason: "blocked" });
  });

  it("blocks when DNS resolves to loopback with the real block list", async () => {
    const lookup = vi.fn(localLookup);
    const result = await fetchLinkMetadata(`${base}/og`, {
      lookup,
      allowedPorts: [port],
      timeoutMs: 2000,
    });
    expect(result).toMatchObject({ status: "unavailable", reason: "blocked" });
    expect(lookup).toHaveBeenCalled();
    expect(lastHeaders).toBeNull();
  });

  it("blocks when any resolved address is private", async () => {
    const lookup: LookupAllFunction = (_h, _o, cb) =>
      cb(null, [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ]);
    const result = await fetchLinkMetadata(`http://${HOST}/`, { lookup, timeoutMs: 2000 });
    expect(result).toMatchObject({ status: "unavailable", reason: "blocked" });
  });

  it("follows up to 3 redirects", async () => {
    const result = await fetchLinkMetadata(`${base}/hop/3`, options());
    expect(result).toMatchObject({ status: "ok", title: "Local & Safe", url: `${base}/hop/3` });
  });

  it("fails after 4 redirects", async () => {
    const result = await fetchLinkMetadata(`${base}/hop/4`, options());
    expect(result).toMatchObject({ status: "unavailable", reason: "too_many_redirects" });
  });

  it("rejects non-HTML content types", async () => {
    const result = await fetchLinkMetadata(`${base}/png`, options());
    expect(result).toMatchObject({ status: "unavailable", reason: "not_html" });
  });

  it("rejects a declared Content-Length above 5 MB without reading", async () => {
    const result = await fetchLinkMetadata(`${base}/declared-huge`, options());
    expect(result).toMatchObject({ status: "unavailable", reason: "too_large" });
  });

  it("stops reading a 2 MB body at maxBytes and parses what was read", async () => {
    const result = await fetchLinkMetadata(`${base}/big`, options({ maxBytes: 128 * 1024 }));
    expect(result).toMatchObject({ status: "ok", title: "Early" });
    expect(result).not.toHaveProperty("description");
    await expect(bigBodyClosedEarly).resolves.toBe(true);
  });

  it("times out on a slow server", async () => {
    const started = Date.now();
    const result = await fetchLinkMetadata(`${base}/slow`, options({ timeoutMs: 200 }));
    expect(result).toMatchObject({ status: "unavailable", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("maps non-2xx/3xx responses to http_error", async () => {
    const result = await fetchLinkMetadata(`${base}/error`, options());
    expect(result).toMatchObject({ status: "unavailable", reason: "http_error" });
  });

  it("blocks ports other than 80 and 443 by default", async () => {
    const lookup = vi.fn(localLookup);
    const result = await fetchLinkMetadata(`http://${HOST}:8080/`, {
      lookup,
      isBlocked: () => false,
      timeoutMs: 2000,
    });
    expect(result).toMatchObject({ status: "unavailable", reason: "blocked" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("blocks localhost and private literals before connecting", async () => {
    const lookup = vi.fn(localLookup);
    for (const url of ["http://localhost/", "http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/latest"]) {
      const result = await fetchLinkMetadata(url, { lookup, isBlocked: () => false, timeoutMs: 2000 });
      expect(result, url).toMatchObject({ status: "unavailable", reason: "blocked" });
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects unsafe input URLs", async () => {
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "/relative", "https://u:p@example.com/"]) {
      const result = await fetchLinkMetadata(url, options());
      expect(result, url).toMatchObject({ status: "unavailable", reason: "invalid_url" });
    }
  });
});
