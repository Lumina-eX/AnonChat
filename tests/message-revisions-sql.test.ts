// @vitest-environment node
//
// Runs the real migration in an in-process Postgres, because version capture,
// the revision counter and access control are all enforced in SQL.
import { readFileSync } from "fs"
import path from "path"
import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

const migration = readFileSync(
  path.resolve(__dirname, "../scripts/026_message_revisions.sql"),
  "utf8",
)

const AUTHOR = "11111111-1111-1111-1111-111111111111"
const OTHER = "22222222-2222-2222-2222-222222222222"
const MESSAGE = "33333333-3333-3333-3333-333333333333"

let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    -- Supabase grants every privilege on new public tables to the API roles;
    -- the migration has to take away what they must not have.
    grant usage on schema public to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;

    create table public.messages (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null,
      room_id text not null,
      content text not null,
      created_at timestamptz not null default now(),
      edited_at timestamptz
    );
    alter table public.messages enable row level security;
    create policy "read" on public.messages for select using (true);
    create policy "Users can update their own messages" on public.messages
      for update using (auth.uid() = user_id);
    create policy "Users can delete their own messages" on public.messages
      for delete using (auth.uid() = user_id);
    create policy "insert own" on public.messages
      for insert with check (auth.uid() = user_id);
  `)
  await db.exec(migration)
  await db.exec(migration) // must be safe to re-run
}, 60_000)

afterAll(() => db?.close())

beforeEach(async () => {
  await db.exec(`
    reset role;
    delete from public.messages;
    insert into public.messages (id, user_id, room_id, content, created_at)
    values ('${MESSAGE}', '${AUTHOR}', 'room_1', 'first', '2026-12-20T10:00:00Z');
  `)
})

async function as(userId: string, sql: string, params: unknown[] = []) {
  await db.exec("reset role")
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId])
  await db.exec("set role authenticated")
  try {
    return await db.query<Record<string, unknown>>(sql, params)
  } finally {
    await db.exec("reset role")
  }
}

async function revisions() {
  await db.exec("reset role")
  const { rows } = await db.query<{
    version: number
    content: string
    version_created_at: Date
  }>(
    "select version, content, version_created_at from public.message_revisions order by version",
  )
  return rows
}

async function revisionCount() {
  await db.exec("reset role")
  const { rows } = await db.query<{ revision_count: number }>(
    "select revision_count from public.messages where id = $1",
    [MESSAGE],
  )
  return rows[0]?.revision_count
}

describe("026_message_revisions.sql", () => {
  it("stores the previous text as versions 1 and 2 after two edits", async () => {
    await as(AUTHOR, "update public.messages set content = 'second', edited_at = '2026-12-20T10:01:00Z' where id = $1", [MESSAGE])
    await as(AUTHOR, "update public.messages set content = 'third', edited_at = '2026-12-20T10:02:00Z' where id = $1", [MESSAGE])

    const rows = await revisions()
    expect(rows.map((r) => [r.version, r.content])).toEqual([
      [1, "first"],
      [2, "second"],
    ])
    expect(rows[0].version_created_at.toISOString()).toBe("2026-12-20T10:00:00.000Z")
    expect(rows[1].version_created_at.toISOString()).toBe("2026-12-20T10:01:00.000Z")
    expect(await revisionCount()).toBe(2)
  })

  it("does not create a revision when content is unchanged", async () => {
    await as(AUTHOR, "update public.messages set content = 'first', edited_at = now() where id = $1", [MESSAGE])
    expect(await revisions()).toEqual([])
    expect(await revisionCount()).toBe(0)
  })

  it("does not let the client set revision_count", async () => {
    await as(AUTHOR, "update public.messages set revision_count = 99 where id = $1", [MESSAGE])
    expect(await revisionCount()).toBe(0)

    await as(AUTHOR, "update public.messages set content = 'second', revision_count = 50 where id = $1", [MESSAGE])
    expect(await revisionCount()).toBe(1)
    expect((await revisions()).map((r) => r.version)).toEqual([1])
  })

  it("does not let the client set revision_count when creating a message", async () => {
    const created = await as(
      AUTHOR,
      "insert into public.messages (user_id, room_id, content, revision_count) values ($1, 'room_1', 'new', 7) returning revision_count",
      [AUTHOR],
    )
    expect(created.rows).toEqual([{ revision_count: 0 }])
  })

  it("lets only the author read the revisions", async () => {
    await as(AUTHOR, "update public.messages set content = 'second' where id = $1", [MESSAGE])

    const own = await as(AUTHOR, "select content from public.message_revisions")
    expect(own.rows).toEqual([{ content: "first" }])

    const other = await as(OTHER, "select content from public.message_revisions")
    expect(other.rows).toEqual([])
  })

  it("does not let an authenticated user write revisions directly", async () => {
    await as(AUTHOR, "update public.messages set content = 'second' where id = $1", [MESSAGE])

    await expect(
      as(
        AUTHOR,
        "insert into public.message_revisions (message_id, version, content, version_created_at) values ($1, 9, 'fake', now())",
        [MESSAGE],
      ),
    ).rejects.toThrow(/permission denied/)
    await expect(as(AUTHOR, "update public.message_revisions set content = 'fake'")).rejects.toThrow(
      /permission denied/,
    )
    await expect(as(AUTHOR, "delete from public.message_revisions")).rejects.toThrow(/permission denied/)
    await expect(as(AUTHOR, "truncate public.message_revisions")).rejects.toThrow(/permission denied/)

    expect((await revisions()).map((r) => [r.version, r.content])).toEqual([[1, "first"]])
  })

  it("deletes the revisions with the message", async () => {
    await as(AUTHOR, "update public.messages set content = 'second' where id = $1", [MESSAGE])
    expect(await revisions()).toHaveLength(1)

    await as(AUTHOR, "delete from public.messages where id = $1", [MESSAGE])
    expect(await revisions()).toEqual([])
  })
})
