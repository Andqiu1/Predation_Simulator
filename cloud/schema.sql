-- Cloud saves for Predators and Prey. Paste into Supabase's SQL Editor and run.
-- Safe to run again.

create table if not exists public.worlds (
  owner uuid not null default auth.uid() references auth.users on delete cascade,
  id text not null check (id ~ '^[a-z0-9]{8,40}$'),
  name text not null check (char_length(name) between 1 and 60),
  card jsonb not null check (octet_length(card::text) < 200000),
  file text,                          -- current save in the "worlds" bucket
  rev integer not null default 0,     -- goes up by one with every save
  saved timestamptz not null default now(),
  primary key (owner, id)
);
create table if not exists public.shares (
  code text primary key check (code ~ '^[a-z0-9]{26}$'),
  owner uuid not null default auth.uid() references auth.users on delete cascade,
  world text not null check (char_length(world) <= 40),
  name text not null check (char_length(name) between 1 and 60),
  created timestamptz not null default now()
);
create index if not exists shares_owner on public.shares (owner);

-- Who may do what: each account sees and changes only its own rows.
alter table public.worlds enable row level security;
alter table public.shares enable row level security;
revoke all on public.worlds, public.shares from anon, authenticated;
grant select, insert, update, delete on public.worlds to authenticated;
grant select, insert, delete on public.shares to authenticated;

drop policy if exists "own worlds" on public.worlds;
create policy "own worlds" on public.worlds for all to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));
drop policy if exists "own shares" on public.shares;
create policy "own shares" on public.shares for all to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));

-- Limits per account, so nobody can fill the project. A row that already exists
-- is let through, so retrying a save never counts twice.
create or replace function public.limit_worlds() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('worlds' || new.owner::text));
  if exists (select 1 from public.worlds w where w.owner = new.owner and w.id = new.id) then return new; end if;
  if (select count(*) from public.worlds w where w.owner = new.owner) >= 25 then
    raise exception 'limit reached: 25 worlds';
  end if;
  return new;
end $$;
create or replace function public.limit_shares() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('shares' || new.owner::text));
  if (select count(*) from public.shares s where s.owner = new.owner) >= 25 then
    raise exception 'limit reached: 25 share links';
  end if;
  return new;
end $$;
revoke all on function public.limit_worlds(), public.limit_shares() from public, anon, authenticated;
drop trigger if exists limit_worlds on public.worlds;
create trigger limit_worlds before insert on public.worlds
  for each row execute function public.limit_worlds();
drop trigger if exists limit_shares on public.shares;
create trigger limit_shares before insert on public.shares
  for each row execute function public.limit_shares();

-- Files. "worlds" is private. "shared" can be read by anyone who has the exact
-- link, but nobody can list it. 20 MB per file.
insert into storage.buckets (id, name, public, file_size_limit)
values ('worlds', 'worlds', false, 20971520), ('shared', 'shared', true, 20971520)
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit;

-- A save goes at <account>/<world>/<name>, for a world that account has.
create or replace function public.may_save(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null
    and path ~ '^[0-9a-f-]{36}/[a-z0-9]{8,40}/[a-z0-9-]{1,40}$'
    and split_part(path, '/', 1) = auth.uid()::text
    and exists (select 1 from public.worlds w
                where w.owner = auth.uid() and w.id = split_part(path, '/', 2))
    and (select count(*) from storage.objects o
         where o.bucket_id = 'worlds' and o.name like auth.uid()::text || '/%') < 60
$$;
revoke all on function public.may_save(text) from public, anon;
grant execute on function public.may_save(text) to authenticated;

drop policy if exists "pnp save" on storage.objects;
create policy "pnp save" on storage.objects for insert to authenticated
  with check (bucket_id = 'worlds' and public.may_save(name));
drop policy if exists "pnp read own" on storage.objects;
create policy "pnp read own" on storage.objects for select to authenticated
  using (bucket_id = 'worlds' and split_part(name, '/', 1) = (select auth.uid())::text);
drop policy if exists "pnp delete own" on storage.objects;
create policy "pnp delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'worlds' and split_part(name, '/', 1) = (select auth.uid())::text);

-- Inside these subqueries "name" alone would mean shares.name, so the file's
-- name is always written in full.
drop policy if exists "pnp share" on storage.objects;
create policy "pnp share" on storage.objects for insert to authenticated
  with check (bucket_id = 'shared' and exists
    (select 1 from public.shares s where s.code = storage.objects.name and s.owner = (select auth.uid())));
drop policy if exists "pnp see own share" on storage.objects;
create policy "pnp see own share" on storage.objects for select to authenticated
  using (bucket_id = 'shared' and exists
    (select 1 from public.shares s where s.code = storage.objects.name and s.owner = (select auth.uid())));
drop policy if exists "pnp unshare" on storage.objects;
create policy "pnp unshare" on storage.objects for delete to authenticated
  using (bucket_id = 'shared' and exists
    (select 1 from public.shares s where s.code = storage.objects.name and s.owner = (select auth.uid())));
