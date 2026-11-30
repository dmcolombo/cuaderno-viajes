// Función de Supabase (Edge Function) «ai»
// Recibe {prompt, images:[{mime,data}], json, stream} de un usuario con sesión de Supabase,
// descuenta una consulta de su cupo diario y llama a Gemini con la clave guardada en Cloudflare.
//
// Secretos (Supabase → Edge Functions → Secrets):
//   GEMINI_API_KEY   (secreta, obligatoria)  clave de Google AI Studio
//   GEMINI_MODEL     (opcional) modelo principal, por defecto "gemini-flash-latest"
//   GEMINI_FALLBACK  (opcional) modelo de reserva, por defecto "gemini-flash-lite-latest"
//   AI_DAILY_LIMIT   (opcional) consultas por usuario y día, por defecto 100
//   GEMINI_SEARCH_MODEL (opcional) modelo para las consultas con búsqueda, por defecto "gemini-2.5-flash"
// Con {search:true} la consulta usa la búsqueda de Google de Gemini; si esa cuota se agotó, responde sin buscar.
// Datos públicos del proyecto (Supabase los da solos a sus funciones).
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://nhqabidskjqutswucpiy.supabase.co";
const SUPABASE_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable__J2_s6O3YV1HmvHJ8Gc3XA_dKaRMv31";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, apikey, content-type, x-client-info", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-expose-headers": "x-ai-left, x-ai-limit, x-ai-searched, x-ai-ms", vary: "origin" };
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...CORS } });

