# Cuaderno de viajes

Web pública para armar viajes día por día con IA, guardar lo que se hizo, subir fotos y compartir cada viaje con otras personas.

Todo funciona con planes gratuitos:

| Pieza | Servicio | Qué hace |
|---|---|---|
| Web | Vercel (plan Hobby, gratis) | Sirve `public/` tal cual (sin compilar). GitHub Pages queda como copia y redirige a Vercel |
| Cuentas y datos | Supabase | Login, base de datos con permisos por viaje, fotos (Storage) |
| IA | Google Gemini (plan gratis) | Itinerarios, «Pedir cambios», tareas, y «Preguntar» si Claude no está activo |
| IA (opcional, pago por uso) | Claude (Anthropic) | «Preguntar» con búsqueda web, con cupos diarios |
| Mapas | OpenStreetMap | Teselas del mapa |

## Puesta en marcha

1. **Supabase → SQL Editor**: pegar y ejecutar `supabase/schema.sql`.
2. **Supabase → Authentication → Sign In / Providers → Email**: desactivar *Confirm email* (el correo gratuito de Supabase solo manda unos pocos emails por hora).
3. **Cloudflare → Workers & Pages → Create → Pages → Connect to Git**: elegir este repositorio.
   - Framework preset: *None* · Build command: vacío · Build output directory: `public`
   - *Settings → Variables and secrets*: agregar `GEMINI_API_KEY` (tipo *Secret*).
4. **Supabase → Authentication → URL Configuration**: poner la dirección `https://….pages.dev` como *Site URL* (para los emails de recuperar contraseña).

Variables opcionales en Cloudflare: `GEMINI_MODEL` (por defecto `gemini-flash-latest`), `GEMINI_FALLBACK` (`gemini-flash-lite-latest`), `AI_DAILY_LIMIT` (consultas por persona y día, 100).

## Estructura

- `public/index.html`, `public/js/app.js`: la app (la misma del artifact de Claude).
- `public/js/backend.js`: conecta la app con Supabase, Gemini, el dictado del navegador y los mapas.
- `public/js/config.js` y `shared/config.js`: URL y clave pública de Supabase.
- `functions/api/ai.js`: proxy a Gemini con límite diario por usuario.
- `supabase/schema.sql`: tablas, permisos (RLS) y funciones para compartir.

## Emails de invitación (opcional, Brevo gratis)

Para que «Compartir» mande solo el email a quien todavía no tiene cuenta:
1. Crear una cuenta gratis en brevo.com y verificar un remitente (Senders, domains & dedicated IPs → Senders → Add a sender).
2. Crear una clave en SMTP & API → API keys.
3. En Cloudflare → Pages → el proyecto → Settings → Variables and secrets, agregar `BREVO_API_KEY` (secreta) e `INVITE_FROM` (el email remitente verificado). Opcional: `INVITE_DAILY` (máximo por persona y día, 20 por defecto).
4. Volver a desplegar. Sin estas variables, el botón abre el correo de quien comparte con el mensaje listo.

## Panel de administrador

`admin.html` muestra usuarios, actividad, viajes, tipos de actividades, fotos y qué funciones se usan.
Los datos salen de la función `admin_stats()` de Supabase, que solo responde a las cuentas de la tabla `app_admins`
(la página en sí es pública, pero sin esa cuenta no recibe nada).

1. Supabase → SQL Editor: ejecutar `supabase/2026-11-29-panel-admin.sql`.
2. En el mismo editor, darse acceso (una vez, con el email de la cuenta):
   `insert into public.app_admins (user_id) select id from auth.users where lower(email) = lower('SU_EMAIL') on conflict do nothing;`
3. En la app aparece el botón «Panel» arriba, junto a «Cambiar contraseña».
4. Ejecutar `supabase/2026-11-29-admins-dueno.sql`: la primera cuenta administradora pasa a ser **dueño**. Solo el dueño ve la sección «Administradores» del panel y puede dar o quitar acceso (`admin_grant`, `admin_revoke`); los demás administradores solo miran.

La app registra en `app_events` qué se abre y qué se usa (sin contenido de los viajes), con `log_events()`. Se borra solo lo de más de un año.

## Publicar en Vercel

1. vercel.com → Add New → Project → importar este repositorio. Vercel lee `vercel.json` (sin compilar, carpeta `public`). Cada merge a `main` se publica solo.
2. Anotar la dirección (por ejemplo `https://cuaderno-viajes.vercel.app`) y ponerla:
   - en `APP_URL` del primer `<script>` de `public/index.html` y de `public/admin.html`: desde ahí GitHub Pages y Cloudflare redirigen a Vercel;
   - en Supabase → Authentication → URL Configuration: *Site URL* y *Redirect URLs* (`https://….vercel.app/**`);
   - en Supabase → Edge Functions → Secrets: `APP_URL` (para los links de los emails de invitación).

## Claude en «Preguntar» (opcional, pago por uso)

1. Ejecutar `supabase/2026-12-12-claude.sql` en el SQL Editor (cupos de Claude).
2. console.anthropic.com → API keys → crear una clave; en Settings → Limits poner un límite de gasto mensual.
3. Supabase → Edge Functions → Secrets: `ANTHROPIC_API_KEY`. Opcionales: `CLAUDE_MODEL` (por defecto `claude-opus-5-5`; más baratos `claude-sonnet-5-5`, `claude-haiku-5-5`), `CLAUDE_DAILY_LIMIT` (por persona y día, 20), `CLAUDE_APP_LIMIT` (toda la app por día, 100), `CLAUDE_SOLO_ADMINS` (`1` = solo administradores), `CLAUDE_SEARCHES` (búsquedas por pregunta, 3).
4. Volver a desplegar `smooth-worker` con el contenido de `supabase/functions/ai/index.ts`.

Sin la clave, pasado el cupo o si Claude falla, «Preguntar» responde Gemini como antes.
