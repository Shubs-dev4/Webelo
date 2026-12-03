create unique index if not exists sites_project_id_unique
  on public.sites (project_id);

drop policy if exists own_sites on public.sites;
create policy own_sites on public.sites for all
  using (owner = auth.uid())
  with check (
    owner = auth.uid()
    and (
      project_id is null
      or exists (
        select 1
        from public.projects p
        where p.id = sites.project_id
          and p.owner = auth.uid()
      )
    )
  );
