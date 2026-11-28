-- =====================================================================
-- Cuaderno de viajes · esquema de Supabase (plan gratuito)
-- Pegar entero en Supabase → SQL Editor → New query → Run.
-- Se puede volver a ejecutar: no borra datos.
-- =====================================================================

-- ---------- perfiles (nombre y email de cada usuario) ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  name text not null default '',
  created_at timestamptz not null default now()
);
create unique index if not exists profiles_email_idx on public.profiles (lower(email));
alter table public.profiles enable row level security;

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, name)
  values (new.id, coalesce(new.email,''), coalesce(new.raw_user_meta_data->>'name', split_part(coalesce(new.email,''),'@',1)))
  on conflict (id) do update set email = excluded.email;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- miembros de cada viaje ----------
create table if not exists public.trip_members (
  trip_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner','editor','viewer')),
  added_at timestamptz not null default now(),
  primary key (trip_id, user_id)
);
create index if not exists trip_members_user_idx on public.trip_members (user_id);
alter table public.trip_members enable row level security;

-- invitaciones a emails que todavía no tienen cuenta
create table if not exists public.trip_invites (
  trip_id text not null,
  email text not null,
  role text not null check (role in ('editor','viewer')),
  invited_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (trip_id, email)
);
alter table public.trip_invites enable row level security;

-- ayudas de permisos (security definer para no entrar en bucles de RLS)
create or replace function public.trip_role(t text) returns text
language sql stable security definer set search_path = public as $$
  select role from public.trip_members where trip_id = t and user_id = auth.uid()
$$;
create or replace function public.can_read(t text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.trip_members where trip_id = t and user_id = auth.uid())
$$;
create or replace function public.can_write(t text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.trip_members where trip_id = t and user_id = auth.uid() and role in ('owner','editor'))
$$;
create or replace function public.trip_exists(t text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.trip_members where trip_id = t)
$$;

-- un usuario ve sus propias filas de miembro y las de los viajes en los que está
drop policy if exists members_select on public.trip_members;
create policy members_select on public.trip_members for select
  using (public.can_read(trip_id));
-- los perfiles visibles: el propio y los de gente con la que comparte un viaje
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select using (
  id = auth.uid() or exists (
    select 1 from public.trip_members a join public.trip_members b on a.trip_id = b.trip_id
    where a.user_id = auth.uid() and b.user_id = profiles.id)
);
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update using (id = auth.uid()) with check (id = auth.uid());
drop policy if exists invites_select on public.trip_invites;
create policy invites_select on public.trip_invites for select using (public.can_read(trip_id));

