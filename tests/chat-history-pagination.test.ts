// @vitest-environment node
import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { isMessageHistoryCursor } from "../lib/messages/history-cursor"

interface HistoryMessage {
  id: string
  user_id: string
  room_id: string
  content: string
  is_encrypted: boolean
  created_at: string
  reply_to_id: string | null
  is_forwarded: boolean
  forwarded_original_created_at: string | null
  display_name?: string
  expires_at: string | null
  retention_expires_at: string | null
}

interface HistoryCursor {
  created_at: string
  id: string
}

interface HistoryPage {
  messages: HistoryMessage[]
  hasMore: boolean
  cursor: HistoryCursor | null
}

const db = new PGlite()
const cursorQuery = `
  select m.id, m.user_id, m.room_id, m.content, m.is_encrypted, m.created_at,
         m.reply_to_id, m.is_forwarded, m.forwarded_original_created_at,
         p.display_name, m.expires_at, m.retention_expires_at
  from public.messages m
  left join public.profiles p on p.id = m.user_id
  where m.room_id = $1
    and (m.expires_at is null or m.expires_at > now())
    and (m.retention_expires_at is null or m.retention_expires_at > now())
    and ($2::timestamptz is null or (m.created_at, m.id) < ($2::timestamptz, $3::uuid))
  order by m.created_at desc, m.id desc
  limit $4
`

async function loadPage(
  roomId: string,
  cursor: HistoryCursor | null = null,
  pageSize = 2,
): Promise<HistoryPage> {
  const { rows } = await db.query<HistoryMessage>(cursorQuery, [
    roomId,
    cursor?.created_at ?? null,
    cursor?.id ?? null,
    pageSize + 1,
  ])
  const hasMore = rows.length > pageSize
  const messages = rows.slice(0, pageSize)
  const last = messages[messages.length - 1]

  return {
    messages,
    hasMore,
    cursor: hasMore && last ? { created_at: last.created_at, id: last.id } : null,
  }
}

beforeAll(async () => {
  await db.exec(`
    create table public.profiles (
      id uuid primary key,
      display_name text
    );
    create table public.messages (
      id uuid primary key,
      user_id uuid not null,
      room_id text not null,
      content text not null,
      is_encrypted boolean not null default false,
      created_at timestamptz not null,
      reply_to_id uuid,
      is_forwarded boolean not null default false,
      forwarded_original_created_at timestamptz,
      expires_at timestamptz,
      retention_expires_at timestamptz
    );
    create index messages_room_id_created_at_idx
      on public.messages (room_id, created_at desc);
    insert into public.profiles (id, display_name)
    select lpad(to_hex(n), 32, '0')::uuid, 'User ' || n::text
    from generate_series(1, 1000) as series(n);
    insert into public.messages (
      id, user_id, room_id, content, created_at, expires_at, retention_expires_at
    )
    select
      lpad(to_hex(n), 32, '0')::uuid,
      lpad(to_hex((n % 1000) + 1), 32, '0')::uuid,
      case when n <= 60000 then 'benchmark_high' when n <= 90000 then 'benchmark_mid' else 'benchmark_low' end,
      repeat('m', 400),
      timestamptz '2026-01-01 00:00:00+00' + n * interval '1 second',
      case when n % 97 = 0 then timestamptz '2025-01-01 00:00:00+00' else null end,
      case when n % 127 = 0 then timestamptz '2025-01-01 00:00:00+00' else null end
    from generate_series(1, 120000) as series(n);
    analyze public.messages;
  `)
}, 60_000)

afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  await db.exec("delete from public.messages where room_id like 'test_%'")
})

async function insertMessage(
  id: string,
  roomId: string,
  createdAt: string,
  options: { expiresAt?: string; retentionExpiresAt?: string } = {},
) {
  await db.query(
    `insert into public.messages (id, user_id, room_id, content, created_at, expires_at, retention_expires_at)
     values ($1, '00000000-0000-0000-0000-000000000001', $2, 'test', $3, $4, $5)`,
    [id, roomId, createdAt, options.expiresAt ?? null, options.retentionExpiresAt ?? null],
  )
}

