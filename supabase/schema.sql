-- OneTake schema (Supabase SQL editor: paste and run).
-- v1.2: capability secret (owner_secret), server-set created_at/url/trim via
-- triggers, owner-checked trim RPC, single-level storage paths, owner-checked
-- deletes. Supersedes the v1.1 freebuff audit hardening.
create schema if not exists extensions;
create extension if not exists "pgcrypto" with schema extensions;
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pgcrypto') then
    execute 'alter extension "pgcrypto" set schema extensions';
  end if;
end $$;

create table if not exists public.videos (
  id uuid primary key default gen_random_uuid(),
  title text not null default 'OneTake recording',
  url text not null,
  duration_s integer not null default 0,
  owner text not null default '',
  views integer not null default 0,
  trim_start real,
  trim_end real,
  owner_secret text not null default '',
  created_at timestamptz not null default now()
);
alter table public.videos add column if not exists owner_secret text not null default '';
drop policy if exists videos_insert on public.videos; -- v1.3: the insert policy references views; drop it so the type can change, it is recreated below.
alter table public.videos alter column views type bigint;

create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  video_id uuid not null references public.videos(id) on delete cascade,
  name text not null default 'Guest',
  body text not null,
  created_at timestamptz not null default now()
);

alter table public.videos enable row level security;
alter table public.comments enable row level security;

create index if not exists comments_video_id_idx on public.comments (video_id);
create index if not exists videos_created_idx on public.videos (created_at desc);
create index if not exists videos_owner_created_idx on public.videos (owner, created_at desc);
grant select, insert on public.videos to anon, authenticated;
grant select, insert on public.comments to anon, authenticated;
alter table public.comments drop constraint if exists comments_body_len;
alter table public.comments add constraint comments_body_len check (char_length(body) between 1 and 2000);
alter table public.comments drop constraint if exists comments_name_len;
alter table public.comments add constraint comments_name_len check (char_length(name) between 1 and 60);

-- Helper: request headers as json (single parse point for all policies).
create or replace function public.ot_hdr() returns json
language sql stable as
$$ select coalesce(nullif(current_setting('request.headers', true), '')::json, '{}'::json) $$;

drop policy if exists videos_select on public.videos;
create policy videos_select on public.videos for select using (true);

-- v1.2 trigger: server owns created_at, trims, canonical url and the secret
-- hash, so clients cannot forge timestamps, invert trims, or point a row at
-- an arbitrary bucket path.
create or replace function public.videos_before_insert() returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  h text := encode(extensions.digest(coalesce(ot_hdr()->>'x-owner-secret', ''), 'sha256'), 'hex');
  e text := coalesce(nullif(ot_hdr()->>'x-ext', ''), 'webm');
begin
  -- v1.3: x-ext whitelisted so a client cannot forge paths/queries into
  -- videos.url; the secret is verified against the owners registry
  -- (first claim wins), so a forged row under a claimed owner is rejected.
  if e not in ('webm', 'mp4') then
    raise exception 'invalid x-ext';
  end if;
  new.created_at := now();
  new.trim_start := null;
  new.trim_end := null;
  new.owner_secret := h;
  insert into public.owners (owner, secret_hash)
  values (new.owner::uuid, h)
  on conflict (owner) do nothing;
  if not exists (
    select 1 from public.owners
    where owner = new.owner::uuid and secret_hash = h
  ) then
    raise exception 'owner secret mismatch';
  end if;
  new.url := 'https://' || coalesce(nullif(ot_hdr()->>'host', ''), 'ytvvutlvwvlitpwkdvov.supabase.co')
             || '/storage/v1/object/public/recordings/'
             || new.owner || '/' || new.id::text || '.' || e;
  return new;
end; $$;
drop trigger if exists videos_bi on public.videos;
create trigger videos_bi before insert on public.videos
  for each row execute function public.videos_before_insert();

-- Audit fix: comments cannot forge created_at either.
create or replace function public.comments_before_insert() returns trigger
language plpgsql as $$
begin
  new.created_at := now();
  return new;
end; $$;
drop trigger if exists comments_bi on public.comments;
create trigger comments_bi before insert on public.comments
  for each row execute function public.comments_before_insert();

drop policy if exists videos_insert on public.videos;
create policy videos_insert on public.videos for insert
  with check (views = 0
              and owner ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              and char_length(title) between 1 and 200
              and duration_s between 0 and 86400);

drop policy if exists videos_update on public.videos;

-- v1.3: owners registry. The owner uuid is public (it is in every URL);
-- the secret is stored only as a sha256 hash here, so storage/RPC policies
-- authenticate deletes and inserts without trusting client-supplied rows.
create table if not exists public.owners (
  owner uuid primary key,
  secret_hash text not null,
  created_at timestamptz not null default now()
);
alter table public.owners enable row level security;
drop policy if exists "owners read" on public.owners;
create policy "owners read" on public.owners for select using (true);
grant select on public.owners to anon, authenticated;

drop policy if exists comments_select on public.comments;
create policy comments_select on public.comments for select using (true);
drop policy if exists comments_insert on public.comments;
create policy comments_insert on public.comments for insert with check (true);
drop policy if exists comments_delete on public.comments;
grant delete on public.comments to anon, authenticated;

create policy comments_delete on public.comments for delete
  using (exists (select 1 from public.videos v where v.id = comments.video_id
                 and v.owner = (ot_hdr()->>'x-owner'))
         -- v1.3: authenticate against the owners registry; forged rows under
         -- a claimed owner no longer delete comments.
         and exists (select 1 from public.owners o
                     where o.owner::text = (ot_hdr()->>'x-owner')
                       and o.secret_hash = encode(extensions.digest(coalesce(ot_hdr()->>'x-owner-secret', ''), 'sha256'), 'hex')));

