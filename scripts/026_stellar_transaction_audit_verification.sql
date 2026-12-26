-- Persist network-bound transaction verification snapshots and distinct outcomes.
begin;

alter table public.stellar_transaction_verifications
  drop constraint if exists stellar_transaction_verifications_status_check;

alter table public.stellar_transaction_verifications
  add constraint stellar_transaction_verifications_status_check
  check (status in ('successful', 'failed', 'pending', 'unverifiable', 'invalid'));

alter table public.stellar_transaction_verifications
  add column if not exists verification_key text,
  add column if not exists action_type text not null default 'unknown',
  add column if not exists action_reference text,
  add column if not exists network text,
  add column if not exists ledger_close_time timestamptz,
  add column if not exists transaction_successful boolean,
  add column if not exists source_account text,
  add column if not exists operation_count integer,
  add column if not exists validation_details jsonb not null default '{}'::jsonb,
  add column if not exists attempt_count integer not null default 0,
  add column if not exists last_attempted_at timestamptz,
  add column if not exists retryable boolean not null default false;

alter table public.stellar_transaction_verifications
  add constraint stellar_transaction_verifications_action_type_check
    check (action_type in ('metadata_hash', 'audit_event', 'unknown')),
  add constraint stellar_transaction_verifications_network_check
    check (network is null or network in ('local', 'testnet', 'mainnet')),
  add constraint stellar_transaction_verifications_attempt_count_check
    check (attempt_count >= 0),
  add constraint stellar_transaction_verifications_verified_status_check
    check (not verified or status = 'successful');

update public.stellar_transaction_verifications
set verification_key = md5(concat_ws(
  '|',
  coalesce(network, 'legacy'),
  coalesce(transaction_hash, id::text),
  id::text
))
where verification_key is null;

update public.stellar_transaction_verifications
set attempt_count = 1,
    last_attempted_at = coalesce(last_attempted_at, verified_at)
where attempt_count = 0;

alter table public.stellar_transaction_verifications
  alter column verification_key set not null;

create unique index if not exists stellar_transaction_verifications_key_uidx
  on public.stellar_transaction_verifications (verification_key);

create table if not exists public.stellar_transaction_verification_events (
  id uuid primary key default gen_random_uuid(),
  verification_id uuid not null
    references public.stellar_transaction_verifications(id) on delete cascade,
  status text not null
    check (status in ('successful', 'failed', 'pending', 'unverifiable', 'invalid')),
  result_fingerprint text not null,
  network text check (network is null or network in ('local', 'testnet', 'mainnet')),
  ledger bigint,
  ledger_close_time timestamptz,
  transaction_successful boolean,
  memo text,
  source_account text,
  operation_count integer,
  validation_details jsonb not null default '{}'::jsonb,
  error_message text,
  created_at timestamptz not null default timezone('utc'::text, now()),
  constraint stellar_transaction_verification_events_result_uidx
    unique (verification_id, result_fingerprint)
);

create index if not exists stellar_transaction_verification_events_history_idx
  on public.stellar_transaction_verification_events (verification_id, created_at desc);

insert into public.stellar_transaction_verification_events (
  verification_id,
  status,
  result_fingerprint,
  network,
  ledger,
  ledger_close_time,
  transaction_successful,
  memo,
  source_account,
  operation_count,
  validation_details,
  error_message,
  created_at
)
select
  v.id,
  v.status,
  md5(jsonb_build_object(
    'status', v.status,
    'network', v.network,
    'ledger', v.ledger,
    'validation_details', v.validation_details,
    'error_message', v.error_message
  )::text),
  v.network,
  v.ledger,
  v.ledger_close_time,
  v.transaction_successful,
  v.memo,
  v.source_account,
  v.operation_count,
  v.validation_details,
  v.error_message,
  v.verified_at
from public.stellar_transaction_verifications v
on conflict (verification_id, result_fingerprint) do nothing;

alter table public.stellar_transaction_verification_events enable row level security;

drop policy if exists "Authenticated users can view Stellar transaction verifications"
  on public.stellar_transaction_verifications;
create policy "Authenticated users can view Stellar transaction verifications"
  on public.stellar_transaction_verifications for select
  using (
    auth.uid() is not null
    and group_id is not null
    and (
      exists (
        select 1 from public.rooms r
        where r.id = stellar_transaction_verifications.group_id
          and (r.is_private = false or r.created_by = auth.uid())
      )
      or exists (
        select 1 from public.room_members rm
        where rm.room_id = stellar_transaction_verifications.group_id
          and rm.user_id = auth.uid()
          and rm.removed_at is null
      )
    )
  );

drop policy if exists "Authenticated users can create Stellar transaction verifications"
  on public.stellar_transaction_verifications;
create policy "Authenticated users can view Stellar transaction verification events"
  on public.stellar_transaction_verification_events for select
  using (
    auth.uid() is not null
    and exists (
      select 1
      from public.stellar_transaction_verifications v
      where v.id = stellar_transaction_verification_events.verification_id
        and (
          v.group_id is not null
          and (
            exists (
              select 1 from public.rooms r
              where r.id = v.group_id
                and (r.is_private = false or r.created_by = auth.uid())
            )
            or exists (
              select 1 from public.room_members rm
              where rm.room_id = v.group_id
                and rm.user_id = auth.uid()
                and rm.removed_at is null
            )
          )
        )
    )
  );

revoke all on public.stellar_transaction_verifications,
  public.stellar_transaction_verification_events
  from public, anon, authenticated;
grant select on public.stellar_transaction_verifications,
  public.stellar_transaction_verification_events
  to authenticated;