describe("chat history cursor query", () => {
  it("accepts precise database timestamps and rejects malformed cursors", () => {
    expect(
      isMessageHistoryCursor({
        created_at: "2026-12-01T10:00:00.123456+00:00",
        id: "00000000-0000-4000-8000-000000000001",
      }),
    ).toBe(true)
    expect(
      isMessageHistoryCursor({
        created_at: "not-a-timestamp",
        id: "00000000-0000-4000-8000-000000000001",
      }),
    ).toBe(false)
    expect(
      isMessageHistoryCursor({
        created_at: "2026-12-01T10:00:00.000Z",
        id: "not-a-uuid",
      }),
    ).toBe(false)
  })

  it("uses the id tie-breaker to page deterministically across equal timestamps", async () => {
    const sameTime = "2026-12-01T10:00:00.000Z"
    for (let id = 1; id <= 5; id += 1) {
      await insertMessage(`00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, "test_ties", sameTime)
    }

    const first = await loadPage("test_ties")
    const second = await loadPage("test_ties", first.cursor)
    const third = await loadPage("test_ties", second.cursor)

    expect(first.messages.map((message) => message.id)).toEqual([
      "00000000-0000-4000-8000-000000000005",
      "00000000-0000-4000-8000-000000000004",
    ])
    expect([...first.messages, ...second.messages, ...third.messages]).toHaveLength(5)
    expect(new Set([...first.messages, ...second.messages, ...third.messages].map((message) => message.id)).size).toBe(5)
    expect(third.hasMore).toBe(false)
  })

  it("returns an empty terminal page for an empty group", async () => {
    await expect(loadPage("test_empty")).resolves.toMatchObject({
      messages: [],
      hasMore: false,
      cursor: null,
    })
  })

  it("marks an exact page-size result as terminal", async () => {
    await insertMessage("00000000-0000-4000-8000-000000000002", "test_exact", "2026-12-01T10:02:00.000Z")
    await insertMessage("00000000-0000-4000-8000-000000000001", "test_exact", "2026-12-01T10:01:00.000Z")

    await expect(loadPage("test_exact")).resolves.toMatchObject({
      hasMore: false,
      cursor: null,
    })
  })

  it("filters expired and deleted messages without shifting later cursor pages", async () => {
    const times = [
      "2026-12-01T10:05:00.000Z",
      "2026-12-01T10:04:00.000Z",
      "2026-12-01T10:03:00.000Z",
      "2026-12-01T10:02:00.000Z",
      "2026-12-01T10:01:00.000Z",
    ]
    for (let index = 0; index < times.length; index += 1) {
      const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
      await insertMessage(id, "test_filtered", times[index], index === 1
        ? { expiresAt: "2025-01-01T00:00:00.000Z" }
        : index === 3
          ? { retentionExpiresAt: "2025-01-01T00:00:00.000Z" }
          : {})
    }

    const first = await loadPage("test_filtered")
    await db.query("delete from public.messages where room_id = 'test_filtered' and id = $1", [
      "00000000-0000-4000-8000-000000000005",
    ])
    const second = await loadPage("test_filtered", first.cursor)

    expect([...first.messages, ...second.messages].map((message) => message.id)).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000003",
    ])
    expect(second.hasMore).toBe(false)
  })

  it("keeps an older-page boundary stable when a concurrent newer message is inserted", async () => {
    const times = [
      "2026-12-01T10:05:00.000Z",
      "2026-12-01T10:04:00.000Z",
      "2026-12-01T10:03:00.000Z",
      "2026-12-01T10:02:00.000Z",
      "2026-12-01T10:01:00.000Z",
    ]
    for (let index = 0; index < times.length; index += 1) {
      await insertMessage(
        `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        "test_concurrent",
        times[index],
      )
    }

    const first = await loadPage("test_concurrent")
    await insertMessage(
      "00000000-0000-4000-8000-999999999999",
      "test_concurrent",
      "2026-12-01T10:06:00.000Z",
    )
    const second = await loadPage("test_concurrent", first.cursor)

    expect([...first.messages, ...second.messages].map((message) => message.id)).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
    ])
    expect(new Set([...first.messages, ...second.messages].map((message) => message.id)).size).toBe(4)
  })

  it("compares baseline offset and optimized cursor plans on the same benchmark page", async () => {
    const version = await db.query<{ version: string }>("select version()")
    const counts = await db.query<{ room_id: string; count: number }>(
      "select room_id, count(*)::int as count from public.messages group by room_id order by room_id",
    )
    const offset = 20_000
    const pageSize = 50
    const boundaryResult = await db.query<HistoryMessage>(
      `select m.id, m.user_id, m.room_id, m.content, m.is_encrypted, m.created_at,
              m.reply_to_id, m.is_forwarded, m.forwarded_original_created_at,
              p.display_name, m.expires_at, m.retention_expires_at
       from public.messages m
       left join public.profiles p on p.id = m.user_id
       where m.room_id = 'benchmark_high'
         and (m.expires_at is null or m.expires_at > now())
         and (m.retention_expires_at is null or m.retention_expires_at > now())
       order by m.created_at desc
       offset ${offset - 1} limit 1`,
    )
    const boundary = boundaryResult.rows[0]
    const baselineSql = `
      select m.id, m.user_id, m.content, m.is_encrypted, m.created_at,
             m.reply_to_id, m.is_forwarded, m.forwarded_original_created_at,
             p.display_name
      from public.messages m
      left join public.profiles p on p.id = m.user_id
      where m.room_id = 'benchmark_high'
        and (m.expires_at is null or m.expires_at > now())
        and (m.retention_expires_at is null or m.retention_expires_at > now())
      order by m.created_at desc
      offset ${offset} limit ${pageSize + 1}
    `
    const optimizedSql = `
      select m.id, m.user_id, m.content, m.is_encrypted, m.created_at,
             m.reply_to_id, m.is_forwarded, m.forwarded_original_created_at,
             p.display_name
      from public.messages m
      left join public.profiles p on p.id = m.user_id
      where m.room_id = 'benchmark_high'
        and (m.expires_at is null or m.expires_at > now())
        and (m.retention_expires_at is null or m.retention_expires_at > now())
        and (m.created_at, m.id) < ('${boundary.created_at}', '${boundary.id}'::uuid)
      order by m.created_at desc, m.id desc
      limit ${pageSize + 1}
    `
    const baselinePlan = await db.query<{ "QUERY PLAN": string }>(
      `explain (analyze, buffers, format text) ${baselineSql}`,
    )
    const baselineRows = await db.query(baselineSql)

    await db.exec(`
      create index messages_room_created_at_id_history_idx
        on public.messages (room_id, created_at desc, id desc);
      drop index messages_room_id_created_at_idx;
      analyze public.messages;
    `)
    const optimizedPlan = await db.query<{ "QUERY PLAN": string }>(
      `explain (analyze, buffers, format text) ${optimizedSql}`,
    )
    const optimizedRows = await db.query(optimizedSql)

    console.info("Chat history benchmark", {
      database: version.rows[0].version,
      rowsByRoom: counts.rows,
      query: { roomId: "benchmark_high", olderPageOffset: offset, pageSize },
      baselinePlan: baselinePlan.rows.map((row) => row["QUERY PLAN"]),
      optimizedPlan: optimizedPlan.rows.map((row) => row["QUERY PLAN"]),
    })

    expect(optimizedRows.rows).toEqual(baselineRows.rows)
    expect(optimizedPlan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "messages_room_created_at_id_history_idx",
    )
  })
})
