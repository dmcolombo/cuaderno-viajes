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

-- ---------- emails de invitación (los manda /api/invite con Brevo) ----------
create table if not exists public.invite_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  n integer not null default 0,
  primary key (user_id, day)
);
alter table public.invite_usage enable row level security;
-- el dueño del viaje pide mandar el email a una invitación pendiente; máximo «lim» emails por día y persona
create or replace function public.invite_take(t text, mail text, lim integer) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e text := lower(trim(mail)); used integer; d date := (now() at time zone 'America/Los_Angeles')::date; r jsonb;
begin
  if auth.uid() is null or public.trip_role(t) is distinct from 'owner' then return jsonb_build_object('error','solo_dueno'); end if;
  if not exists (select 1 from public.trip_invites where trip_id = t and email = e) then return jsonb_build_object('error','sin_invitacion'); end if;
  insert into public.invite_usage (user_id, day, n) values (auth.uid(), d, 0) on conflict do nothing;
  update public.invite_usage set n = n + 1 where user_id = auth.uid() and day = d and n < lim returning n into used;
  if used is null then return jsonb_build_object('error','limite'); end if;
  select jsonb_build_object('email', e,
    'destination', coalesce((select data->>'destination' from public.docs where path = 'trips/' || t), ''),
    'from_name', coalesce(nullif(p.name,''), split_part(p.email,'@',1)), 'from_email', p.email,
    'role', (select role from public.trip_invites where trip_id = t and email = e))
  into r from public.profiles p where p.id = auth.uid();
  return r;
end $$;
revoke all on function public.invite_take(text, text, integer) from public, anon;
grant execute on function public.invite_take(text, text, integer) to authenticated;
