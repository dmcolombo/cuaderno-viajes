// Función de Supabase (Edge Function) «invite»  {trip, email}
// Manda el email de invitación a alguien que todavía no tiene cuenta, con Brevo (plan gratuito: 300 por día).
// Solo el dueño del viaje, solo a invitaciones pendientes y con un máximo diario por persona (invite_take en Supabase).
//
// Secretos (Supabase → Edge Functions → Secrets):
//   BREVO_API_KEY   (secreta)  clave de API de Brevo
//   INVITE_FROM     email remitente verificado en Brevo
//   INVITE_DAILY    (opcional) emails por persona y día, por defecto 20
// Datos públicos del proyecto (Supabase los da solos a sus funciones).
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://nhqabidskjqutswucpiy.supabase.co";
const SUPABASE_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable__J2_s6O3YV1HmvHJ8Gc3XA_dKaRMv31";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, apikey, content-type, x-client-info", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-expose-headers": "x-ai-left, x-ai-limit, x-ai-searched", vary: "origin" };
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...CORS } });
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function onRequestPost({ request, env }) {
  if (!env.BREVO_API_KEY || !env.INVITE_FROM) return json(503, { code: "not_configured" });
  const auth = request.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/.test(auth)) return json(401, { code: "not_granted" });
  let body; try { body = await request.json(); } catch (e) { return json(400, { code: "bad_request" }); }
  const trip = String(body.trip || ""), email = String(body.email || "").trim().toLowerCase();
  if (!/^[a-z0-9]+$/.test(trip) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(400, { code: "bad_request" });

  const lim = Math.max(1, parseInt(env.INVITE_DAILY || "20", 10) || 20);
  const q = await fetch(SUPABASE_URL + "/rest/v1/rpc/invite_take", {
    method: "POST", headers: { apikey: SUPABASE_KEY, authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ t: trip, mail: email, lim })
  });
  if (q.status === 401 || q.status === 403) return json(401, { code: "not_granted" });
  if (!q.ok) return json(502, { code: "upstream_error" });
  const info = await q.json();
  if (!info || info.error) return json(info && info.error === "limite" ? 429 : 403, { code: (info && info.error) || "denied", limit: lim });

  const origin = Deno.env.get("APP_URL") || "https://dmcolombo.github.io/cuaderno-viajes";
  const link = origin.replace(/\/$/, "") + "/?invita=" + encodeURIComponent(email) + "#" + trip;
  const who = info.from_name || "Alguien", dest = info.destination || "un viaje";
  const subject = who + " te invitó a «" + dest + "» en el Cuaderno de viajes";
  const text = "¡Hola!\n\n" + who + " te invitó a su viaje «" + dest + "» en el Cuaderno de viajes: el itinerario día por día, los mapas, las fotos y las tareas.\n\n" +
    "Creá tu cuenta gratis con este mismo email (" + email + ") en este enlace:\n" + link + "\n\nApenas entres, el viaje ya va a estar en tu lista.";
  const html = '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:16px;line-height:1.5;color:#1b2a33;max-width:520px">' +
    "<p>¡Hola!</p><p><b>" + esc(who) + "</b> te invitó a su viaje <b>«" + esc(dest) + "»</b> en el Cuaderno de viajes: el itinerario día por día, los mapas, las fotos y las tareas.</p>" +
    '<p><a href="' + esc(link) + '" style="display:inline-block;background:#1b2a33;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">Crear mi cuenta y ver el viaje</a></p>' +
    "<p>Registrate con este mismo email (<b>" + esc(email) + "</b>). Apenas entres, el viaje ya va a estar en tu lista.</p>" +
    '<p style="color:#6b7b84;font-size:13px">Si no esperabas esta invitación, ignorá este mensaje.</p></div>';

  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { name: who + " (Cuaderno de viajes)", email: env.INVITE_FROM },
      to: [{ email }],
      ...(info.from_email ? { replyTo: { email: info.from_email, name: who } } : {}),
      subject, textContent: text, htmlContent: html
    })
  });
  if (!r.ok) return json(502, { code: "send_failed", status: r.status });
  return json(200, { ok: true });
}

// copia de respaldo en GitHub Pages: permiso del navegador para llamar acá
const onRequestOptions = () => new Response(null, { status: 204, headers: CORS });

const onRequest = () => json(405, { code: "method_not_allowed" });

// arranque de la función
Deno.serve(async (req) => {
  const env = Deno.env.toObject();
  if (req.method === "OPTIONS") return onRequestOptions();
  if (req.method === "POST") return onRequestPost({ request: req, env });
  if (req.method === "GET") return onRequest();
  return onRequest();
});
