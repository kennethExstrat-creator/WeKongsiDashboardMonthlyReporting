-- =====================================================================
-- WeKongsi Reporting — 0006 Storage bucket for archived source files
--
-- Every uploaded CSV is gzipped and kept here forever. ~9.8 MB of CSV
-- compresses to ~1.5 MB, so 36 months of history is ~54 MB — comfortably
-- inside the free tier's 1 GB.
--
-- Why keep the originals at all, when the data is already in core?
-- Because the upstream export has ALREADY changed format on us once without
-- warning. When it does it again, the only way to answer "what did the file
-- actually say?" is to still have the file.
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('imports', 'imports', false, 104857600, array['application/gzip'])
on conflict (id) do nothing;

-- The bucket is PRIVATE. These archives contain full NRICs, names, phone numbers
-- and medical remarks. There is no public read policy and there must never be one.
-- Access is via short-lived signed URLs, minted server-side for admins only.

create policy "imports: admin read"
  on storage.objects for select to authenticated
  using (bucket_id = 'imports' and core.is_admin());

create policy "imports: admin write"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'imports' and core.is_admin());

-- No update / delete policy: archives are immutable. If a batch is rolled back,
-- the DATA is removed from core but the FILE stays. That is the audit trail.
