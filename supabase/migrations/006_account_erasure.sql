alter table public.digital_download_grants
  add column if not exists owner uuid references auth.users(id) on delete cascade;

update public.digital_download_grants g
set owner = u.id
from auth.users u
where g.owner is null
  and u.id::text = split_part(g.storage_path, '/', 1);

create index if not exists digital_download_grants_owner_idx
  on public.digital_download_grants(owner)
  where owner is not null;