async function onRequestPost({ request, env }) {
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
  // se consulta el cupo a la vez que se llama a Gemini (para no sumar esperas); se comprueba antes de responder
  const t0 = Date.now();
  const quota = fetch(SUPABASE_URL + "/rest/v1/rpc/ai_take", {
    method: "POST",
    headers: { apikey: SUPABASE_KEY, authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ lim })
  }).then(async q => {
    if (q.status === 401 || q.status === 403) return { err: json(401, { code: "not_granted" }) };
    if (!q.ok) return { err: json(502, { code: "upstream_error", message: "No se pudo verificar el cupo." }) };
    const left = await q.json();
    if (typeof left !== "number" || left < 0) return { err: json(429, { code: "daily_limit", limit: lim }) };
    return { left };
  }).catch(() => ({ err: json(502, { code: "upstream_error", message: "No se pudo verificar el cupo." }) }));
  // sesión inválida o sin cupo: se sabe enseguida y no se llama a Gemini
  const early = await Promise.race([quota, new Promise(r => setTimeout(() => r(null), 400))]);
  if (early && early.err) return early.err;

  const contents = [{ role: "user", parts: [{ text: prompt }, ...images.map(i => ({ inline_data: { mime_type: i.mime, data: i.data } }))] }];
  // Gemini 2.5 «piensa» antes de responder y eso tarda varios segundos: para charlar no piensa, para cambios piensa poco
  const think = m => /2\.5-flash/.test(m) ? { thinkingConfig: { thinkingBudget: body.json ? 1024 : 0 } } : {};
  const mk = (m, search) => ({
    contents,
    generationConfig: Object.assign({ temperature: 0.7, maxOutputTokens: 32768 }, think(m), body.json && !search ? { responseMimeType: "application/json" } : {}),
    ...(search ? { tools: [{ google_search: {} }] } : {})
  });
  const models = [env.GEMINI_MODEL || "gemini-flash-latest", env.GEMINI_FALLBACK || "gemini-flash-lite-latest"];
  // primero con búsqueda (si se pidió); si falla por cupo o por no admitirla, sin búsqueda
  const plan = [];
  // La búsqueda de Google gratis solo existe en Gemini 2.5 (500 consultas por día, compartidas entre Flash y Flash-Lite);
  // en Gemini 3 no está en el plan gratuito. Por eso las consultas con búsqueda van a 2.5 y, si se agota, sin búsqueda.
  // Para charlar (texto que va apareciendo) todo va primero a 2.5 Flash-Lite sin «pensar», que empieza a escribir en pocos
  // segundos; los modelos «latest» (Gemini 3) piensan antes de responder y quedan como última reserva.
  if (body.stream) {
    if (body.search) plan.push(["gemini-2.5-flash-lite", true], ["gemini-2.5-flash", true]);
    plan.push(["gemini-2.5-flash-lite", false], ...models.map(m => [m, false]));
  } else {
    if (body.search) plan.push([env.GEMINI_SEARCH_MODEL || "gemini-2.5-flash", true], ["gemini-2.5-flash-lite", true]);
    for (const m of models) plan.push([m, false]);
  }
  // Tiempo máximo para que Gemini empiece a responder en cada intento: si se cuelga, se pasa al siguiente
  // en vez de dejar a la persona esperando hasta que se corte la conexión.
  const deadline = t0 + (body.stream ? 55000 : 110000);
  const wait = search => body.stream ? (search ? 20000 : 15000) : (search ? 45000 : 60000);
  let res = null, lastStatus = 0, lastText = "", searched = false;
  outer: for (const [m, search] of plan) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - Date.now();
      if (left < 3000) break outer;
      const url = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(m) + ":" + (body.stream ? "streamGenerateContent?alt=sse" : "generateContent");
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), Math.min(wait(search), left));
      try {
        res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY }, body: JSON.stringify(mk(m, search)), signal: ctl.signal });
      } catch (e) {
        // se agotó el tiempo o falló la red: probar el siguiente modelo
        res = null; lastStatus = 504; lastText = ctl.signal.aborted ? "tardó demasiado (" + m + ")" : String(e && e.message || e).slice(0, 200);
        console.warn("Gemini", m, search ? "con búsqueda" : "", lastText);
        clearTimeout(tm); break;
      }
      clearTimeout(tm);
      if (res.ok) break;
      lastStatus = res.status; lastText = (await res.text().catch(() => "")).slice(0, 400); res = null;
      console.warn("Gemini", m, search ? "con búsqueda" : "", lastStatus, lastText.slice(0, 200));
      if ((lastStatus === 503 || lastStatus === 500) && attempt === 0) { await new Promise(r => setTimeout(r, 800)); continue; }
      break; // 429, 404, 400: probar sin búsqueda o con el modelo de reserva
    }
    if (res) { searched = search; break; }
  }
  const qr = await quota;
  if (qr.err) { try { if (res) res.body.cancel(); } catch (e) {} return qr.err; }
  const left = qr.left, tg = Date.now() - t0;
  if (!res) {
    if (lastStatus === 429) return json(429, { code: "rate_limited", left, limit: lim, message: "Gemini está al límite de consultas por minuto o por día." });
    if (lastStatus === 400 && /image|inline/i.test(lastText)) return json(400, { code: "image_rejected" });
    if (lastStatus === 504) return json(504, { code: "timeout", left, limit: lim, message: "Gemini tardó demasiado en responder." });
    return json(502, { code: "upstream_error", message: "Gemini respondió " + lastStatus + ": " + lastText });
  }

  // fuentes de la búsqueda (solo en texto libre: en JSON romperían el formato)
  const srcs = new Map();
  const grab = j => { const c = j.candidates && j.candidates[0]; const g = c && c.groundingMetadata; ((g && g.groundingChunks) || []).forEach(x => { if (x.web && x.web.uri && srcs.size < 5) srcs.set(x.web.uri, (x.web.title || "").trim()); }); };
  const srcText = () => srcs.size && !body.json ? "\n\nFuentes: " + [...srcs.values()].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(" · ") : "";
  const pick = j => ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).filter(p => !p.thought).map(p => p.text || "").join("");
  if (!body.stream) {
    const j = await res.json(); grab(j);
    return json(200, { text: pick(j) + srcText(), left, limit: lim, searched });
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
          try { const j = JSON.parse(line.slice(5)); grab(j); const t = pick(j); if (t) await w.write(enc.encode(t)); } catch (e) {}
        }
      }
      const st = srcText(); if (st) await w.write(enc.encode(st));
    } catch (e) {}
    try { await w.close(); } catch (e) {}
  })();
  return new Response(readable, { headers: { ...CORS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-ai-left": String(left), "x-ai-limit": String(lim), "x-ai-searched": searched ? "1" : "0", "x-ai-ms": String(tg) } });
}

// cupo diario configurado (para mostrarlo en la app)
const onRequestGet = ({ env }) => json(200, { limit: Math.max(1, parseInt(env.AI_DAILY_LIMIT || "100", 10) || 100), search: !!env.GEMINI_API_KEY });

// copia de respaldo en GitHub Pages: permiso del navegador para llamar acá
const onRequestOptions = () => new Response(null, { status: 204, headers: CORS });

const onRequest = () => json(405, { code: "method_not_allowed" });

// arranque de la función
Deno.serve(async (req) => {
  const env = Deno.env.toObject();
  if (req.method === "OPTIONS") return onRequestOptions();
  if (req.method === "POST") {
    // cualquier error inesperado vuelve con CORS: si no, el navegador solo ve «sin conexión con la IA»
    try { return await onRequestPost({ request: req, env }); }
    catch (e) { console.error("ai:", e); return json(502, { code: "upstream_error", message: "Error en la función: " + String(e && e.message || e).slice(0, 200) }); }
  }
  if (req.method === "GET") return onRequestGet({ env });
  return onRequest();
});
