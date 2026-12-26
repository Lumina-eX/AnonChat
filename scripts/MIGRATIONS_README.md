# Migration files and instructions

This repo includes SQL migration scripts in the `scripts/` folder. If you open a PR that adds or modifies these SQL files, please ask the repository maintainers (or CI) to apply them to the database in order.

Included migrations (apply in numeric order):

- `001_create_profiles.sql`
- `002_create_profile_trigger.sql`
- `003_create_invites.sql` (new)
- `004_create_room_members.sql` (new)
- `005_add_last_read_to_room_members.sql` (new)
- `006_unread_view.sql`          (new)
- `007_create_group_membership.sql`  (new)
- `011_enhance_invites_for_group_join.sql` (new)
- `012_group_audit_events.sql` (new)
- `015_stellar_transaction_verifications.sql` (new)
- `022_transaction_receipts.sql` (new)
- `024_message_forwarding.sql` (new — adds `is_forwarded`, `forwarded_from_message_id`, `forwarded_original_created_at` to `messages`)
- `025_invitation_analytics.sql` (new)
- `026_message_history_cursor_index.sql` (new)

## How to apply (psql)

If you have direct DB access (preferred), run:

```bash
# Example using a DATABASE_URL or connection string
export DATABASE_URL="postgresql://<user>:<password>@<host>:5432/<database>"

# Apply each file in order
psql "$DATABASE_URL" -f scripts/001_create_profiles.sql
psql "$DATABASE_URL" -f scripts/002_create_profile_trigger.sql
psql "$DATABASE_URL" -f scripts/003_create_invites.sql
psql "$DATABASE_URL" -f scripts/004_create_room_members.sql
psql "$DATABASE_URL" -f scripts/005_add_last_read_to_room_members.sql
psql "$DATABASE_URL" -f scripts/006_unread_view.sql
psql "$DATABASE_URL" -f scripts/007_create_group_membership.sql
psql "$DATABASE_URL" -f scripts/011_enhance_invites_for_group_join.sql
psql "$DATABASE_URL" -f scripts/012_group_audit_events.sql
psql "$DATABASE_URL" -f scripts/015_stellar_transaction_verifications.sql
psql "$DATABASE_URL" -f scripts/024_message_forwarding.sql
psql "$DATABASE_URL" -f scripts/025_invitation_analytics.sql
psql "$DATABASE_URL" -f scripts/026_message_history_cursor_index.sql
```

## How to apply (Supabase)

If the project uses Supabase, maintainers can run the same `psql` commands against the Supabase database connection string (available from the Supabase project settings), or use the Supabase dashboard SQL editor to run each migration in order.

## Notes for maintainers

- These migrations introduce new tables, columns, and a view. Review the RLS policies in each script before applying in production.
- `scripts/005_add_last_read_to_room_members.sql` adds `last_read_at` used by the unread-count view.
- `scripts/006_unread_view.sql` creates `public.user_room_unreads` view and grants `SELECT` to `public` for convenience; adjust privileges as needed.
- `scripts/007_create_group_membership.sql` creates `public.group_membership` table for wallet-based group membership tracking.
- `scripts/011_enhance_invites_for_group_join.sql` adds `max_uses` and `use_count` columns to `public.invites`, adds RLS policies for authenticated read/update, and creates the `increment_invite_use_count` SQL function for atomic usage tracking.
- `scripts/012_group_audit_events.sql` creates `public.group_audit_events`, which maps group audit events to Stellar transaction hashes and exposes the audit trail to authenticated users who can access the group.
- `scripts/015_stellar_transaction_verifications.sql` creates `public.stellar_transaction_verifications`, which stores successful, failed, pending, and invalid Stellar transaction checks before associated group actions are persisted.
- `scripts/022_transaction_receipts.sql` creates canonical, hash-unique transaction receipts and append-only lifecycle events for operation-level lookup and auditability.
- `scripts/024_message_retention.sql` adds group retention policy settings and history, creation-time message expiry, retry tracking, and atomic cleanup functions. It requires the Supabase `service_role` for scheduled cleanup operations.
- `scripts/025_invitation_analytics.sql` creates `public.invitation_analytics_events` and its recording and aggregation functions. All are restricted to the Supabase `service_role`. See `docs/INVITATION_ANALYTICS_API.md`.
- `scripts/026_message_history_cursor_index.sql` replaces the room/time message index with a cursor-compatible `(room_id, created_at DESC, id DESC)` index. Apply it outside a transaction because it uses `CREATE INDEX CONCURRENTLY`. The rollback SQL is included in the migration comments. The replacement avoids retaining two near-duplicate indexes, limiting write and storage overhead.
- A development-only endpoint (`/api/rooms/seed-test`) was added that seeds a room for an authenticated user. It requires a valid Supabase session; do not enable any service-role or unauthenticated behavior in production without review.

## Including migrations in PRs

When creating your PR:

- Keep SQL files in `scripts/` and name them with a numeric prefix as above.
- Add a short description in the PR body listing the migrations and any manual steps required (e.g., reindexing, backfills).
- If you expect maintainers to run migrations, include the `psql` commands or reference this file so they can apply them during merging or in CI.

If you'd like, I can also:

- Add a simple Node script that runs the migrations using an env var `DATABASE_URL`.
- Add a GitHub Actions workflow that will apply migrations to a staging database (if secrets are available).
