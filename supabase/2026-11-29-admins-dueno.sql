-- =====================================================================
-- Cuaderno de viajes · el dueño de la app elige quién es administrador (2026-11-29)
-- Requiere haber ejecutado antes 2026-11-29-panel-admin.sql.
-- Pegar entero en Supabase → SQL Editor → New query → Run. Se puede volver a ejecutar.
--
-- Dueño: puede ver el panel y dar o quitar acceso a otras cuentas.
-- Administrador: solo puede ver el panel.
-- Cualquier otra cuenta: no recibe ningún dato.
-- =====================================================================

alter table public.app_admins add column if not exists is_owner boolean not null default false;
alter table public.app_admins add column if not exists added_by uuid references auth.users(id) on delete set null;

-- si todavía no hay dueño, quien ya era administrador pasa a ser el dueño
update public.app_admins set is_owner = true
where not exists (select 1 from public.app_admins where is_owner);

create or replace function public.is_app_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select auth.uid() is not null and exists (select 1 from public.app_admins where user_id = auth.uid() and is_owner)
$$;

-- lo que ve la página: 'owner', 'admin' o null
create or replace function public.admin_role() returns text
language sql stable security definer set search_path = public as $$
  select case when is_owner then 'owner' else 'admin' end from public.app_admins where user_id = auth.uid()
$$;

-- lista de administradores (solo el dueño)
create or replace function public.admin_list() returns table (user_id uuid, email text, name text, is_owner boolean, added_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_app_owner() then raise exception 'solo_dueno_app'; end if;
  return query
    select a.user_id, coalesce(u.email,'')::text, coalesce(p.name,'')::text, a.is_owner, a.added_at
    from public.app_admins a join auth.users u on u.id = a.user_id left join public.profiles p on p.id = a.user_id
    order by a.is_owner desc, a.added_at;
end $$;

-- dar acceso al panel a una cuenta registrada (solo el dueño)
create or replace function public.admin_grant(mail text) returns text
language plpgsql security definer set search_path = public as $$
declare uid uuid; e text := lower(trim(mail));
begin
  if not public.is_app_owner() then raise exception 'solo_dueno_app'; end if;
  select id into uid from auth.users where lower(email) = e;
  if uid is null then return 'sin_cuenta'; end if;
  if exists (select 1 from public.app_admins where user_id = uid) then return 'ya_es'; end if;
  insert into public.app_admins (user_id, added_by) values (uid, auth.uid());
  return 'ok';
end $$;

-- quitar acceso (solo el dueño; al dueño no se lo puede quitar nadie)
create or replace function public.admin_revoke(u uuid) returns text
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_app_owner() then raise exception 'solo_dueno_app'; end if;
  if exists (select 1 from public.app_admins where user_id = u and is_owner) then return 'es_dueno'; end if;
  delete from public.app_admins where user_id = u;
  return 'ok';
end $$;

revoke all on function public.is_app_owner(), public.admin_role(), public.admin_list(), public.admin_grant(text), public.admin_revoke(uuid) from public, anon;
grant execute on function public.is_app_owner(), public.admin_role(), public.admin_list(), public.admin_grant(text), public.admin_revoke(uuid) to authenticated;