grant all on public.stellar_transaction_verifications,
  public.stellar_transaction_verification_events
  to service_role;

create or replace function public.record_stellar_transaction_verification(
  p_verification_key text,
  p_transaction_hash text,
  p_group_action_event_id uuid,
  p_group_id text,
  p_action_type text,
  p_action_reference text,
  p_network text,
  p_status text,
  p_verified boolean,
  p_ledger bigint,
  p_ledger_close_time timestamptz,
  p_transaction_successful boolean,
  p_memo text,
  p_source_account text,
  p_operation_count integer,
  p_validation_details jsonb,
  p_error_message text,
  p_retryable boolean,
  p_verified_at timestamptz
)
returns public.stellar_transaction_verifications
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_verification public.stellar_transaction_verifications%rowtype;
  v_status text := p_status;
  v_action_type text := coalesce(p_action_type, 'unknown');
  v_validation_details jsonb := coalesce(p_validation_details, '{}'::jsonb);
  v_fingerprint text;
  v_attempted_at timestamptz := coalesce(p_verified_at, now());
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  if p_verification_key is null
     or p_verification_key !~ '^[0-9a-f]{64}$'
     or v_status is null
     or v_status not in ('successful', 'failed', 'pending', 'unverifiable', 'invalid')
     or v_action_type not in ('metadata_hash', 'audit_event', 'unknown')
     or (p_network is not null and p_network not in ('local', 'testnet', 'mainnet'))
     or p_verified is distinct from (v_status = 'successful') then
    raise exception 'Invalid transaction verification result' using errcode = '22023';
  end if;

  insert into public.stellar_transaction_verifications (
    verification_key,
    transaction_hash,
    group_action_event_id,
    group_id,
    action_type,
    action_reference,
    network,
    status,
    verified,
    ledger,
    ledger_close_time,
    transaction_successful,
    memo,
    source_account,
    operation_count,
    validation_details,
    error_message,
    retryable,
    attempt_count,
    last_attempted_at,
    verified_at
  )
  values (
    p_verification_key,
    p_transaction_hash,
    p_group_action_event_id,
    p_group_id,
    v_action_type,
    p_action_reference,
    p_network,
    v_status,
    p_verified,
    p_ledger,
    p_ledger_close_time,
    p_transaction_successful,
    p_memo,
    p_source_account,
    p_operation_count,
    v_validation_details,
    p_error_message,
    coalesce(p_retryable, false),
    1,
    v_attempted_at,
    v_attempted_at
  )
  on conflict (verification_key) do update set
    transaction_hash = excluded.transaction_hash,
    group_action_event_id = excluded.group_action_event_id,
    group_id = excluded.group_id,
    action_type = excluded.action_type,
    action_reference = excluded.action_reference,
    network = excluded.network,
    status = excluded.status,
    verified = excluded.verified,
    ledger = excluded.ledger,
    ledger_close_time = excluded.ledger_close_time,
    transaction_successful = excluded.transaction_successful,
    memo = excluded.memo,
    source_account = excluded.source_account,
    operation_count = excluded.operation_count,
    validation_details = excluded.validation_details,
    error_message = excluded.error_message,
    retryable = excluded.retryable,
    attempt_count = public.stellar_transaction_verifications.attempt_count + 1,
    last_attempted_at = excluded.last_attempted_at,
    verified_at = excluded.verified_at
  returning * into v_verification;

  v_fingerprint := md5(jsonb_build_object(
    'status', v_status,
    'network', p_network,
    'ledger', p_ledger,
    'ledger_close_time', p_ledger_close_time,
    'transaction_successful', p_transaction_successful,
    'memo', p_memo,
    'source_account', p_source_account,
    'operation_count', p_operation_count,
    'validation_details', v_validation_details,
    'error_message', p_error_message
  )::text);

  insert into public.stellar_transaction_verification_events (
    verification_id,
    status,
    result_fingerprint,
    network,
    ledger,
    ledger_close_time,
    transaction_successful,
    memo,
    source_account,
    operation_count,
    validation_details,
    error_message,
    created_at
  )
  values (
    v_verification.id,
    v_status,
    v_fingerprint,
    p_network,
    p_ledger,
    p_ledger_close_time,
    p_transaction_successful,
    p_memo,
    p_source_account,
    p_operation_count,
    v_validation_details,
    p_error_message,
    v_attempted_at
  )
  on conflict (verification_id, result_fingerprint) do nothing;

  return v_verification;
end;
$$;

revoke all on function public.record_stellar_transaction_verification(
  text, text, uuid, text, text, text, text, text, boolean, bigint, timestamptz,
  boolean, text, text, integer, jsonb, text, boolean, timestamptz
) from public, anon, authenticated;
grant execute on function public.record_stellar_transaction_verification(
  text, text, uuid, text, text, text, text, text, boolean, bigint, timestamptz,
  boolean, text, text, integer, jsonb, text, boolean, timestamptz
) to service_role;

comment on table public.stellar_transaction_verifications is
  'Idempotent latest Stellar verification snapshot for a network and AnonChat action.';
comment on table public.stellar_transaction_verification_events is
  'Append-only distinct verification outcomes; identical retries increment the snapshot attempt count without duplicating audit rows.';
comment on column public.stellar_transaction_verifications.verification_key is
  'SHA-256 identity over configured network, transaction hash, action type, group, and action reference.';
comment on column public.stellar_transaction_verifications.validation_details is
  'Boolean checks for network, hash, transaction result, ledger, action memo, and expected operation validation.';

commit;
