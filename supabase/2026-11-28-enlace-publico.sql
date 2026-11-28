-- Agregado 2026-11-28: enlace público de solo lectura. Pegar en Supabase → SQL Editor → Run.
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

revoke all on function public.public_link(text, boolean) from public, anon;
grant execute on function public.public_link(text, boolean) to authenticated;
grant execute on function public.public_trip(text, timestamptz) to anon, authenticated;
