-- Run once in the Supabase SQL editor.
create table if not exists public.snapshots (
  id          text primary key,
  url         text not null,
  domain      text not null,
  text        text not null,
  preview     text not null default '',
  "timestamp" bigint not null,
  cleaned     text
);
create index if not exists snapshots_timestamp_idx on public.snapshots ("timestamp" desc);
create index if not exists snapshots_domain_idx on public.snapshots (domain);

-- TextCast's own Firestore activity, per Pacific-time day
create table if not exists public.textcast_usage (
  day     text primary key,
  reads   bigint not null default 0,
  writes  bigint not null default 0,
  deletes bigint not null default 0
);

create or replace function public.textcast_bump_usage(p_day text, p_reads bigint, p_writes bigint, p_deletes bigint)
returns void language sql as $$
  insert into public.textcast_usage as u (day, reads, writes, deletes)
  values (p_day, p_reads, p_writes, p_deletes)
  on conflict (day) do update
    set reads = u.reads + excluded.reads,
        writes = u.writes + excluded.writes,
        deletes = u.deletes + excluded.deletes;
$$;

create or replace function public.textcast_db_size()
returns bigint language sql as $$ select pg_database_size(current_database()); $$;

-- Only the server (secret key) may touch any of this
alter table public.snapshots enable row level security;
alter table public.textcast_usage enable row level security;
revoke all on public.snapshots, public.textcast_usage from anon, authenticated;
grant select, insert, update, delete on public.snapshots, public.textcast_usage to service_role;
revoke execute on function public.textcast_bump_usage(text, bigint, bigint, bigint), public.textcast_db_size() from public, anon, authenticated;
grant execute on function public.textcast_bump_usage(text, bigint, bigint, bigint), public.textcast_db_size() to service_role;
