-- =====================================================================
-- Cuaderno de viajes · panel de administrador (2026-11-29)
-- Pegar entero en Supabase → SQL Editor → New query → Run.
-- Se puede volver a ejecutar: no borra datos.
--
-- Después, para darse acceso al panel, ejecutar UNA vez (con su email):
--   insert into public.app_admins (user_id)
--   select id from auth.users where lower(email) = lower('SU_EMAIL') on conflict do nothing;
-- =====================================================================

-- ---------- quién es administrador ----------
create table if not exists public.app_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  added_at timestamptz not null default now()
);
alter table public.app_admins enable row level security;   -- sin políticas: nadie la lee ni la cambia desde la app

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select auth.uid() is not null and exists (select 1 from public.app_admins where user_id = auth.uid())
$$;

-- ---------- registro de uso (liviano) ----------
-- La app manda en tandas qué se abre y qué se usa: abrir la app, abrir un viaje, cambiar de pestaña, guardar algo,
-- usar la IA, subir fotos. Sin contenido de los viajes. Nadie lo puede leer salvo con admin_stats().
create table if not exists public.app_events (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  at timestamptz not null default now(),
  ev text not null,
  trip_id text,
  meta jsonb not null default '{}'::jsonb
);
create index if not exists app_events_at_idx on public.app_events (at);
create index if not exists app_events_user_idx on public.app_events (user_id, at);
alter table public.app_events enable row level security;   -- sin políticas: solo se escribe con log_events

