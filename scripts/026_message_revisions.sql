-- Message version history (#322)
--
-- Keeps every previous text of an edited message. A BEFORE UPDATE trigger on
-- public.messages stores the old content in public.message_revisions in the
-- same transaction as the edit, so every edit path (PUT /api/messages or any
-- other update) is covered without changing the API. A BEFORE INSERT trigger
-- starts every new message at revision_count = 0.
--
-- Only the author of a message can read its revisions. Nobody can write them
-- directly: the trigger is the only writer. Revisions are deleted with their
-- message. Safe to run more than once.

create table if not exists public.message_revisions (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.messages(id) on delete cascade,
  version integer not null,
  content text not null,
  -- When this text started to be the message's content.
  version_created_at timestamptz not null,
  -- When this text was replaced by a newer one.
  replaced_at timestamptz not null default now(),
  constraint message_revisions_message_version_key unique (message_id, version)
);

create index if not exists idx_message_revisions_message_id
  on public.message_revisions (message_id);

-- Number of stored revisions, so the chat list knows whether a message has a
-- history without another query. Maintained only by the trigger below.
alter table public.messages
  add column if not exists revision_count integer not null default 0;

create or replace function public.capture_message_revision()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- A new message has no stored versions, whatever the client sends.
  if tg_op = 'INSERT' then
    new.revision_count := 0;
    return new;
  end if;

  if old.content is distinct from new.content then
    insert into public.message_revisions (message_id, version, content, version_created_at)
    values (old.id, old.revision_count + 1, old.content, coalesce(old.edited_at, old.created_at));

    new.revision_count := old.revision_count + 1;
  else
    -- The update policy lets authors change any column: never trust the
    -- client's value for the counter.
    new.revision_count := old.revision_count;
  end if;

  return new;
end;
$$;

revoke all on function public.capture_message_revision() from public;

drop trigger if exists capture_message_revision on public.messages;
create trigger capture_message_revision
  before update on public.messages
  for each row
  execute function public.capture_message_revision();

drop trigger if exists reset_message_revision_count on public.messages;
create trigger reset_message_revision_count
  before insert on public.messages
  for each row
  execute function public.capture_message_revision();

alter table public.message_revisions enable row level security;

drop policy if exists "Authors can view their message revisions" on public.message_revisions;
create policy "Authors can view their message revisions"
  on public.message_revisions for select
  using (
    exists (
      select 1
      from public.messages m
      where m.id = message_revisions.message_id
        and m.user_id = auth.uid()
    )
  );

-- Read-only for clients: no insert, update or delete policies. Supabase grants
-- every privilege on new tables to the API roles (including TRUNCATE, which
-- RLS does not cover), so take them all away and give back only SELECT.
revoke all on public.message_revisions from anon, authenticated;
revoke insert, update, delete on public.message_revisions from anon, authenticated;
grant select on public.message_revisions to authenticated;

comment on table public.message_revisions is
  'Previous versions of edited messages. Written only by the capture_message_revision trigger; readable by the message author.';
comment on column public.messages.revision_count is
  'Number of rows in message_revisions for this message. Maintained by the capture_message_revision trigger.';
