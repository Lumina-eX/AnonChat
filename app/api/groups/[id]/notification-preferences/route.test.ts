import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, PATCH } from "./route";

const { authGetUser, from, preferences } = vi.hoisted(() => ({
  authGetUser: vi.fn(),
  from: vi.fn(),
  preferences: new Map<string, { muted_until: string | null }>(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    auth: { getUser: authGetUser },
    from,
  }),
}));

function makeRequest(body?: unknown): NextRequest {
  return new Request("http://localhost/api/groups/group/notification-preferences", {
    method: body === undefined ? "GET" : "PATCH",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as NextRequest;
}

describe("group notification preference API", () => {
  beforeEach(() => {
    preferences.clear();
    authGetUser.mockReset().mockResolvedValue({
      data: { user: { id: "user-1", user_metadata: {} } },
      error: null,
    });
    from.mockReset().mockImplementation((table: string) => {
      const filters: Record<string, string> = {};
      let isDeleting = false;
      const query = {
        select: vi.fn(),
        eq: vi.fn(),
        maybeSingle: vi.fn(),
        upsert: vi.fn(),
        delete: vi.fn(),
        single: vi.fn(),
      };
      query.select.mockImplementation(() => query);
      query.eq.mockImplementation((key: string, value: string) => {
        filters[key] = value;
        if (
          isDeleting &&
          table === "group_notification_preferences" &&
          filters.user_id &&
          filters.group_id
        ) {
          preferences.delete(`${filters.user_id}:${filters.group_id}`);
        }
        return query;
      });
      query.maybeSingle.mockImplementation(async () => {
        if (table === "rooms") {
          return {
            data: {
              id: filters.id,
              created_by: "user-1",
              owner_wallet: null,
              is_private: false,
            },
            error: null,
          };
        }
        return {
          data: preferences.get(`${filters.user_id}:${filters.group_id}`) ?? null,
          error: null,
        };
      });
      query.upsert.mockImplementation((row: {
        user_id: string;
        group_id: string;
        muted_until: string | null;
      }) => {
        preferences.set(`${row.user_id}:${row.group_id}`, {
          muted_until: row.muted_until,
        });
        return query;
      });
      query.delete.mockImplementation(() => {
        isDeleting = true;
        return query;
      });
      query.single.mockImplementation(async () => ({
        data: preferences.get(`${filters.user_id}:${filters.group_id}`) ?? null,
        error: null,
      }));
      return query;
    });
  });

  it("persists preferences independently for each group and reloads them", async () => {
    const firstUpdate = await PATCH(
      makeRequest({ duration: "one_hour" }),
      { params: Promise.resolve({ id: "group-a" }) },
    );
    const secondUpdate = await PATCH(
      makeRequest({ duration: "indefinite" }),
      { params: Promise.resolve({ id: "group-b" }) },
    );

    expect(firstUpdate.status).toBe(200);
    expect(secondUpdate.status).toBe(200);
    expect(preferences.size).toBe(2);
    expect(preferences.get("user-1:group-a")?.muted_until).not.toBeNull();
    expect(preferences.get("user-1:group-b")?.muted_until).toBeNull();

    const response = await GET(
      makeRequest(),
      { params: Promise.resolve({ id: "group-a" }) },
    );
    await expect(response.json()).resolves.toMatchObject({
      muted: true,
      mutedUntil: preferences.get("user-1:group-a")?.muted_until,
    });

    const unmuteResponse = await PATCH(
      makeRequest({ duration: "unmuted" }),
      { params: Promise.resolve({ id: "group-a" }) },
    );
    await expect(unmuteResponse.json()).resolves.toEqual({
      muted: false,
      mutedUntil: null,
    });
    expect(preferences.has("user-1:group-a")).toBe(false);
    expect(preferences.has("user-1:group-b")).toBe(true);
  });
});
