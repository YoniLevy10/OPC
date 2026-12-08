-- Stable key for Ari sheet ↔ MILO sync (one-way import).
alter table public.tickets
  add column if not exists external_ref text;

create unique index if not exists tickets_external_ref_uidx
  on public.tickets (external_ref)
  where external_ref is not null;
