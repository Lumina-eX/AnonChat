// @vitest-environment node
import { readFileSync } from "fs"
import path from "path"
import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const migration = readFileSync(
  path.resolve(__dirname, "../scripts/026_stellar_transaction_audit_verification.sql"),
  "utf8",
)

const VERIFICATION_KEY = "a".repeat(64)
const TRANSACTION_HASH = "b".repeat(64)

let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create function auth.uid() returns uuid
      language sql stable
      as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text
      language sql stable
      as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
    grant usage on schema auth to authenticated, service_role;
    grant execute on function auth.uid() to authenticated, service_role;
    grant execute on function auth.role() to service_role;

    create table public.rooms (
      id text primary key,
      is_private boolean not null default false,
      created_by uuid
    );
    create table public.room_members (
      room_id text not null,
      user_id uuid not null,
      removed_at timestamptz
    );
    insert into public.rooms (id, is_private) values ('group-1', false);

    create table public.stellar_transaction_verifications (
      id uuid primary key default gen_random_uuid(),
      transaction_hash text,
      group_action_event_id uuid,
      group_id text references public.rooms(id) on delete cascade,
      status text not null
        check (status in ('successful', 'failed', 'pending', 'invalid')),
      verified boolean not null default false,
      ledger bigint,
      memo text,
      error_message text,
      verified_at timestamptz not null default now(),
      created_at timestamptz not null default now()
    );
    alter table public.stellar_transaction_verifications enable row level security;
    grant all on public.rooms, public.room_members to service_role;
    grant all on public.stellar_transaction_verifications to service_role;
  `)
  await db.exec(migration)
}, 60_000)

afterAll(async () => {
  await db?.close()
})

async function authenticateServiceRole() {
  await db.exec("reset role")
  await db.query(
    "select set_config('request.jwt.claim.role', 'service_role', false)",
  )
  await db.exec("set role service_role")
}

async function recordResult(status: "pending" | "successful") {
  const verified = status === "successful"
  return db.query(
    `select public.record_stellar_transaction_verification(
      $1, $2, null, $3, 'metadata_hash', $4, 'testnet', $5, $6, 123,
      '2026-12-01T10:00:00Z', $6, 'm1_test', 'GTEST', 1,
      '{"actionMatched":true,"networkMatched":true}'::jsonb,
      null, false, '2026-12-01T10:00:00Z'
    )`,
    [
      VERIFICATION_KEY,
      TRANSACTION_HASH,
      "group-1",
      "c".repeat(64),
      status,
      verified,
    ],
  )
}

describe("026_stellar_transaction_audit_verification.sql", () => {
  it("upserts one snapshot and records only distinct outcomes across concurrent retries", async () => {
    await authenticateServiceRole()
    await recordResult("pending")
    await Promise.all([
      recordResult("successful"),
      recordResult("successful"),
    ])

    const snapshot = await db.query<{
      status: string
      verified: boolean
      attempt_count: number
      retryable: boolean
    }>(
      `select status, verified, attempt_count, retryable
       from public.stellar_transaction_verifications
       where verification_key = $1`,
      [VERIFICATION_KEY],
    )
    const history = await db.query<{ status: string }>(
      `select status from public.stellar_transaction_verification_events
       where verification_id = (
         select id from public.stellar_transaction_verifications
         where verification_key = $1
       )
       order by created_at`,
      [VERIFICATION_KEY],
    )

    expect(snapshot.rows).toEqual([{
      status: "successful",
      verified: true,
      attempt_count: 3,
      retryable: false,
    }])
    expect(history.rows.map((row) => row.status)).toEqual(["pending", "successful"])
  })

  it("prevents authenticated users from forging verification records", async () => {
    await db.exec("reset role")
    await db.query(
      "select set_config('request.jwt.claim.role', 'authenticated', false)",
    )
    await db.exec("set role authenticated")

    await expect(recordResult("successful")).rejects.toMatchObject({
      code: "42501",
    })
    await expect(
      db.query(
        `insert into public.stellar_transaction_verifications
          (transaction_hash, group_id, status, verified)
         values ($1, 'group-1', 'successful', true)`,
        [TRANSACTION_HASH],
      ),
    ).rejects.toThrow()
  })
})
