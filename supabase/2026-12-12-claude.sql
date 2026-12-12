-- Cupo propio para las consultas a Claude (pago por uso), aparte del cupo general de IA.
-- Ejecutar una vez en Supabase → SQL Editor. Sin esta función, «Preguntar» sigue usando Gemini.
--
-- claude_take(lim, app_lim, solo_admins) descuenta una consulta y devuelve cuántas le quedan hoy a la persona.
--   -1  sin sesión o llegó a su límite diario (lim)
--   -2  la app entera llegó al límite diario (app_lim)
--   -3  solo pueden usarlo las cuentas administradoras (solo_admins = true) y esta no lo es
-- El día se cuenta en hora del Pacífico, igual que ai_take.

create table if not exists public.claude_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  n integer not null default 0,
  primary key (user_id, day)
);
alter table public.claude_usage enable row level security;   -- sin políticas: solo la función la toca

create or replace function public.claude_take(lim integer, app_lim integer, solo_admins boolean default false) returns integer
language plpgsql security definer set search_path = public as $$
declare used integer; tot integer; d date := (now() at time zone 'America/Los_Angeles')::date;
begin
  if auth.uid() is null then return -1; end if;
  if solo_admins and not exists (select 1 from public.app_admins where user_id = auth.uid()) then return -3; end if;
  select coalesce(sum(n), 0) into tot from public.claude_usage where day = d;
  if tot >= app_lim then return -2; end if;
  insert into public.claude_usage (user_id, day, n) values (auth.uid(), d, 0) on conflict do nothing;
  update public.claude_usage set n = n + 1 where user_id = auth.uid() and day = d and n < lim returning n into used;
  if used is null then return -1; end if;
  return lim - used;
end $$;

revoke all on function public.claude_take(integer, integer, boolean) from public, anon;
grant execute on function public.claude_take(integer, integer, boolean) to authenticated;

-- se borra lo de más de 60 días cada vez que alguien consulta (tabla chica, sin cron)
create or replace function public.claude_usage_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.claude_usage where day < (now() at time zone 'America/Los_Angeles')::date - 60;
  return null;
end $$;
drop trigger if exists claude_usage_cleanup on public.claude_usage;
create trigger claude_usage_cleanup after insert on public.claude_usage
  for each statement execute function public.claude_usage_cleanup();
