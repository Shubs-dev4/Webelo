insert into storage.buckets (id, name, public, file_size_limit)
values ('digital-products', 'digital-products', false, 8388608)
on conflict (id) do update
set public = false, file_size_limit = 8388608;

drop policy if exists digital_product_files_select on storage.objects;
create policy digital_product_files_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'digital-products'
    and (storage.foldername(name))[1] = auth.uid()::text
    and exists (
      select 1
      from public.projects p
      where p.id::text = (storage.foldername(name))[2]
        and p.owner = auth.uid()
    )
  );

drop policy if exists digital_product_files_insert on storage.objects;
create policy digital_product_files_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'digital-products'
    and (storage.foldername(name))[1] = auth.uid()::text
    and exists (
      select 1
      from public.projects p
      where p.id::text = (storage.foldername(name))[2]
        and p.owner = auth.uid()
    )
  );

create table if not exists public.digital_download_grants (
  id uuid primary key default gen_random_uuid(),
  stripe_session_id text not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  project_id uuid references public.projects(id) on delete set null,
  product_id text not null,
  product_name text not null,
  purchaser_email_hash text not null check (purchaser_email_hash ~ '^[0-9a-f]{64}$'),
  storage_path text not null,
  file_name text not null,
  content_type text not null default 'application/octet-stream',
  expires_at timestamptz not null,
  max_downloads integer not null default 5 check (max_downloads > 0),
  downloads integer not null default 0 check (downloads >= 0),
  created_at timestamptz not null default now(),
  unique (stripe_session_id, project_id, product_id)
);

alter table public.digital_download_grants enable row level security;
revoke all on public.digital_download_grants from anon, authenticated;
grant all on public.digital_download_grants to service_role;

create or replace function public.redeem_digital_download(p_token_hash text)
returns table(storage_path text, file_name text, content_type text)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_token_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  return query
  update public.digital_download_grants g
  set downloads = g.downloads + 1
  where g.token_hash = p_token_hash
    and g.expires_at > statement_timestamp()
    and g.downloads < g.max_downloads
  returning g.storage_path, g.file_name, g.content_type;
end;
$$;

revoke all on function public.redeem_digital_download(text) from public, anon, authenticated;
grant execute on function public.redeem_digital_download(text) to service_role;
