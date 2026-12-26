// @vitest-environment node
import { readFileSync } from "fs"
import path from "path"
import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

const migration = readFileSync(
  path.resolve(__dirname, "../scripts/026_message_reporting.sql"),
  "utf8",
)

const REPORTER_ID = "00000000-0000-4000-8000-000000000001"
const MODERATOR_ID = "00000000-0000-4000-8000-000000000002"
const OWNER_ID = "00000000-0000-4000-8000-000000000003"
const STRANGER_ID = "00000000-0000-4000-8000-000000000004"
const MESSAGE_ID = "00000000-0000-4000-8000-000000000010"
const OTHER_GROUP_MESSAGE_ID = "00000000-0000-4000-8000-000000000011"
const EXPIRED_MESSAGE_ID = "00000000-0000-4000-8000-000000000012"

let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid
      language sql stable
      as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;

    create table public.rooms (
      id text primary key,
      created_by uuid not null references auth.users(id),
      owner_wallet text not null
    );
    create table public.profiles (
      id uuid primary key references auth.users(id) on delete cascade,
      wallet_address text unique
    );
    create table public.room_members (
      user_id uuid not null references auth.users(id) on delete cascade,
      room_id text not null references public.rooms(id) on delete cascade,
      removed_at timestamptz,
      primary key (user_id, room_id)
    );
    create table public.group_membership (
      group_id text not null references public.rooms(id) on delete cascade,
      wallet_address text not null,
      role text not null,
      primary key (group_id, wallet_address)
    );
    create table public.group_multisig_owners (
      group_id text not null references public.rooms(id) on delete cascade,
      user_id uuid references auth.users(id) on delete set null,
      removed_at timestamptz
    );
    create table public.messages (
      id uuid primary key,
      room_id text not null references public.rooms(id) on delete cascade,
      expires_at timestamptz,
      retention_expires_at timestamptz
    );
    alter table public.messages enable row level security;
    create policy "Active room members can read test messages"
      on public.messages for select
      using (
        exists (
          select 1 from public.room_members rm
          where rm.room_id = messages.room_id
            and rm.user_id = auth.uid()
            and rm.removed_at is null
        )
      );
    grant select on public.room_members, public.messages to authenticated;
  `)
  await db.exec(migration)
  await db.exec(migration)
}, 60_000)

afterAll(async () => {
  await db?.close()
})

beforeEach(async () => {
  await db.exec(`
    reset role;
    delete from public.rooms;
    delete from auth.users;
    insert into auth.users (id) values
      ('${REPORTER_ID}'), ('${MODERATOR_ID}'), ('${OWNER_ID}'), ('${STRANGER_ID}');
    insert into public.rooms (id, created_by, owner_wallet) values
      ('group-1', '${OWNER_ID}', 'GOWNER'),
      ('group-2', '${OWNER_ID}', 'GOWNER');
    insert into public.profiles (id, wallet_address) values
      ('${REPORTER_ID}', 'GREPORTER'),
      ('${MODERATOR_ID}', 'GMODERATOR'),
      ('${OWNER_ID}', 'GOWNER'),
      ('${STRANGER_ID}', 'GSTRANGER');
    insert into public.group_membership (group_id, wallet_address, role) values
      ('group-1', 'GREPORTER', 'member'),
      ('group-1', 'GMODERATOR', 'moderator');
    insert into public.room_members (user_id, room_id) values
      ('${REPORTER_ID}', 'group-1'),
      ('${MODERATOR_ID}', 'group-1');
    insert into public.messages (id, room_id) values
      ('${MESSAGE_ID}', 'group-1'),
      ('${OTHER_GROUP_MESSAGE_ID}', 'group-2');
    insert into public.messages (id, room_id, expires_at)
      values ('${EXPIRED_MESSAGE_ID}', 'group-1', now() - interval '1 minute');
  `)
})

async function authenticate(userId: string) {
  await db.exec("reset role")
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId])
  await db.exec("set role authenticated")
}

async function createReport(
  messageId = MESSAGE_ID,
  groupId = "group-1",
  reason = "This message should be reviewed.",
) {
  const { rows } = await db.query<{ id: string }>(
    "select id from public.submit_message_report($1, $2, $3)",
    [groupId, messageId, reason],
  )
  return rows[0].id
}

describe("026_message_reporting.sql", () => {
  it("allows only active members to report live messages in the same group", async () => {
    await authenticate(REPORTER_ID)
    await createReport()

    await expect(
      createReport("00000000-0000-4000-8000-000000000099"),
    ).rejects.toMatchObject({ code: "P0002" })
    await expect(
      createReport(OTHER_GROUP_MESSAGE_ID),
    ).rejects.toMatchObject({ code: "P0002" })
    await expect(
      createReport(EXPIRED_MESSAGE_ID),
    ).rejects.toMatchObject({ code: "P0002" })
    await expect(
      createReport(MESSAGE_ID, "group-1", "short"),
    ).rejects.toMatchObject({ code: "22023" })
    await expect(
      createReport(MESSAGE_ID, "group-1", "\t\t\t\t\t\t\t\t\t\t"),
    ).rejects.toMatchObject({ code: "22023" })

    await db.exec("reset role")
    await db.query(
      "update public.room_members set removed_at = now() where user_id = $1 and room_id = 'group-1'",
      [REPORTER_ID],
    )
    await authenticate(REPORTER_ID)
    await expect(
      createReport(),
    ).rejects.toMatchObject({ code: "P0002" })

    await authenticate(STRANGER_ID)
    await expect(
      createReport(),
    ).rejects.toMatchObject({ code: "P0002" })
  })

  it("rejects duplicate active reports using the partial unique index", async () => {
    await authenticate(REPORTER_ID)
    await createReport()

    await expect(
      createReport(),
    ).rejects.toThrow(/message_reports_unique_active_reporter_message_idx/)
  })

  it("limits report visibility to reviewers and atomically audits valid transitions", async () => {
    await authenticate(REPORTER_ID)
    const reportId = await createReport()
    const reporterRows = await db.query("select id from public.message_reports")
    expect(reporterRows.rows).toHaveLength(0)

    await expect(
      db.query(
        "select * from public.transition_message_report_status('group-1', $1, 'in_review')",
        [reportId],
      ),
    ).rejects.toMatchObject({ code: "42501" })

    await authenticate(STRANGER_ID)
    const strangerRows = await db.query("select id from public.message_reports")
    expect(strangerRows.rows).toHaveLength(0)

    await authenticate(MODERATOR_ID)
    const visibleReports = await db.query("select id from public.message_reports")
    expect(visibleReports.rows).toEqual([{ id: reportId }])

    const movedToReview = await db.query<{ status: string; reviewed_at: string }>(
      "select status, reviewed_at from public.transition_message_report_status('group-1', $1, 'in_review')",
      [reportId],
    )
    expect(movedToReview.rows[0].status).toBe("in_review")
    expect(movedToReview.rows[0].reviewed_at).toBeTruthy()
    await expect(
      db.query(
        "select * from public.transition_message_report_status('group-1', $1, 'open')",
        [reportId],
      ),
    ).rejects.toMatchObject({ code: "22023" })

    await db.query(
      "select * from public.transition_message_report_status('group-1', $1, 'resolved')",
      [reportId],
    )
    const history = await db.query<{
      actor_user_id: string
      from_status: string
      to_status: string
      created_at: string
    }>(
      "select actor_user_id, from_status, to_status, created_at from public.message_report_events order by created_at",
    )
    expect(history.rows).toHaveLength(2)
    expect(history.rows.map((event) => [event.from_status, event.to_status])).toEqual(expect.arrayContaining([
      ["open", "in_review"],
      ["in_review", "resolved"],
    ]))
    expect(history.rows.every((event) => event.actor_user_id === MODERATOR_ID && event.created_at)).toBe(true)

    await authenticate(REPORTER_ID)
    expect(await createReport()).not.toBe(reportId)
  })

  it("retains a deleted message reference but cascades reports when its group is deleted", async () => {
    await authenticate(REPORTER_ID)
    const reportId = await createReport()
    await authenticate(MODERATOR_ID)
    await db.query(
      "select * from public.transition_message_report_status('group-1', $1, 'in_review')",
      [reportId],
    )

    await db.exec("reset role")
    await db.query("delete from public.messages where id = $1", [MESSAGE_ID])
    const retained = await db.query<{ message_id: string }>(
      "select message_id from public.message_reports where id = $1",
      [reportId],
    )
    expect(retained.rows[0].message_id).toBe(MESSAGE_ID)

    await db.query("delete from public.rooms where id = 'group-1'")
    const afterGroupDelete = await db.query("select id from public.message_reports")
    const eventsAfterGroupDelete = await db.query("select id from public.message_report_events")
    expect(afterGroupDelete.rows).toHaveLength(0)
    expect(eventsAfterGroupDelete.rows).toHaveLength(0)
  })
})
