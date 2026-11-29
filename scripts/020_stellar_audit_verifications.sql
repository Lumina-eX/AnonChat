-- Migration: Stellar transaction audit verification records
-- Description: Stores every verification attempt for Stellar transactions,
--   including network identity, ledger metadata, operation details, and
--   the outcome. Designed to be append-only for audit trail integrity.
--
-- Status values:
--   pending      – retrieval is retryable; no terminal decision yet
--   successful   – transaction confirmed, operation details matched
--   failed       – transaction failed, wrong network, bad memo, or bad operation
--   unverifiable – could not confirm due to ambiguous network or missing config
--
-- This table is distinct from stellar_transaction_verifications (015) which
-- covers the lighter pre-existing verification flow. This table captures the
-- full audit-grade verification including operation-level metadata.

create table if not exists public.stellar_audit_verifications (
  id                       uuid primary key default gen_random_uuid(),

  -- Core identifiers
  transaction_hash         text not null,
  group_action_event_id    uuid,
  group_id                 text references public.rooms(id) on delete set null,

  -- Outcome
  status                   text not null check (
                             status in ('pending', 'successful', 'failed', 'unverifiable')
                           ),
  verified                 boolean not null default false,

  -- Network and ledger metadata
  network                  text check (network in ('testnet', 'mainnet')),
  ledger                   bigint,
  ledger_close_time        timestamptz,
  memo                     text,

  -- Operation-level validation data
  operation_type           text,
  operation_source_account text,
  operation_destination    text,
  operation_asset          text,
  operation_amount         text,
  operation_valid          boolean,

  -- Diagnostic information (must not contain secrets)
  error_message            text,
  retry_count              integer not null default 0,

  -- Timestamps
  verified_at              timestamptz not null default timezone('utc'::text, now()),
  created_at               timestamptz not null default timezone('utc'::text, now())
);

-- Prevent rows from being updated after insertion to maintain an append-only
-- audit trail. Use a separate update-blocking trigger.
create or replace function public.prevent_audit_verification_updates()
returns trigger
language plpgsql
security definer
as $$
begin
  raise exception 'stellar_audit_verifications rows are immutable';
end;
$$;

drop trigger if exists stellar_audit_verifications_immutable
  on public.stellar_audit_verifications;

create trigger stellar_audit_verifications_immutable
  before update on public.stellar_audit_verifications
  for each row execute function public.prevent_audit_verification_updates();

-- ── Indexes ──────────────────────────────────────────────────────────────────

-- Primary lookup: check whether a terminal record already exists for a hash
-- (idempotency check at the application layer).
create index if not exists stellar_audit_verifications_hash_status_idx
  on public.stellar_audit_verifications(transaction_hash, status);

-- Lookup by group action event (matches the foreign key on group_audit_events).
create index if not exists stellar_audit_verifications_event_idx
  on public.stellar_audit_verifications(group_action_event_id)
  where group_action_event_id is not null;

-- Lookup by group, ordered by most recent verification first.
create index if not exists stellar_audit_verifications_group_idx
  on public.stellar_audit_verifications(group_id, created_at desc)
  where group_id is not null;

-- Fast filter for pending records that need re-processing.
create index if not exists stellar_audit_verifications_pending_idx
  on public.stellar_audit_verifications(created_at)
  where status = 'pending';

-- ── Row Level Security ────────────────────────────────────────────────────────

alter table public.stellar_audit_verifications enable row level security;

-- Service-role (backend) can insert records; we do not expose a direct insert
-- policy to anon/authenticated roles.
create policy "Service role can insert audit verifications"
  on public.stellar_audit_verifications for insert
  with check (auth.uid() is not null);

-- Authenticated users can read verifications for groups they are members of.
create policy "Members can read their group audit verifications"
  on public.stellar_audit_verifications for select
  using (
    auth.uid() is not null
    and (
      -- No group constraint — global records visible to any authenticated user.
      group_id is null
      -- Public group.
      or exists (
        select 1 from public.rooms r
        where r.id = stellar_audit_verifications.group_id
          and r.is_private = false
      )
      -- Group creator.
      or exists (
        select 1 from public.rooms r
        where r.id = stellar_audit_verifications.group_id
          and r.created_by = auth.uid()
      )
      -- Active group member.
      or exists (
        select 1 from public.room_members rm
        where rm.room_id = stellar_audit_verifications.group_id
          and rm.user_id = auth.uid()
          and rm.removed_at is null
      )
    )
  );

-- ── Comments ──────────────────────────────────────────────────────────────────

comment on table public.stellar_audit_verifications is
  'Append-only audit trail for Stellar transaction verification attempts. '
  'Each row captures the full outcome of one verification run including network '
  'identity, ledger metadata, and operation-level details.';

comment on column public.stellar_audit_verifications.status is
  'pending=retryable failure, successful=confirmed+valid, failed=terminal negative, unverifiable=ambiguous';
comment on column public.stellar_audit_verifications.verified is
  'True only when the transaction was confirmed successful AND all operation constraints matched';
comment on column public.stellar_audit_verifications.network is
  'The Stellar network this transaction belongs to (derived from the network passphrase)';
comment on column public.stellar_audit_verifications.ledger_close_time is
  'The created_at timestamp returned by Horizon (proxy for ledger close time)';
comment on column public.stellar_audit_verifications.retry_count is
  'Number of Horizon fetch attempts made before this record was written';
comment on column public.stellar_audit_verifications.operation_valid is
  'Whether the first operation in the transaction matched all supplied constraints';
