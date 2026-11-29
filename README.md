# Cuaderno de viajes

Web pública para armar viajes día por día con IA, guardar lo que se hizo, subir fotos y compartir cada viaje con otras personas.

Todo funciona con planes gratuitos:

| Pieza | Servicio | Qué hace |
|---|---|---|
| Web | Cloudflare Pages | Sirve `public/` y la función `functions/api/ai.js` |
| Cuentas y datos | Supabase | Login, base de datos con permisos por viaje, fotos (Storage) |
| IA | Google Gemini (plan gratis) | Itinerarios, «Preguntar», «Pedir cambios», tareas |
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
