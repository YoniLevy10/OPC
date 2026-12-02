-- Critical: close Supabase advisory rls_disabled_in_public on store_code_aliases.
-- App access is via service role (createSystemClient); no anon/authenticated policies.

alter table if exists public.store_code_aliases enable row level security;

do $$
begin
  if to_regclass('public.store_code_aliases') is not null then
    begin
      create policy service_role_bypass_store_code_aliases
        on public.store_code_aliases
        for all to service_role
        using (true) with check (true);
    exception
      when duplicate_object then null;
    end;
  end if;
end
$$;
