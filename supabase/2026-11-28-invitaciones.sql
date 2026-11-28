-- Agregado 2026-11-28: invitar a emails sin cuenta. Pegar en Supabase → SQL Editor → Run.
create or replace function public.share_trip(t text, mail text, r text) returns text
language plpgsql security definer set search_path = public as $$
declare uid uuid; e text := lower(trim(mail));
begin
  if public.trip_role(t) <> 'owner' or public.trip_role(t) is null then raise exception 'solo_dueno'; end if;
  if r not in ('editor','viewer') then raise exception 'rol'; end if;
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'email'; end if;
  select id into uid from public.profiles where lower(email) = e;
  if uid is not null then
    if uid = auth.uid() then raise exception 'propio'; end if;
    insert into public.trip_members (trip_id, user_id, role) values (t, uid, r)
      on conflict (trip_id, user_id) do update set role = case when trip_members.role = 'owner' then 'owner' else excluded.role end;
    return 'added';
  end if;
  -- sin cuenta todavía: queda la invitación y entra al viaje cuando se registre con ese email (claim_invites)
  insert into public.trip_invites (trip_id, email, role, invited_by) values (t, e, r, auth.uid())
    on conflict (trip_id, email) do update set role = excluded.role;
  return 'invited';
end $$;
