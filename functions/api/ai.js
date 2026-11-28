// Cloudflare Pages Function: POST /api/ai
// Recibe {prompt, images:[{mime,data}], json, stream} de un usuario con sesión de Supabase,
// descuenta una consulta de su cupo diario y llama a Gemini con la clave guardada en Cloudflare.
//
// Variables (Cloudflare → Pages → el proyecto → Settings → Variables and secrets):
//   GEMINI_API_KEY   (secreta, obligatoria)  clave de Google AI Studio
//   GEMINI_MODEL     (opcional) modelo principal, por defecto "gemini-flash-latest"
//   GEMINI_FALLBACK  (opcional) modelo de reserva, por defecto "gemini-flash-lite-latest"
//   AI_DAILY_LIMIT   (opcional) consultas por usuario y día, por defecto 100
import { SUPABASE_URL, SUPABASE_KEY } from "../../shared/config.js";

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });

export async function onRequestPost({ request, env }) {
  if (!env.GEMINI_API_KEY) return json(503, { code: "capability_disabled", message: "Falta GEMINI_API_KEY en Cloudflare." });
  const auth = request.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/.test(auth)) return json(401, { code: "not_granted" });

  let body;
  try { body = await request.json(); } catch (e) { return json(400, { code: "bad_request" }); }
  const prompt = String(body.prompt || "").slice(0, 200000);
  if (!prompt) return json(400, { code: "bad_request" });
  const images = Array.isArray(body.images) ? body.images.slice(0, 8).filter(i => i && /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/.test(i.mime) && typeof i.data === "string") : [];

  // cupo diario por usuario (también valida la sesión)
  const lim = Math.max(1, parseInt(env.AI_DAILY_LIMIT || "100", 10) || 100);
  const q = await fetch(SUPABASE_URL + "/rest/v1/rpc/ai_take", {
    method: "POST",
    headers: { apikey: SUPABASE_KEY, authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ lim })
  });
  if (q.status === 401 || q.status === 403) return json(401, { code: "not_granted" });
  if (!q.ok) return json(502, { code: "upstream_error", message: "No se pudo verificar el cupo." });
  const left = await q.json();
  if (typeof left !== "number" || left < 0) return json(429, { code: "daily_limit", limit: lim });

  const payload = {
    contents: [{ role: "user", parts: [{ text: prompt }, ...images.map(i => ({ inline_data: { mime_type: i.mime, data: i.data } }))] }],
    generationConfig: Object.assign({ temperature: 0.7, maxOutputTokens: 32768 }, body.json ? { responseMimeType: "application/json" } : {})
  };
  const models = [env.GEMINI_MODEL || "gemini-flash-latest", env.GEMINI_FALLBACK || "gemini-flash-lite-latest"];
  let res = null, lastStatus = 0, lastText = "";
  for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const url = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(m) + ":" + (body.stream ? "streamGenerateContent?alt=sse" : "generateContent");
      res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY }, body: JSON.stringify(payload) });
      if (res.ok) break;
      lastStatus = res.status; lastText = (await res.text()).slice(0, 400); res = null;
      if (lastStatus === 503 || lastStatus === 500) { await new Promise(r => setTimeout(r, 1500)); continue; }
      break; // 429, 404, 400: probar con el modelo de reserva
    }
    if (res) break;
  }
  if (!res) {
    if (lastStatus === 429) return json(429, { code: "rate_limited", message: "Gemini está al límite de consultas por minuto o por día." });
    if (lastStatus === 400 && /image|inline/i.test(lastText)) return json(400, { code: "image_rejected" });
    return json(502, { code: "upstream_error", message: "Gemini respondió " + lastStatus + ": " + lastText });
  }

  const pick = j => ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).filter(p => !p.thought).map(p => p.text || "").join("");
  if (!body.stream) {
    const j = await res.json();
    return json(200, { text: pick(j), left });
  }
  // streaming: paso de SSE de Gemini a texto plano
  const { readable, writable } = new TransformStream();
  (async () => {
    const w = writable.getWriter(), enc = new TextEncoder(), dec = new TextDecoder();
    const rd = res.body.getReader(); let buf = "";
    try {
      for (;;) {
        const { done, value } = await rd.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          try { const t = pick(JSON.parse(line.slice(5))); if (t) await w.write(enc.encode(t)); } catch (e) {}
        }
      }
    } catch (e) {}
    try { await w.close(); } catch (e) {}
  })();
  return new Response(readable, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-ai-left": String(left) } });
}

export const onRequest = () => json(405, { code: "method_not_allowed" });
