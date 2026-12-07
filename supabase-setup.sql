-- ============================================================================
-- Cloud — Supabase setup
-- Safe to run more than once. Running it on an existing project KEEPS all
-- accounts and files; it only adds what's missing (folders, pinning, storage backend, permissions).
--
-- Supabase Dashboard → SQL Editor → New query → paste this whole file → Run.
-- ============================================================================


-- 1. Private storage bucket (50 MB per file) ---------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('user-files', 'user-files', false, 52428800)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit;


-- 2. Folders -------------------------------------------------------------------
create table if not exists public.folders (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  parent_id  uuid references public.folders(id) on delete cascade,
  name       text not null check (char_length(btrim(name)) between 1 and 100),
  created_at timestamptz not null default now()
);

create index if not exists folders_user_id_idx   on public.folders (user_id);
create index if not exists folders_parent_id_idx on public.folders (parent_id);


-- 3. File records --------------------------------------------------------------
create table if not exists public.user_files (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  name         text not null,
  storage_path text not null unique,
  size         bigint not null check (size >= 0),
  mime_type    text not null default 'application/octet-stream',
  created_at   timestamptz not null default now()
);

-- Existing projects: add the folder link to the table you already have.
alter table public.user_files
  add column if not exists folder_id uuid references public.folders(id) on delete cascade;

create index if not exists user_files_user_id_idx   on public.user_files (user_id);
create index if not exists user_files_folder_id_idx on public.user_files (folder_id);


-- 4. Helper: does this folder belong to the signed-in user? -------------------
create or replace function public.owns_folder(fid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.folders f
    where f.id = fid and f.user_id = auth.uid()
  );
$$;

revoke execute on function public.owns_folder(uuid) from public, anon;
grant  execute on function public.owns_folder(uuid) to authenticated;


-- 5. Row Level Security: every user only ever sees their own data -------------
alter table public.folders    enable row level security;
alter table public.user_files enable row level security;

-- Folders
drop policy if exists "Users can read their own folders" on public.folders;
create policy "Users can read their own folders"
on public.folders for select to authenticated
using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own folders" on public.folders;
create policy "Users can create their own folders"
on public.folders for insert to authenticated
with check (
  (select auth.uid()) = user_id
  and (parent_id is null or public.owns_folder(parent_id))
);

drop policy if exists "Users can update their own folders" on public.folders;
create policy "Users can update their own folders"
on public.folders for update to authenticated
using ((select auth.uid()) = user_id)
with check (
  (select auth.uid()) = user_id
  and (parent_id is null or public.owns_folder(parent_id))
);

drop policy if exists "Users can delete their own folders" on public.folders;
create policy "Users can delete their own folders"
on public.folders for delete to authenticated
using ((select auth.uid()) = user_id);

-- File records
drop policy if exists "Users can read their own file records" on public.user_files;
create policy "Users can read their own file records"
on public.user_files for select to authenticated
using ((select auth.uid()) = user_id);

drop policy if exists "Users can add their own file records" on public.user_files;
create policy "Users can add their own file records"
on public.user_files for insert to authenticated
with check (
  (select auth.uid()) = user_id
  and (folder_id is null or public.owns_folder(folder_id))
);

drop policy if exists "Users can update their own file records" on public.user_files;
create policy "Users can update their own file records"
on public.user_files for update to authenticated
using ((select auth.uid()) = user_id)
with check (
  (select auth.uid()) = user_id
  and (folder_id is null or public.owns_folder(folder_id))
);

drop policy if exists "Users can delete their own file records" on public.user_files;
create policy "Users can delete their own file records"
on public.user_files for delete to authenticated
using ((select auth.uid()) = user_id);


-- 6. Table permissions (this is what fixed your earlier "permission" error) ---
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.folders    to authenticated;
grant select, insert, update, delete on public.user_files to authenticated;


-- 7. Storage: files live under "<user id>/..." and only that user can touch them
drop policy if exists "Users can upload into their own folder" on storage.objects;
create policy "Users can upload into their own folder"
on storage.objects for insert to authenticated
with check (
  bucket_id = 'user-files'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists "Users can read their own stored objects" on storage.objects;
create policy "Users can read their own stored objects"
on storage.objects for select to authenticated
using (
  bucket_id = 'user-files'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists "Users can delete their own stored objects" on storage.objects;
create policy "Users can delete their own stored objects"
on storage.objects for delete to authenticated
using (
  bucket_id = 'user-files'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

-- No anonymous/public read policy exists. Sharing works through expiring signed links.


-- 8. Pinning (pin folders and files to the top of their list) -----------------
alter table public.folders    add column if not exists is_pinned boolean not null default false;
alter table public.user_files add column if not exists is_pinned boolean not null default false;


-- 9. Which storage holds each file ('supabase' for older files, 'b2' for new ones) --
alter table public.user_files
  add column if not exists provider text not null default 'supabase';


-- 10. Small preview images (thumbnails) -----------------------------------------
-- Stores where a file's preview image lives. NULL = not made yet, 'none' = this file has no preview.
alter table public.user_files
  add column if not exists thumb_path text;
