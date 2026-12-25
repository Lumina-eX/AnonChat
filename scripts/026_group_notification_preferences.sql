-- Per-user notification mute preferences for individual groups.
create table if not exists public.group_notification_preferences (
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id text not null references public.rooms(id) on delete cascade,
  muted_until timestamptz,
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now()),
  primary key (user_id, group_id)
);

create index if not exists group_notification_preferences_group_idx
  on public.group_notification_preferences(group_id);

alter table public.group_notification_preferences enable row level security;

create policy "Users can view their own group notification preferences"
  on public.group_notification_preferences for select
  using (auth.uid() = user_id);

create policy "Users can create their own group notification preferences"
  on public.group_notification_preferences for insert
  with check (auth.uid() = user_id);

create policy "Users can update their own group notification preferences"
  on public.group_notification_preferences for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete their own group notification preferences"
  on public.group_notification_preferences for delete
  using (auth.uid() = user_id);

comment on table public.group_notification_preferences is
  'Per-user mute state for in-app notifications from individual groups; NULL muted_until means indefinite.';