-- ---------- documentos (todo el contenido de los viajes) ----------
-- Cada fila es un documento con ruta tipo «trips/<viaje>/days/d1», como en la versión de Claude.
create table if not exists public.docs (
  path text primary key check (path ~ '^trips/[a-z0-9]+(/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?$'),
  trip_id text generated always as (split_part(path,'/',2)) stored,
  parent text generated always as (regexp_replace(path,'/[^/]+$','')) stored,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
create index if not exists docs_trip_idx on public.docs (trip_id);
create index if not exists docs_parent_idx on public.docs (parent);
alter table public.docs enable row level security;
-- replica identity por defecto: al borrar, el aviso en vivo solo lleva la ruta, nunca el contenido

-- sello de quién y cuándo
create or replace function public.docs_before_write() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;
drop trigger if exists docs_before_write on public.docs;
create trigger docs_before_write before insert or update on public.docs
  for each row execute function public.docs_before_write();

-- al crear la ficha principal de un viaje nuevo, quien la crea queda como dueño
create or replace function public.docs_after_insert() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and new.path = 'trips/' || new.trip_id then
    insert into public.trip_members (trip_id, user_id, role) values (new.trip_id, auth.uid(), 'owner')
      on conflict do nothing;
  end if;
  return null;
end $$;
drop trigger if exists docs_after_insert on public.docs;
create trigger docs_after_insert after insert on public.docs
  for each row execute function public.docs_after_insert();

-- al borrar la ficha principal se borra todo el viaje
create or replace function public.docs_after_delete() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.path = 'trips/' || old.trip_id then
    delete from public.docs where trip_id = old.trip_id and path <> old.path;
    delete from public.trip_invites where trip_id = old.trip_id;
    delete from public.trip_members where trip_id = old.trip_id;
  end if;
  return old;
end $$;
drop trigger if exists docs_after_delete on public.docs;
create trigger docs_after_delete after delete on public.docs
  for each row execute function public.docs_after_delete();

drop policy if exists docs_select on public.docs;
create policy docs_select on public.docs for select using (public.can_read(trip_id));
drop policy if exists docs_insert on public.docs;
create policy docs_insert on public.docs for insert with check (
  public.can_write(trip_id) or (path = 'trips/' || trip_id and not public.trip_exists(trip_id)));
drop policy if exists docs_update on public.docs;
create policy docs_update on public.docs for update using (public.can_write(trip_id)) with check (public.can_write(trip_id));
drop policy if exists docs_delete on public.docs;
create policy docs_delete on public.docs for delete using (
  case when path = 'trips/' || trip_id then public.trip_role(trip_id) = 'owner' else public.can_write(trip_id) end);

-- cambios en vivo
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

-- ---------- compartir ----------
create or replace function public.trip_people(t text) returns table (user_id uuid, role text, name text, email text, pending boolean)
language sql stable security definer set search_path = public as $$
  select m.user_id, m.role, p.name, p.email, false from public.trip_members m join public.profiles p on p.id = m.user_id
   where m.trip_id = t and public.can_read(t)
  union all
  select null, i.role, '', i.email, true from public.trip_invites i
   where i.trip_id = t and public.can_read(t)
$$;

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

create or replace function public.set_member_role(t text, u uuid, r text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.trip_role(t) <> 'owner' or public.trip_role(t) is null then raise exception 'solo_dueno'; end if;
  if r not in ('editor','viewer','owner') then raise exception 'rol'; end if;
  if r = 'owner' then
    update public.trip_members set role = 'editor' where trip_id = t and user_id = auth.uid();
  end if;
  update public.trip_members set role = r where trip_id = t and user_id = u;
end $$;

create or replace function public.remove_member(t text, u uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if u = auth.uid() then
    if public.trip_role(t) = 'owner' then raise exception 'dueno_no_sale'; end if;
  elsif public.trip_role(t) <> 'owner' or public.trip_role(t) is null then raise exception 'solo_dueno'; end if;
  delete from public.trip_members where trip_id = t and user_id = u;
end $$;

create or replace function public.cancel_invite(t text, mail text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.trip_role(t) <> 'owner' or public.trip_role(t) is null then raise exception 'solo_dueno'; end if;
  delete from public.trip_invites where trip_id = t and email = lower(trim(mail));
end $$;

-- al entrar, las invitaciones a mi email se convierten en acceso
create or replace function public.claim_invites() returns integer
language plpgsql security definer set search_path = public as $$
declare e text; n integer;
begin
  select lower(email) into e from auth.users where id = auth.uid();
  if e is null then return 0; end if;
  insert into public.trip_members (trip_id, user_id, role)
    select trip_id, auth.uid(), role from public.trip_invites where email = e
    on conflict do nothing;
  get diagnostics n = row_count;
  delete from public.trip_invites where email = e;
  return n;
end $$;

create or replace function public.my_roles() returns table (trip_id text, role text)
language sql stable security definer set search_path = public as $$
  select trip_id, role from public.trip_members where user_id = auth.uid()
$$;

-- ---------- límite diario de consultas a la IA ----------
create table if not exists public.ai_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  n integer not null default 0,
  primary key (user_id, day)
);
alter table public.ai_usage enable row level security;
drop policy if exists ai_usage_select on public.ai_usage;
create policy ai_usage_select on public.ai_usage for select using (user_id = auth.uid());

-- suma una consulta si queda cupo; devuelve las que quedan (-1 si ya no hay)
create or replace function public.ai_take(lim integer) returns integer
language plpgsql security definer set search_path = public as $$
declare used integer; d date := (now() at time zone 'America/Los_Angeles')::date;
begin
  if auth.uid() is null then return -1; end if;
  insert into public.ai_usage (user_id, day, n) values (auth.uid(), d, 0) on conflict do nothing;
  update public.ai_usage set n = n + 1 where user_id = auth.uid() and day = d and n < lim returning n into used;
  if used is null then return -1; end if;
  return lim - used;
end $$;

-- ---------- fotos y adjuntos (Storage) ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('files', 'files', true, 15728640)
on conflict (id) do update set public = true, file_size_limit = 15728640;

drop policy if exists files_insert on storage.objects;
create policy files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'files' and public.can_write((storage.foldername(name))[1]));
drop policy if exists files_delete on storage.objects;
create policy files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'files' and public.can_write((storage.foldername(name))[1]));
drop policy if exists files_select on storage.objects;
create policy files_select on storage.objects for select to authenticated
  using (bucket_id = 'files' and public.can_read((storage.foldername(name))[1]));

-- ---------- enlace público de solo lectura ----------
-- El dueño crea un enlace con una clave secreta. Quien lo tenga ve el viaje sin cuenta y sin poder cambiar nada.
create table if not exists public.trip_links (
  trip_id text primary key,
  token text not null unique,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.trip_links enable row level security;   -- sin políticas: solo se usa con las funciones de abajo

-- dueño: on = true crea (o devuelve) el enlace, on = false lo borra, on = null solo consulta
create or replace function public.public_link(t text, "on" boolean default null) returns text
language plpgsql security definer set search_path = public as $$
declare tok text;
begin
  if public.trip_role(t) is distinct from 'owner' then raise exception 'solo_dueno'; end if;
  if "on" is false then delete from public.trip_links where trip_id = t; return null; end if;
  select token into tok from public.trip_links where trip_id = t;
  if tok is null and "on" is true then
    tok := replace(gen_random_uuid()::text, '-', '') || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10);
    insert into public.trip_links (trip_id, token, created_by) values (t, tok, auth.uid());
  end if;
  return tok;
end $$;

-- cualquiera con la clave: el viaje entero (o lo cambiado desde «since»), sin charlas con la IA ni emails
create or replace function public.public_trip(tok text, since timestamptz default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare t text; r jsonb;
begin
  if tok is null or length(tok) < 32 then return null; end if;
  select trip_id into t from public.trip_links where token = tok;
  if t is null then return null; end if;
  select jsonb_build_object(
    'trip', t,
    'at', max(d.updated_at),
    'n', count(*),
    'docs', coalesce(jsonb_agg(jsonb_build_object('path', d.path, 'data', d.data)) filter (where since is null or d.updated_at >= since), '[]'::jsonb))
  into r from public.docs d
  where d.trip_id = t and d.path !~ ('^trips/' || t || '/(chat|preguntas)/');
  r := r || jsonb_build_object('people', coalesce((select jsonb_agg(jsonb_build_object('id', m.user_id, 'name', p.name, 'role', m.role))
    from public.trip_members m join public.profiles p on p.id = m.user_id where m.trip_id = t), '[]'::jsonb));
  return r;
end $$;

-- aviso en vivo a quienes miran por el enlace (solo la ruta; el contenido lo piden con la clave)
create or replace function public.docs_public_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare tok text; rec record;
begin
  if tg_op = 'DELETE' then rec := old; else rec := new; end if;
  select token into tok from public.trip_links where trip_id = rec.trip_id;
  if tok is not null then
    begin
      perform realtime.send(jsonb_build_object('op', tg_op), 'doc', 'pub-' || tok, false);
    exception when others then null;
    end;
  end if;
  return null;
end $$;
drop trigger if exists docs_public_notify on public.docs;
create trigger docs_public_notify after insert or update or delete on public.docs
  for each row execute function public.docs_public_notify();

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

-- permisos de las funciones
revoke all on function public.ai_take(integer) from public, anon;
grant execute on function public.ai_take(integer), public.trip_people(text), public.share_trip(text,text,text),
  public.set_member_role(text,uuid,text), public.remove_member(text,uuid), public.cancel_invite(text,text),
  public.claim_invites(), public.my_roles() to authenticated;
revoke all on function public.public_link(text, boolean) from public, anon;
grant execute on function public.public_link(text, boolean) to authenticated;
grant execute on function public.public_trip(text, timestamptz) to anon, authenticated;

-- permisos de tabla para usuarios con sesión (los proyectos nuevos de Supabase ya no los dan solos;
-- lo que cada uno ve y cambia lo siguen limitando las políticas de arriba)
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.docs to authenticated;
grant select on public.trip_members, public.trip_invites, public.ai_usage to authenticated;
grant select, update on public.profiles to authenticated;
