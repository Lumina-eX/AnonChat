// @vitest-environment node
//
// Runs the real migration in an in-process Postgres, because de-duplication,
// aggregation and access control are all enforced in SQL.
import { readFileSync } from "fs"
import path from "path"
import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type { InvitationAnalyticsRow } from "@/lib/groups/invitation-analytics"

const migration = readFileSync(
  path.resolve(__dirname, "../scripts/025_invitation_analytics.sql"),
  "utf8",
)

let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table public.rooms (id text primary key);
    create table public.invites (
      code text primary key,
      room_id text not null references public.rooms(id) on delete cascade,
      expires_at timestamptz,
      max_uses integer,
      use_count integer not null default 0,
      is_active boolean not null default true,
      deactivation_reason text,
      created_at timestamptz not null default now()
    );
  `)
  await db.exec(migration)
  await db.exec(migration) // must be safe to re-run
}, 60_000)

afterAll(() => db?.close())

beforeEach(async () => {
  await db.exec(`
    reset role;
    delete from public.rooms;
    insert into public.rooms values ('room_1'), ('room_2');
    insert into public.invites (code, room_id) values
      ('code-a', 'room_1'), ('code-b', 'room_1'), ('code-z', 'room_2');
    set role service_role;
  `)
})

async function record(key: string, code: string, outcome: string) {
  const { rows } = await db.query<{ changed: boolean }>(
    "select public.record_invitation_event($1, $2, $3) as changed",
    [key, code, outcome],
  )
  return rows[0].changed
}

async function stats(room = "room_1", limit = 50, offset = 0) {
  const { rows } = await db.query<{ data: InvitationAnalyticsRow }>(
    `select public.get_invitation_analytics(
       $1, now() - interval '30 days', now() + interval '1 minute', $2, $3
     ) as data`,
    [room, limit, offset],
  )
  return rows[0].data
}

describe("025_invitation_analytics.sql", () => {
  it("aggregates totals and per-code counts for one group only", async () => {
    await record("1", "code-a", "joined")
    await record("2", "code-a", "rejected")
    await record("3", "code-a", "failed")
    await record("4", "code-b", "joined")
    await record("5", "code-z", "joined")

    const data = await stats()
    expect(data.totals).toEqual({ total: 4, joined: 2, rejected: 1, failed: 1 })
    expect(data.code_count).toBe(2)
    expect(data.codes.map((c) => [c.total, c.joined, c.rejected, c.failed])).toEqual([
      [3, 1, 1, 1],
      [1, 1, 0, 0],
    ])
  })

  it("counts duplicate keys once", async () => {
    expect(await record("same", "code-a", "joined")).toBe(true)
    expect(await record("same", "code-a", "joined")).toBe(false)
    expect((await stats()).totals).toMatchObject({ total: 1, joined: 1 })
  })

  it("lets a retry turn a failure into a join, but never the reverse", async () => {
    await record("same", "code-a", "failed")
    expect(await record("same", "code-a", "joined")).toBe(true)
    expect(await record("same", "code-a", "rejected")).toBe(false)
    expect((await stats()).totals).toEqual({ total: 1, joined: 1, rejected: 0, failed: 0 })
  })

  it("ignores unknown codes", async () => {
    expect(await record("1", "no-such-code", "rejected")).toBe(false)
    expect((await stats()).totals.total).toBe(0)
  })

  it("keeps history for a deleted code and removes it with the group", async () => {
    await record("1", "code-a", "joined")
    await db.exec("reset role; delete from public.invites where code = 'code-a'")
    expect((await stats()).codes[0]).toMatchObject({ status: "deleted", created_at: null, joined: 1 })

    await db.exec("delete from public.rooms where id = 'room_1'")
    expect((await stats()).totals.total).toBe(0)
  })

  it.each([
    ["active", "max_uses = 5, use_count = 1"],
    ["expired", "expires_at = now() - interval '1 hour'"],
    ["expired", "is_active = false, deactivation_reason = 'expired'"],
    ["exhausted", "max_uses = 1, use_count = 1"],
    ["inactive", "is_active = false, deactivation_reason = 'regenerated'"],
  ])("reports status %s when %s", async (status, change) => {
    await record("1", "code-a", "rejected")
    await db.exec(`reset role; update public.invites set ${change} where code = 'code-a'`)
    expect((await stats()).codes[0].status).toBe(status)
  })

  it("paginates codes without changing the totals", async () => {
    await record("1", "code-a", "joined")
    await record("2", "code-a", "joined")
    await record("3", "code-b", "joined")
    const second = await stats("room_1", 1, 1)
    expect(second.codes).toHaveLength(1)
    expect(second.codes[0].total).toBe(1)
    expect(second.totals.total).toBe(3)
    expect(second.code_count).toBe(2)
  })

  it("excludes events outside the time range", async () => {
    await record("1", "code-a", "joined")
    await db.exec("update public.invitation_analytics_events set occurred_at = now() - interval '31 days'")
    expect((await stats()).totals.total).toBe(0)
  })

  it("stores no raw code or user identifier", async () => {
    await record("1", "code-a", "joined")
    const { rows } = await db.query<Record<string, unknown>>(
      "select * from public.invitation_analytics_events",
    )
    expect(Object.keys(rows[0]).sort()).toEqual([
      "event_key", "invite_ref", "occurred_at", "outcome", "room_id",
    ])
    expect(JSON.stringify(rows)).not.toContain("code-a")
  })

  it.each(["anon", "authenticated"])("denies %s all direct access", async (role) => {
    await db.exec(`reset role; set role ${role}`)
    await expect(db.query("select * from public.invitation_analytics_events")).rejects.toThrow(/permission denied/)
    await expect(record("1", "code-a", "joined")).rejects.toThrow(/permission denied/)
    await expect(stats()).rejects.toThrow(/permission denied/)
  })
})