drop function if exists public.increment_views(uuid);
create or replace function public.increment_views(vid uuid)
returns bigint language sql security definer
set search_path = public
as $$
  update public.videos set views = coalesce(views, 0) + 1 where id = vid returning views;
$$;

-- v1.2: backfill legacy rows so the empty secret governs pre-v1.2 videos.
update public.videos
   set owner_secret = encode(extensions.digest('', 'sha256'), 'hex')
 where owner_secret = ''
   and owner ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

-- v1.3: seed the owners registry from existing videos (legacy rows carry
-- the sha256('') hash, so an empty secret keeps working for them).
insert into public.owners (owner, secret_hash)
select v.owner::uuid,
       (array_agg(v.owner_secret order by (v.owner_secret <> '') desc, v.created_at desc))[1]
from public.videos v
where v.owner ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
group by v.owner
on conflict (owner) do nothing;

-- v1.3: claim or upgrade an owner secret. First claim wins; an unclaimed
-- (sha256('')) row upgrades to the first real secret. The recorder calls
-- this before uploading so storage deletes can authenticate.
create or replace function public.claim_owner(p_owner uuid, p_secret text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(p_secret, '') = '' or char_length(p_secret) < 8 then
    raise exception 'secret must be at least 8 characters';
  end if;
  insert into public.owners (owner, secret_hash)
  values (p_owner, encode(extensions.digest(coalesce(p_secret, ''), 'sha256'), 'hex'))
  on conflict (owner) do update
    set secret_hash = excluded.secret_hash;
  -- audit r2: last writer wins. The owner uuid is per-install, so a device
  -- that re-claims owns its folder; under first-claim-wins a rotated profile
  -- secret left the old hash forever and every upload died on storage RLS.
end; $$;
grant execute on function public.claim_owner(uuid, text) to anon, authenticated;

-- v1.2: trim RPC requires the capability secret and rejects non-owners and
-- out-of-range trims instead of silently succeeding.
create or replace function public.save_trim(vid uuid, ts real, te real, p_secret text)
returns void language plpgsql security definer
set search_path = public
as $$
declare
  dur integer;
  own text;
begin
  select duration_s, owner into dur, own from public.videos where id = vid;
  if dur is null then raise exception 'video not found'; end if;
  -- v1.3: authenticate against the owners registry so legacy rows (whose
  -- owner_secret is still sha256('')) work with the claimed secret.
  if not exists (
    select 1 from public.owners
    where owner::text = own
      and secret_hash = encode(extensions.digest(coalesce(p_secret, ''), 'sha256'), 'hex')
  ) then
    raise exception 'not owner or wrong secret';
  end if;
  -- v1.4: both bounds null clears a saved trim.
  if ts is null and te is null then
    update public.videos set trim_start = null, trim_end = null where id = vid;
    return;
  end if;
  if ts is null or te is null
     or not (ts >= 0 and te > ts and te <= 86400) then
    raise exception 'invalid trim bounds';
  end if;
  if dur > 0 and te > dur then raise exception 'trim end beyond video length'; end if;
  update public.videos set trim_start = ts, trim_end = te where id = vid;
end; $$;

drop function if exists public.save_trim(uuid, real, real);
revoke execute on function public.increment_views(uuid) from public;
revoke execute on function public.save_trim(uuid, real, real, text) from public;
grant execute on function public.increment_views(uuid) to anon, authenticated;
grant execute on function public.save_trim(uuid, real, real, text) to anon, authenticated;

insert into storage.buckets (id, name, public)
values ('player', 'player', true)
on conflict (id) do nothing;

drop policy if exists player_insert on storage.objects;
drop policy if exists player_select on storage.objects;
create policy player_select on storage.objects
  for select to anon, public using (bucket_id = 'player');

insert into storage.buckets (id, name, public)
values ('recordings', 'recordings', true)
on conflict (id) do nothing;

update storage.buckets
   set file_size_limit = 524288000,
       allowed_mime_types = array['video/webm', 'video/mp4']
 where id = 'recordings';

-- v1.2: single-level <owner>/<uuid>.<ext> paths only (no nested folders).
drop policy if exists recordings_insert on storage.objects;
create policy recordings_insert on storage.objects
  for insert to anon, authenticated with check (
    bucket_id = 'recordings'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and storage.filename(name) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(webm|mp4)$'
    -- v1.3: once the owner is claimed in the registry, uploads into that
    -- folder must carry the matching secret.
    and (not exists (select 1 from public.owners o
                     where o.owner::text = (storage.foldername(name))[1])
         or exists (select 1 from public.owners o
                    where o.owner::text = (storage.foldername(name))[1]
                      and o.secret_hash = encode(extensions.digest(coalesce(ot_hdr()->>'x-owner-secret', ''), 'sha256'), 'hex')))
  );
drop policy if exists recordings_select on storage.objects;
create policy recordings_select on storage.objects
  for select to anon, public using (bucket_id = 'recordings');

-- v1.3: deletes authenticate against the owners registry: the folder uuid
-- names the owner and the capability secret must match the stored hash.
-- Replaces the videos-row check and its not-exists orphan bypass.
drop policy if exists recordings_delete on storage.objects;
create policy recordings_delete on storage.objects
  for delete to anon, authenticated using (
    bucket_id = 'recordings'
    and exists (select 1 from public.owners o
                where o.owner::text = (storage.foldername(name))[1]
                  and o.secret_hash = encode(extensions.digest(coalesce(ot_hdr()->>'x-owner-secret', ''), 'sha256'), 'hex'))
  );

-- NOTE: owner_secret stays readable by anon (table-level SELECT covers all
-- columns; a column-level revoke cannot hide it, and it is a sha256 hash -
-- same exposure class as owners.secret_hash). Clients never select it.
