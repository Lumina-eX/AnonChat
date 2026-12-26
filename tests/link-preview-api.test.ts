// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/link-preview/fetch-metadata", () => ({ fetchLinkMetadata: vi.fn() }));

import { createClient } from "@/lib/supabase/server";
import { fetchLinkMetadata } from "@/lib/link-preview/fetch-metadata";

const createClientMock = vi.mocked(createClient);
const fetchMock = vi.mocked(fetchLinkMetadata);

function mockUser(user: { id: string } | null) {
  createClientMock.mockResolvedValue({
    auth: { getUser: async () => ({ data: { user }, error: null }) },
  } as unknown as Awaited<ReturnType<typeof createClient>>);
}

/** Fresh module state (cache and rate limit) for every test. */
async function loadRoute() {
  vi.resetModules();
  return import("@/app/api/link-preview/route");
}

function request(url?: string) {
  const query = url === undefined ? "" : `?url=${encodeURIComponent(url)}`;
  return new NextRequest(`http://localhost/api/link-preview${query}`);
}

const OK = {
  status: "ok" as const,
  url: "https://example.com/",
  hostname: "example.com",
  title: "Example",
  description: "Example page",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockUser({ id: "user-1" });
  fetchMock.mockResolvedValue(OK);
});

describe("GET /api/link-preview", () => {
  it("returns 401 without a user", async () => {
    mockUser(null);
    const { GET } = await loadRoute();
    const response = await GET(request("https://example.com/"));
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a missing, invalid or javascript: url", async () => {
    const { GET } = await loadRoute();
    for (const url of [undefined, "", "not a url", "javascript:alert(1)", "file:///etc/passwd", "https://u:p@a.com/"]) {
      const response = await GET(request(url));
      expect(response.status, String(url)).toBe(400);
      const body = await response.json();
      expect(typeof body.error).toBe("string");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 200 ok with normalized metadata and private cache headers", async () => {
    const { GET, runtime } = await loadRoute();
    expect(runtime).toBe("nodejs");
    const response = await GET(request("https://example.com/"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=600");
    expect(await response.json()).toEqual(OK);
    expect(fetchMock).toHaveBeenCalledWith("https://example.com/");
  });

  it("returns 200 unavailable when the fetcher cannot preview", async () => {
    fetchMock.mockResolvedValue({ status: "unavailable", url: "https://example.com/", reason: "blocked" });
    const { GET } = await loadRoute();
    const response = await GET(request("https://example.com/"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "unavailable",
      url: "https://example.com/",
      reason: "blocked",
    });
  });

  it("maps unexpected errors to unavailable http_error and logs only the host", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error("boom"));
    const { GET } = await loadRoute();
    const response = await GET(request("https://secret.example.com/private/path?token=abc"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "unavailable", reason: "http_error" });
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).toContain("secret.example.com");
    expect(logged).not.toContain("/private/path");
    expect(logged).not.toContain("token=abc");
    consoleError.mockRestore();
  });

  it("serves repeated URLs from the cache without fetching again", async () => {
    const { GET } = await loadRoute();
    await GET(request("https://example.com/"));
    const second = await GET(request("https://example.com/#section"));
    expect(await second.json()).toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mockUser({ id: "user-2" });
    await GET(request("https://example.com/"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns 429 after 20 previews per minute for the same user", async () => {
    const { GET } = await loadRoute();
    for (let i = 0; i < 20; i++) {
      const response = await GET(request(`https://example.com/${i}`));
      expect(response.status).toBe(200);
    }
    const limited = await GET(request("https://example.com/21"));
    expect(limited.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(20);

    mockUser({ id: "user-2" });
    expect((await GET(request("https://example.com/21"))).status).toBe(200);
  });
});
