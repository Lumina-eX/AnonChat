-- Group invitation analytics (issue #329)
--
-- Privacy: an event holds only what the statistics need. There is no user id,
-- wallet, IP address, user agent or raw invite code.
--   event_key   SHA-256 digest used only to de-duplicate retries
--   invite_ref  one-way reference to the invite code (codes grant group access)
-- Raw events are deleted after 90 days by /api/ephemeral/cron.

create table if not exists public.invitation_analytics_events (
  event_key text primary key,
  room_id text not null references public.rooms(id) on delete cascade,
  invite_ref text not null,
  outcome text not null check (outcome in ('joined', 'rejected', 'failed')),
  occurred_at timestamptz not null default now()
);

-- Covers the statistics query, so it reads one group's time range from the index.
create index if not exists invitation_analytics_events_room_time_idx
  on public.invitation_analytics_events (room_id, occurred_at)
  include (invite_ref, outcome);

-- Supports the retention purge.
create index if not exists invitation_analytics_events_occurred_at_idx
  on public.invitation_analytics_events (occurred_at);

-- Server-only: no policies, so clients can neither read nor forge events.
alter table public.invitation_analytics_events enable row level security;
revoke all on public.invitation_analytics_events from anon, authenticated;
grant all on public.invitation_analytics_events to service_role;

create or replace function public.invitation_code_ref(p_code text)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select left(encode(sha256(convert_to(p_code, 'UTF8')), 'hex'), 16);
$$;

-- Records one attempt. Returns true when a count changed, and false for a
-- duplicate or for a code that no longer exists (it has no group to count for).
create or replace function public.record_invitation_event(
  p_event_key text,
  p_code text,
  p_outcome text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.invitation_analytics_events as e (
    event_key, room_id, invite_ref, outcome
  )
  select p_event_key, i.room_id, public.invitation_code_ref(i.code), p_outcome
  from public.invites i
  where i.code = p_code
  -- A retry never adds an event. It may only turn a failure into a join.
  on conflict (event_key) do update
    set outcome = 'joined'
    where e.outcome <> 'joined' and excluded.outcome = 'joined';

  return found;
end;
$$;

-- Aggregates one group's events. Totals cover every code; only the per-code
-- list is paginated. Authorization is enforced by the API route.
create or replace function public.get_invitation_analytics(
  p_room_id text,
  p_from timestamptz,
  p_to timestamptz,
  p_limit integer,
  p_offset integer
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with per_code as materialized (
    select
      invite_ref,
      count(*) as total,
      count(*) filter (where outcome = 'joined') as joined,
      count(*) filter (where outcome = 'rejected') as rejected,
      count(*) filter (where outcome = 'failed') as failed
    from public.invitation_analytics_events
    where room_id = p_room_id
      and occurred_at >= p_from
      and occurred_at < p_to
    group by invite_ref
  ),
  page as (
    select
      c.*,
      i.created_at,
      case
        when i.code is null then 'deleted'
        when i.deactivation_reason = 'expired' or i.expires_at <= now() then 'expired'
        when i.deactivation_reason = 'usage limit reached'
          or i.use_count >= i.max_uses then 'exhausted'
        when not i.is_active then 'inactive'
        else 'active'
      end as status
    from per_code c
    left join public.invites i
      on i.room_id = p_room_id
      and public.invitation_code_ref(i.code) = c.invite_ref
    order by c.total desc, c.invite_ref
    limit p_limit offset p_offset
  )
  select jsonb_build_object(
    'totals', (
      select jsonb_build_object(
        'total', coalesce(sum(total), 0),
        'joined', coalesce(sum(joined), 0),
        'rejected', coalesce(sum(rejected), 0),
        'failed', coalesce(sum(failed), 0)
      ) from per_code
    ),
    'code_count', (select count(*) from per_code),
    'codes', coalesce((
      select jsonb_agg(to_jsonb(page) order by page.total desc, page.invite_ref)
      from page
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.record_invitation_event(text, text, text)
  from public, anon, authenticated;
revoke all on function public.get_invitation_analytics(text, timestamptz, timestamptz, integer, integer)
  from public, anon, authenticated;
grant execute on function public.record_invitation_event(text, text, text)
  to service_role;
grant execute on function public.get_invitation_analytics(text, timestamptz, timestamptz, integer, integer)
  to service_role;

comment on table public.invitation_analytics_events is
  'De-duplicated invitation attempts without user identifiers. Purged after 90 days.';