create or replace function public.log_events(evs jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare n integer := 0; today integer;
begin
  if auth.uid() is null or jsonb_typeof(evs) is distinct from 'array' then return 0; end if;
  -- tope por persona y día, para que nadie llene la base
  select count(*) into today from public.app_events where user_id = auth.uid() and at > now() - interval '1 day';
  if today >= 3000 then return 0; end if;
  insert into public.app_events (user_id, ev, trip_id, meta, at)
    select auth.uid(), left(e->>'ev', 40),
      case when (e->>'trip') ~ '^[a-z0-9]{1,40}$' then e->>'trip' end,
      case when jsonb_typeof(e->'meta') = 'object' and length((e->'meta')::text) <= 400 then e->'meta' else '{}'::jsonb end,
      case when (e->>'t') ~ '^\d{13}$' and to_timestamp((e->>'t')::bigint / 1000.0) between now() - interval '1 day' and now() + interval '5 minutes'
           then to_timestamp((e->>'t')::bigint / 1000.0) else now() end
    from (select value e from jsonb_array_elements(evs) limit 60) x
    where coalesce(e->>'ev','') ~ '^[a-z_]{2,40}$';
  get diagnostics n = row_count;
  -- de vez en cuando se borra lo de más de un año
  if random() < 0.002 then delete from public.app_events where at < now() - interval '400 days'; end if;
  return n;
end $$;

-- ---------- estadísticas para el panel (solo administradores) ----------
-- sin_mi = true deja afuera las cuentas de administrador (y los viajes cuyo dueño es administrador)
create or replace function public.admin_stats(sin_mi boolean default false) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; tz text := 'Europe/Madrid'; today date := (now() at time zone 'Europe/Madrid')::date;
begin
  if not public.is_admin() then raise exception 'solo_admin'; end if;

  with
  ex as (select user_id from public.app_admins where sin_mi),
  u as (
    select au.id, coalesce(au.email,'') email, au.created_at, au.last_sign_in_at, coalesce(p.name,'') name
    from auth.users au left join public.profiles p on p.id = au.id
    where au.id not in (select user_id from ex)
  ),
  -- días en que cada persona usó la app: registro de uso + últimos cambios guardados + consultas a la IA
  act as (
    select user_id, (at at time zone tz)::date d from public.app_events
    union select updated_by, (updated_at at time zone tz)::date from public.docs where updated_by is not null
    union select user_id, day from public.ai_usage where n > 0
    union select id, (last_sign_in_at at time zone tz)::date from auth.users where last_sign_in_at is not null
  ),
  actu as (select a.* from act a join u on u.id = a.user_id),
  ownr as (select trip_id, user_id from public.trip_members where role = 'owner'),
  tr as (
    select d.trip_id id, d.data m, d.updated_at, o.user_id owner
    from public.docs d left join ownr o on o.trip_id = d.trip_id
    where d.parent = 'trips' and (o.user_id is null or o.user_id not in (select user_id from ex))
  ),
  sub as (
    select d.trip_id, split_part(d.path,'/',3) col, split_part(d.path,'/',4) did, d.data, d.updated_by, d.updated_at
    from public.docs d where d.parent <> 'trips' and d.trip_id in (select id from tr)
  ),
  -- todas las actividades: las del itinerario y las agregadas después
  stops as (
    select s.trip_id, x.value->>'id' sid, coalesce(nullif(x.value->>'kind',''),'visita') kind, false extra, false bychat
    from sub s, jsonb_array_elements(case when jsonb_typeof(s.data->'stops') = 'array' then s.data->'stops' else '[]'::jsonb end) x
    where s.col = 'days'
    union all
    select s.trip_id, s.did, coalesce(nullif(s.data->>'kind',''),'visita'), true, coalesce(s.data->>'byChat' = 'true', false)
    from sub s where s.col = 'extras' and coalesce(s.data->>'repeat','') <> 'true'
  ),
  est as (select trip_id, did sid, data, updated_by from sub where col = 'estado'),
  ev30 as (select e.* from public.app_events e join u on u.id = e.user_id where e.at > now() - interval '30 days'),
  ph as (
    select o.owner_id, (storage.foldername(o.name))[1] trip_id, o.created_at
    from storage.objects o where o.bucket_id = 'files' and coalesce(o.metadata->>'mimetype','') like 'image/%'
  )
  select jsonb_build_object(
    'generated', now(),
    'tz', tz,
    'tracking_since', (select min(at) from public.app_events),
    'totals', jsonb_build_object(
      'users', (select count(*) from u),
      'new_7d', (select count(*) from u where created_at > now() - interval '7 days'),
      'new_30d', (select count(*) from u where created_at > now() - interval '30 days'),
      'active_1d', (select count(distinct user_id) from actu where d = today),
      'active_7d', (select count(distinct user_id) from actu where d > today - 7),
      'active_30d', (select count(distinct user_id) from actu where d > today - 30),
      'trips', (select count(*) from tr),
      'trips_shared', (select count(*) from tr where (select count(*) from public.trip_members m where m.trip_id = tr.id) > 1),
      'trip_days', (select coalesce(sum(jsonb_array_length(case when jsonb_typeof(m->'dayList') = 'array' then m->'dayList' else '[]'::jsonb end)),0) from tr),
      'stops', (select count(*) from stops),
      'done', (select count(*) from est where data->>'done' = 'true'),
      'rated', (select count(*) from est where data->>'rating' in ('1','2','3')),
      'photos', (select count(*) from sub where col = 'fotos'),
      'public_links', (select count(*) from public.trip_links where trip_id in (select id from tr)),
      'pending_invites', (select count(*) from public.trip_invites where trip_id in (select id from tr)),
      'ai_30d', (select coalesce(sum(a.n),0) from public.ai_usage a join u on u.id = a.user_id where a.day > today - 30)
    ),
    -- últimos 60 días
    'daily', (select coalesce(jsonb_agg(jsonb_build_object('d', g.d,
        'active', (select count(distinct user_id) from actu where actu.d = g.d),
        'new', (select count(*) from u where (u.created_at at time zone tz)::date = g.d),
        'events', (select count(*) from public.app_events e join u on u.id = e.user_id where (e.at at time zone tz)::date = g.d),
        'ai', (select coalesce(sum(a.n),0) from public.ai_usage a join u on u.id = a.user_id where a.day = g.d)
      ) order by g.d), '[]'::jsonb)
      from (select (today - i) d from generate_series(0, 59) i) g),
    'users', (select coalesce(jsonb_agg(x order by x->>'last_active' desc nulls last), '[]'::jsonb) from (
      select jsonb_build_object(
        'name', u.name, 'email', u.email, 'created', u.created_at, 'last_sign_in', u.last_sign_in_at,
        'admin', exists (select 1 from public.app_admins a where a.user_id = u.id),
        'last_active', (select max(d) from act where act.user_id = u.id),
        'days_7', (select count(distinct d) from act where act.user_id = u.id and d > today - 7),
        'days_30', (select count(distinct d) from act where act.user_id = u.id and d > today - 30),
        'days_total', (select count(distinct d) from act where act.user_id = u.id),
        'sessions_30', (select count(*) from ev30 where ev30.user_id = u.id and ev = 'abrir_app'),
        'trips_owned', (select count(*) from public.trip_members m where m.user_id = u.id and m.role = 'owner'),
        'trips_shared_with', (select count(*) from public.trip_members m where m.user_id = u.id and m.role <> 'owner'),
        'photos', (select count(*) from ph where ph.owner_id = u.id::text),
        'done', (select count(*) from est where est.updated_by = u.id and est.data->>'done' = 'true'),
        'ai_30', (select coalesce(sum(n),0) from public.ai_usage a where a.user_id = u.id and a.day > today - 30),
        'device', (select meta->>'device' from public.app_events e where e.user_id = u.id and ev = 'abrir_app' order by at desc limit 1)
      ) x from u) q),
    'trips', (select coalesce(jsonb_agg(x order by x->>'created' desc nulls last), '[]'::jsonb) from (
      select jsonb_build_object(
        'id', tr.id,
        'destination', coalesce(tr.m->>'destination',''), 'country', coalesce(tr.m->>'country',''),
        'start', tr.m->>'start', 'end', tr.m->>'end',
        'days', jsonb_array_length(case when jsonb_typeof(tr.m->'dayList') = 'array' then tr.m->'dayList' else '[]'::jsonb end),
        'created', case when (tr.m->>'createdAt') ~ '^\d{12,14}$' then to_timestamp((tr.m->>'createdAt')::bigint / 1000.0) end,
        'updated', (select max(updated_at) from sub where sub.trip_id = tr.id),
        'owner', (select coalesce(nullif(p.name,''), p.email) from public.profiles p where p.id = tr.owner),
        'people', (select count(*) from public.trip_members m where m.trip_id = tr.id),
        'stops', (select count(*) from stops where stops.trip_id = tr.id),
        'added', (select count(*) from stops where stops.trip_id = tr.id and extra),
        'done', (select count(*) from est where est.trip_id = tr.id and est.data->>'done' = 'true'),
        'rated', (select count(*) from est where est.trip_id = tr.id and est.data->>'rating' in ('1','2','3')),
        'photos', (select count(*) from sub where sub.trip_id = tr.id and col = 'fotos'),
        'notes', (select count(*) from sub where sub.trip_id = tr.id and col = 'notas'),
        'tasks', (select count(*) from sub where sub.trip_id = tr.id and col = 'tareas' and data ? 'kind'),
        'chat', (select count(*) from sub where sub.trip_id = tr.id and col = 'chat'),
        'questions', (select count(*) from sub where sub.trip_id = tr.id and col = 'preguntas' and data->>'role' = 'user'),
        'food', exists (select 1 from sub where sub.trip_id = tr.id and col = 'food'),
        'public', exists (select 1 from public.trip_links l where l.trip_id = tr.id)
      ) x from tr) q),
    'kinds', (select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'n', n, 'done', dn, 'added', ad, 'ai', ai) order by n desc), '[]'::jsonb) from (
      select s.kind, count(*) n,
        count(*) filter (where e.data->>'done' = 'true') dn, count(*) filter (where s.extra) ad, count(*) filter (where s.bychat) ai
      from stops s left join est e on e.trip_id = s.trip_id and e.sid = s.sid
      group by s.kind) q),
    'places', (select coalesce(jsonb_agg(jsonb_build_object('country', c, 'trips', n, 'days', dd, 'destinations', ds) order by n desc, dd desc), '[]'::jsonb) from (
      select coalesce(nullif(m->>'country',''),'(sin país)') c, count(*) n,
        sum(jsonb_array_length(case when jsonb_typeof(m->'dayList') = 'array' then m->'dayList' else '[]'::jsonb end)) dd,
        string_agg(distinct coalesce(m->>'destination',''), ', ') ds
      from tr group by 1) q),
    'features', jsonb_build_object(
      'done', jsonb_build_object('trips', (select count(distinct trip_id) from est where data->>'done' = 'true'), 'users', (select count(distinct updated_by) from est where data->>'done' = 'true')),
      'rated', jsonb_build_object('trips', (select count(distinct trip_id) from est where data->>'rating' in ('1','2','3')), 'users', (select count(distinct updated_by) from est where data->>'rating' in ('1','2','3'))),
      'photos', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'fotos'), 'users', (select count(distinct ph.owner_id) from ph join u on u.id::text = ph.owner_id)),
      'notes', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'notas'), 'users', (select count(distinct updated_by) from sub where col = 'notas')),
      'tasks', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'tareas' and data ? 'kind'), 'users', (select count(distinct updated_by) from sub where col = 'tareas' and data ? 'kind')),
      'reservations', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'reservas'), 'users', (select count(distinct updated_by) from sub where col = 'reservas')),
      'added_places', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'extras'), 'users', (select count(distinct updated_by) from sub where col = 'extras')),
      'reorder', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'orden'), 'users', (select count(distinct updated_by) from sub where col = 'orden')),
      'chat', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'chat'), 'users', (select count(distinct updated_by) from sub where col = 'chat')),
      'questions', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'preguntas'), 'users', (select count(distinct updated_by) from sub where col = 'preguntas')),
      'food', jsonb_build_object('trips', (select count(distinct trip_id) from sub where col = 'food'), 'users', (select count(distinct updated_by) from sub where col = 'food')),
      'shared', jsonb_build_object('trips', (select count(*) from tr where (select count(*) from public.trip_members m where m.trip_id = tr.id) > 1), 'users', (select count(distinct owner) from tr where (select count(*) from public.trip_members m where m.trip_id = tr.id) > 1)),
      'public', jsonb_build_object('trips', (select count(*) from public.trip_links where trip_id in (select id from tr)), 'users', (select count(distinct created_by) from public.trip_links where trip_id in (select id from tr)))
    ),
    -- registro de uso, últimos 30 días
    'events', (select coalesce(jsonb_agg(jsonb_build_object('ev', ev, 'what', what, 'n', n, 'users', us) order by n desc), '[]'::jsonb) from (
      select ev, coalesce(meta->>'tab', meta->>'col', meta->>'kind', '') what, count(*) n, count(distinct user_id) us
      from ev30 group by 1, 2) q),
    'devices', (select coalesce(jsonb_agg(jsonb_build_object('device', dv, 'users', us, 'n', n) order by us desc), '[]'::jsonb) from (
      select coalesce(meta->>'device','?') dv, count(distinct user_id) us, count(*) n from ev30 where ev = 'abrir_app' group by 1) q),
    'hours', (select coalesce(jsonb_agg(jsonb_build_object('h', h, 'n', n) order by h), '[]'::jsonb) from (
      select extract(hour from at at time zone tz)::int h, count(*) n from ev30 group by 1) q)
  ) into r;
  return r;
end $$;

revoke all on function public.is_admin() from public, anon;
revoke all on function public.log_events(jsonb) from public, anon;
revoke all on function public.admin_stats(boolean) from public, anon;
grant execute on function public.is_admin(), public.log_events(jsonb), public.admin_stats(boolean) to authenticated;
