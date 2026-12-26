# Chat history query benchmark

The history request is `GET /api/messages?room_id=<group>&limit=<page-size>`. The
route checks active room membership, then applies the messages table's existing
RLS policy and the existing ephemeral and retention-expiry filters.

The benchmark test `tests/chat-history-pagination.test.ts` builds the same
high-level page query in PGlite and prints PostgreSQL version, dataset counts,
`EXPLAIN (ANALYZE, BUFFERS)` plans, and the execution time from those plans.
Run it with:

```sh
pnpm exec vitest run tests/chat-history-pagination.test.ts --reporter=verbose --silent=false
```

The fixed dataset contains 120,000 messages across three groups (60,000 in the
high-volume group and 30,000 in each of two smaller groups), with 400-byte
content, and regularly expired ephemeral and retention rows. The comparison
uses the high-volume group, a page size of 50, and the same page boundary at
offset 20,000. The baseline uses the existing `(room_id, created_at DESC)`
index with offset pagination. The optimized query uses the composite keyset
boundary `(created_at, id) < (cursor_created_at, cursor_id)` and
`(room_id, created_at DESC, id DESC)`.

The test prints both plans and timings during execution so results can be
captured with the exact database version and environment running the benchmark.
It also verifies that both queries return the same page and that the optimized
plan uses `messages_room_created_at_id_history_idx`. No production database
connection or representative production snapshot is available in this
workspace; therefore these local synthetic results must not be presented as
production timings. Re-run the same comparison against a representative
staging/production snapshot before publishing production performance claims.

## Index tradeoff and rollback

Migration `scripts/026_message_history_cursor_index.sql` builds the composite
index concurrently and then drops the previous room/time index, rather than
keeping two overlapping indexes. This preserves one room-history index while
adding the UUID tie-breaker, so it avoids an additional permanent index's full
write and storage cost. The wider key requires somewhat more storage per index
entry and concurrent construction temporarily needs disk space for both
indexes. The migration contains the reverse SQL: concurrently recreate the old
index, then concurrently drop the new one. Do not execute this migration inside
a transaction.
