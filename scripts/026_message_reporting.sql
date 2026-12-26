-- Message reports retain references and reasons, but never copy message content.
begin;

create table if not exists public.message_reports (
  id uuid primary key default gen_random_uuid(),
  group_id text not null references public.rooms(id) on delete cascade,
  message_id uuid not null,
  reporter_user_id uuid references auth.users(id) on delete set null,
  reason text not null check (char_length(btrim(reason)) between 10 and 1000),
  status text not null default 'open'
    check (status in ('open', 'in_review', 'resolved', 'dismissed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz
);

create index if not exists message_reports_group_created_idx
  on public.message_reports (group_id, created_at desc, id desc);

create unique index if not exists message_reports_unique_active_reporter_message_idx
  on public.message_reports (group_id, message_id, reporter_user_id)
  where status in ('open', 'in_review') and reporter_user_id is not null;

create table if not exists public.message_report_events (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.message_reports(id) on delete cascade,
  group_id text not null references public.rooms(id) on delete cascade,
  actor_user_id uuid references auth.users(id) on delete set null,
  from_status text not null
    check (from_status in ('open', 'in_review', 'resolved', 'dismissed')),
  to_status text not null
    check (to_status in ('open', 'in_review', 'resolved', 'dismissed')),
  created_at timestamptz not null default now()
);

create index if not exists message_report_events_group_report_created_idx
  on public.message_report_events (group_id, report_id, created_at);

create or replace function public.can_review_message_reports(p_group_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null
    and (
      exists (
        select 1
        from public.rooms r
        where r.id = p_group_id
          and r.created_by = auth.uid()
      )
      or exists (
        select 1
        from public.group_multisig_owners gmo
        where gmo.group_id = p_group_id
          and gmo.user_id = auth.uid()
          and gmo.removed_at is null
      )
      or exists (
        select 1
        from public.group_membership gm
        join public.profiles p on p.wallet_address = gm.wallet_address
        where gm.group_id = p_group_id
          and p.id = auth.uid()
          and gm.role in ('owner', 'moderator')
      )
    );
$$;

revoke all on function public.can_review_message_reports(text) from public, anon;
grant execute on function public.can_review_message_reports(text) to authenticated;

alter table public.message_reports enable row level security;
alter table public.message_report_events enable row level security;

drop policy if exists "Message report reviewers can read reports"
  on public.message_reports;
create policy "Message report reviewers can read reports"
  on public.message_reports for select
  using (public.can_review_message_reports(group_id));

drop policy if exists "Message report reviewers can read report events"
  on public.message_report_events;
create policy "Message report reviewers can read report events"
  on public.message_report_events for select
  using (public.can_review_message_reports(group_id));

revoke all on public.message_reports, public.message_report_events from public, anon, authenticated;
grant select on public.message_reports, public.message_report_events to authenticated;

create or replace function public.submit_message_report(
  p_group_id text,
  p_message_id uuid,
  p_reason text
)
returns table (
  id uuid,
  group_id text,
  message_id uuid,
  reason text,
  status text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_report public.message_reports%rowtype;
  v_reason text;
begin
  if auth.uid() is null then
    raise exception 'Authentication is required' using errcode = '42501';
  end if;

  v_reason := regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  if v_reason is null or char_length(v_reason) < 10 or char_length(v_reason) > 1000 then
    raise exception 'Report reason must be between 10 and 1000 characters' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.room_members rm
    where rm.room_id = p_group_id
      and rm.user_id = auth.uid()
      and rm.removed_at is null
  ) then
    raise exception 'Message not found' using errcode = 'P0002';
  end if;

  if not exists (
    select 1
    from public.messages m
    where m.id = p_message_id
      and m.room_id = p_group_id
      and (m.expires_at is null or m.expires_at > now())
      and (m.retention_expires_at is null or m.retention_expires_at > now())
  ) then
    raise exception 'Message not found' using errcode = 'P0002';
  end if;

  insert into public.message_reports (group_id, message_id, reporter_user_id, reason)
  values (p_group_id, p_message_id, auth.uid(), v_reason)
  returning * into v_report;

  return query
  select v_report.id, v_report.group_id, v_report.message_id,
         v_report.reason, v_report.status, v_report.created_at;
end;
$$;

revoke all on function public.submit_message_report(text, uuid, text) from public, anon;
grant execute on function public.submit_message_report(text, uuid, text) to authenticated;

create or replace function public.transition_message_report_status(
  p_group_id text,
  p_report_id uuid,
  p_status text
)
returns table (
  id uuid,
  group_id text,
  message_id uuid,
  status text,
  updated_at timestamptz,
  reviewed_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_report public.message_reports%rowtype;
  v_previous_status text;
  v_now timestamptz := now();
begin
  if auth.uid() is null then
    raise exception 'Authentication is required' using errcode = '42501';
  end if;

  if not public.can_review_message_reports(p_group_id) then
    raise exception 'Only group moderators and owners can review reports' using errcode = '42501';
  end if;

  if p_status is null or p_status not in ('open', 'in_review', 'resolved', 'dismissed') then
    raise exception 'Unsupported report status' using errcode = '22023';
  end if;

  select * into v_report
  from public.message_reports
  where message_reports.id = p_report_id
    and message_reports.group_id = p_group_id
  for update;

  if not found then
    raise exception 'Message report not found' using errcode = 'P0002';
  end if;

  v_previous_status := v_report.status;
  if not coalesce((
    (v_previous_status = 'open' and p_status in ('in_review', 'dismissed'))
    or (v_previous_status = 'in_review' and p_status in ('resolved', 'dismissed'))
  ), false) then
    raise exception 'Invalid message report status transition' using errcode = '22023';
  end if;

  update public.message_reports
  set status = p_status,
      updated_at = v_now,
      reviewed_by = auth.uid(),
      reviewed_at = v_now
  where message_reports.id = p_report_id
    and message_reports.group_id = p_group_id
  returning * into v_report;

  insert into public.message_report_events (
    report_id, group_id, actor_user_id, from_status, to_status, created_at
  ) values (
    v_report.id, v_report.group_id, auth.uid(), v_previous_status, p_status, v_now
  );

  return query
  select v_report.id, v_report.group_id, v_report.message_id,
         v_report.status, v_report.updated_at, v_report.reviewed_at;
end;
$$;

revoke all on function public.transition_message_report_status(text, uuid, text)
  from public, anon;
grant execute on function public.transition_message_report_status(text, uuid, text)
  to authenticated;

comment on table public.message_reports is
  'Private group moderation reports. Message content is not copied; message_id is retained if the message is deleted.';
comment on column public.message_reports.message_id is
  'Unconstrained UUID reference so reports survive message deletion without retaining message content.';
comment on table public.message_report_events is
  'Append-only audit history of report status changes, including the authenticated reviewer and change time.';

commit;
