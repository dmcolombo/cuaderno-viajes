/* =====================================================================
   Cuaderno de viajes · capa de servicios para la web pública
   Reemplaza lo que daba Claude (window.claude.use) por servicios gratuitos:
   - db, user  → Supabase (Postgres con permisos por viaje + cambios en vivo)
   - assets    → Supabase Storage
   - sample    → /api/ai (función de Cloudflare que llama a Gemini, con límite diario)
   - dictation → reconocimiento de voz del navegador
   - downloads → descarga normal del navegador
   ===================================================================== */
(function(){
"use strict";
const CFG = window.CUADERNO_CONFIG || {};
// capturar antes de que supabase limpie la URL
const RECOVERY = /type=recovery/.test(location.hash);
const LINKERR = /error_code=([a-z_]+)/.exec(location.hash);
// enlace público de solo lectura: ?ver=<clave>
const PUBTOK = (/[?&]ver=([a-f0-9]{32,64})\b/.exec(location.search) || [])[1] || "";
// Registro de por qué se cierra la sesión: se guardan las respuestas fallidas de /auth/v1/token (últimas 10)
const AUTHLOG = "cv-authlog";
function authLog(entry){ try{ const a = JSON.parse(localStorage.getItem(AUTHLOG) || "[]"); a.push(Object.assign({t:new Date().toISOString(), vis:document.visibilityState, on:navigator.onLine}, entry)); localStorage.setItem(AUTHLOG, JSON.stringify(a.slice(-10))); }catch(e){} }
function lastAuthFail(){ try{ const a = JSON.parse(localStorage.getItem(AUTHLOG) || "[]"); return a[a.length - 1] || null; }catch(e){ return null; } }
const authFetch = async (url, opt) => {
  const isTok = /\/auth\/v1\/token\?grant_type=refresh_token/.test(String(url));
  try{
    const r = await fetch(url, opt);
    if(isTok && !r.ok){ let code = ""; try{ const j = await r.clone().json(); code = j.error_code || j.code || j.error || j.msg || ""; }catch(e){} authLog({st:r.status, code:String(code)}); }
    return r;
  }catch(e){ if(isTok) authLog({st:0, code:"red: " + (e && e.message || e)}); throw e; }
};
const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}, global:{fetch:authFetch}});
let ME = null;            // {id,email,name}
const ROLES = {};         // tripId -> owner | editor | viewer
const qs = s => document.querySelector(s);
const escH = t => { const d=document.createElement("div"); d.textContent = t==null?"":String(t); return d.innerHTML; };
const err = (code, extra) => Object.assign({code}, extra||{});

/* ---------------------------------------------------------------
   Registro de uso (para el panel de administrador): qué se abre y qué se usa, sin contenido.
   Se junta en tandas y se manda con log_events cada 15 s. Si falla, se pierde sin molestar.
   --------------------------------------------------------------- */
const TRACK = (() => {
  let q = [], timer = 0, on = false;
  const seen = new Map();   // mismo evento repetido en 5 minutos: se cuenta una vez
  function send(){
    timer = 0; if(!on || !q.length) return;
    const evs = q.splice(0, 60);
    sb.rpc("log_events", {evs}).then(() => {}, () => {});
    if(q.length) timer = setTimeout(send, 2000);
  }
  function track(ev, trip, meta){
    if(PUBTOK) return;
    const k = ev + "|" + (trip || "") + "|" + JSON.stringify(meta || {});
    const now = Date.now();
    if(seen.has(k) && now - seen.get(k) < 300000) return;
    seen.set(k, now);
    q.push({ev, trip: trip || null, meta: meta || {}, t: now});
    if(on && !timer) timer = setTimeout(send, 15000);
  }
  function start(){ on = true; if(q.length && !timer) timer = setTimeout(send, 3000); }
  addEventListener("visibilitychange", () => { if(document.hidden && on){ clearTimeout(timer); send(); } });
  return {track, start};
})();
function device(){
  const ua = navigator.userAgent || "";
  const os = /iPhone|iPod/.test(ua) ? "iPhone" : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "iPad" : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android" : "Tablet Android") : /Windows/.test(ua) ? "Windows" : /Macintosh/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Otro";
  const app = (matchMedia("(display-mode: standalone)").matches || navigator.standalone) ? " (app)" : "";
  return os + app;
}
const COLNAME = {estado:"marcar", extras:"agregar_lugar", orden:"reordenar", fotos:"fotos", notas:"notas", tareas:"tareas", reservas:"reservas", chat:"pedir_cambios", preguntas:"preguntar", food:"que_comer", days:"itinerario", tramos:"tramos", mapa:"mapa"};

/* ---------------------------------------------------------------
   Base de datos con la misma interfaz que la de Claude:
   STORE.doc("trips/x").get/set/update/delete/onSnapshot, STORE.collection("trips/x/days").get/onSnapshot
   --------------------------------------------------------------- */
const DB = (() => {
  const cache = new Map();          // ruta -> datos
  const tripLoad = new Map();       // viaje -> promesa de carga completa
  let homeLoad = null;
  const subs = new Set();
  const parentOf = p => p.split("/").slice(0,-1).join("/");
  const tripOf = p => p.split("/")[1] || "";
  const clone = d => d==null ? d : JSON.parse(JSON.stringify(d));
  const snapDoc = p => ({id:p.split("/").pop(), exists:cache.has(p), data:()=>clone(cache.get(p)), metadata:{fromCache:false,hasPendingWrites:false}});
  const snapCol = c => { const docs=[...cache.keys()].filter(p=>parentOf(p)===c).sort().map(snapDoc); return {docs,size:docs.length,empty:!docs.length,docChanges:()=>[],metadata:{}}; };
  let pend = new Set(), timer = 0;
  // los avisos se juntan en un cuadro para no redibujar 20 veces seguidas
  const notify = p => { pend.add(p); if(!timer) timer = setTimeout(flush, 0); };
  function flush(){
    timer = 0; const ps = [...pend]; pend = new Set();
    const cols = new Set(ps.map(parentOf));
    subs.forEach(s => { try{ if(s.doc ? ps.includes(s.p) : cols.has(s.p)) s.cb(s.doc ? snapDoc(s.p) : snapCol(s.p)); }catch(e){ console.error(e); } });
  }
  async function fetchAll(q){
    const out = []; const N = 1000;
    for(let from=0;;from+=N){
      const {data, error} = await q().range(from, from+N-1);
      if(error) throw err("unavailable", {message:error.message});
      out.push(...data); if(data.length < N) break;
    }
    return out;
  }
  function loadHome(){
    if(!homeLoad) homeLoad = Promise.all([
      fetchAll(()=>sb.from("docs").select("path,data").eq("parent","trips").order("path")),
      refreshRoles()
    ]).then(([rows])=>{ rows.forEach(r=>cache.set(r.path, r.data)); }).catch(e=>{ homeLoad=null; throw e; });
    return homeLoad;
  }
  function loadTrip(t){
    if(!tripLoad.has(t)) tripLoad.set(t, fetchAll(()=>sb.from("docs").select("path,data").eq("trip_id",t).order("path"))
      .then(rows=>{ rows.forEach(r=>cache.set(r.path, r.data)); }).catch(e=>{ tripLoad.delete(t); throw e; }));
    return tripLoad.get(t);
  }
  const ensure = c => c === "trips" ? loadHome() : loadTrip(tripOf(c));
  // cambios en vivo de otros dispositivos y personas
  function live(){
    sb.channel("docs-live")
      .on("postgres_changes", {event:"*", schema:"public", table:"docs"}, ev => {
        if(ev.eventType === "DELETE"){ const p = ev.old && ev.old.path; if(p && cache.has(p)){ cache.delete(p); notify(p); } return; }
        const r = ev.new; if(!r || !r.path) return;
        if(r.parent !== "trips" && !tripLoad.has(r.trip_id)) return;
        if(JSON.stringify(cache.get(r.path)) === JSON.stringify(r.data)) return;
        cache.set(r.path, r.data); notify(r.path);
      })
      .on("postgres_changes", {event:"*", schema:"public", table:"trip_members"}, async () => {
        // me sumaron o me quitaron de un viaje: recargo la lista
        await refreshRoles();
        const rows = await fetchAll(()=>sb.from("docs").select("path,data").eq("parent","trips").order("path")).catch(()=>null);
        if(!rows) return;
        const have = new Set(rows.map(r=>r.path));
        [...cache.keys()].filter(p=>parentOf(p)==="trips"&&!have.has(p)).forEach(p=>{cache.delete(p);notify(p);});
        rows.forEach(r=>{ if(JSON.stringify(cache.get(r.path))!==JSON.stringify(r.data)){cache.set(r.path,r.data);notify(r.path);} });
      })
      .subscribe();
  }
  const dbErr = e => (e && (e.code === "42501" || /row-level security|permission/i.test(e.message||""))) ? err("permission_denied") : err("unavailable", {message:e&&e.message});
  async function write(p, d){
    if(PUBTOK) throw err("permission_denied");
    const prev = cache.has(p) ? cache.get(p) : undefined;
    cache.set(p, clone(d)); notify(p);
    // Viaje nuevo: la ficha principal se crea con un INSERT simple. Con «upsert» (INSERT … ON CONFLICT DO UPDATE)
    // Postgres exige además poder leer la fila, y el permiso de lectura (ser dueño) se crea justo después de insertarla.
    let error;
    if(p === "trips/"+tripOf(p) && !ROLES[tripOf(p)]){
      ({error} = await sb.from("docs").insert({path:p, data:d}));
      if(error && error.code === "23505") ({error} = await sb.from("docs").upsert({path:p, data:d}, {onConflict:"path"}));
    } else ({error} = await sb.from("docs").upsert({path:p, data:d}, {onConflict:"path"}));
    if(error){ if(prev===undefined) cache.delete(p); else cache.set(p, prev); notify(p); throw dbErr(error); }
    const seg = p.split("/");
    if(seg.length === 2){ if(!ROLES[tripOf(p)]) TRACK.track("crear_viaje", tripOf(p)); }
    else if(seg[2] === "estado") TRACK.track("guardar", tripOf(p), {col: d && d.done ? "marcar_hecha" : d && d.rating ? "calificar" : "marcar"});
    else if(seg[2] !== "tareas" || seg[3] !== "_auto") TRACK.track("guardar", tripOf(p), {col: COLNAME[seg[2]] || seg[2]});
    if(p === "trips/"+tripOf(p) && !ROLES[tripOf(p)]) ROLES[tripOf(p)] = "owner";
  }
  const docRef = p => ({
    id: p.split("/").pop(), path: p,
    get: async () => {
      if(!cache.has(p)){
        await ensure(parentOf(p)).catch(()=>{});
        if(!cache.has(p) && !tripLoad.has(tripOf(p))){
          const {data} = await sb.from("docs").select("data").eq("path", p).maybeSingle();
          if(data) cache.set(p, data.data);
        }
      }
      return snapDoc(p);
    },
    set: async d => write(p, JSON.parse(JSON.stringify(d))),
    update: async d => { if(!cache.has(p)) await docRef(p).get(); if(!cache.has(p)) throw err("invalid_argument"); return write(p, Object.assign({}, cache.get(p), JSON.parse(JSON.stringify(d)))); },
    delete: async () => {
      if(PUBTOK) throw err("permission_denied");
      const prev = cache.get(p); const had = cache.has(p);
      cache.delete(p); notify(p);
      const {error} = await sb.from("docs").delete().eq("path", p);
      if(error){ if(had){cache.set(p, prev); notify(p);} throw dbErr(error); }
    },
    onSnapshot: (cb, onErr) => { const s={p,doc:true,cb}; subs.add(s); ensure(parentOf(p)).then(()=>cb(snapDoc(p)), e=>onErr&&onErr(e)); return ()=>subs.delete(s); },
    collection: c => colRef(p+"/"+c)
  });
  const colRef = c => ({
    path: c,
    doc: id => docRef(c+"/"+(id || Math.random().toString(36).slice(2))),
    get: async () => { await ensure(c); return snapCol(c); },
    onSnapshot: (cb, onErr) => { const s={p:c,doc:false,cb}; subs.add(s); ensure(c).then(()=>cb(snapCol(c)), e=>onErr&&onErr(e)); return ()=>subs.delete(s); }
  });
  /* modo enlace público: todo llega por public_trip(clave) */
  const PUBSKIP = /^trips\/[a-z0-9]+\/(chat|preguntas)\//;
  let pubAt = null, pubTrip = "", pubBusy = null, pubAgain = false;
  async function pubSync(full){
    if(pubBusy){ pubAgain = true; return pubBusy; }
    pubBusy = (async () => {
      const {data, error} = await sb.rpc("public_trip", {tok: PUBTOK, since: full ? null : pubAt});
      if(error) throw err("unavailable", {message: error.message});
      if(!data) throw err("not_found");
      pubTrip = data.trip;
      (data.people || []).forEach(x => { if(x.id) NAMES[x.id] = x.name || ""; });
      const seen = new Set();
      (data.docs || []).forEach(x => { seen.add(x.path); if(JSON.stringify(cache.get(x.path)) !== JSON.stringify(x.data)){ cache.set(x.path, x.data); notify(x.path); } });
      if(full) [...cache.keys()].filter(k => !seen.has(k)).forEach(k => { cache.delete(k); notify(k); });
      pubAt = data.at || pubAt;
      const mine = [...cache.keys()].filter(k => tripOf(k) === pubTrip && !PUBSKIP.test(k)).length;
      if(!full && mine !== data.n){ pubBusy = null; return pubSync(true); }
      return data;
    })();
    try{ return await pubBusy; } finally { pubBusy = null; if(pubAgain){ pubAgain = false; setTimeout(() => pubSync(false).catch(()=>{}), 300); } }
  }
  async function pubStart(){
    const d = await pubSync(true);
    homeLoad = Promise.resolve(); tripLoad.set(pubTrip, Promise.resolve());
    let t = 0; const soon = () => { clearTimeout(t); t = setTimeout(() => pubSync(false).catch(()=>{}), 250); };
    sb.channel("pub-" + PUBTOK).on("broadcast", {event: "doc"}, soon).subscribe();
    setInterval(() => { if(!document.hidden) pubSync(false).catch(()=>{}); }, 20000);
    document.addEventListener("visibilitychange", () => { if(!document.hidden) soon(); });
    return d;
  }
  return {doc:docRef, collection:colRef, live, cache, local:false, pubStart};
})();

async function refreshRoles(){
  const {data, error} = await sb.rpc("my_roles");
  if(error) return;
  Object.keys(ROLES).forEach(k=>delete ROLES[k]);
  (data||[]).forEach(r=>{ ROLES[r.trip_id] = r.role; });
}

/* ---------------- fotos y adjuntos ---------------- */
const BUCKET = "files";
const EXT = {"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif","application/pdf":"pdf","text/plain":"txt","text/html":"html","text/csv":"csv"};
const ASSETS = {
  upload: async (blob, o) => {
    o = o || {};
    const t = o.trip || (typeof T !== "undefined" && T && T.id) || "";
    if(!/^[a-z0-9]+$/.test(t)) throw err("not_granted");
    if(ROLES[t] === "viewer") throw err("not_granted");
    const type = o.type || blob.type || "application/octet-stream";
    const name = t + "/" + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)+Math.random().toString(36).slice(2)) + "." + (EXT[type] || "bin");
    const {error} = await sb.storage.from(BUCKET).upload(name, blob, {contentType:type, cacheControl:"31536000", upsert:false});
    if(error){ const m = (error.message||"").toLowerCase(); throw err(m.includes("exceeded")||m.includes("quota")?"quota_or_state":m.includes("security")?"not_granted":"upstream_error"); }
    TRACK.track("subir", t, {kind: /^image\//.test(type) ? "foto" : "archivo"});
    return {id:name};
  },
  delete: async id => { const {error} = await sb.storage.from(BUCKET).remove([id]); if(error) throw err("not_uploader"); },
  list: async () => ({usage:null})
};
function fileURL(id){
  if(!id) return "";
  if(/^https?:/.test(id)) return id;
  return CFG.supabaseUrl.replace(/\/$/,"") + "/storage/v1/object/public/" + BUCKET + "/" + String(id).split("/").map(encodeURIComponent).join("/");
}

/* ---------------- IA (Gemini a través de /api/ai) ---------------- */
let LAST_LIMIT = null, LAST_LEFT = null, LAST_AI_ERR = "";
// el cupo se renueva a la medianoche del Pacífico (como el de Gemini): hora local de ese momento
function resetTime(){
  const now = new Date(), la = new Date(now.toLocaleString("en-US", {timeZone:"America/Los_Angeles"}));
  const next = new Date(now.getTime() + ((24*3600e3) - ((la.getHours()*3600 + la.getMinutes()*60 + la.getSeconds())*1000)));
  return next.toLocaleTimeString("es-ES", {hour:"2-digit", minute:"2-digit"});
}
function dailyMsg(){ return "Llegaron a su límite de " + (LAST_LIMIT || "") + " consultas a la IA por hoy. Se renueva a las " + resetTime() + " (su hora). Mientras tanto pueden seguir usando todo lo demás."; }
function busyMsg(){ return "La IA de la app está saturada: el plan gratuito de Gemini lo comparten todos los usuarios y tiene un cupo por minuto y por día. Prueben en un par de minutos. Si sigue igual, el cupo se renueva a las " + resetTime() + " (su hora)."; }
function aiErr(code){ return code === "daily_limit" ? dailyMsg() : code === "rate_limited" ? busyMsg() : code === "timeout" ? "La IA tardó demasiado en responder. Vuelvan a preguntar en un momento." : ""; }
function quotaText(){
  if(LAST_LIMIT == null) return "";
  const left = LAST_LEFT == null ? LAST_LIMIT : Math.max(0, LAST_LEFT);
  return left <= 0 ? "No les quedan consultas a la IA por hoy. Se renuevan a las " + resetTime() + "."
    : "Les quedan " + left + " de " + LAST_LIMIT + " consultas a la IA por hoy (se renuevan a las " + resetTime() + ").";
}
function showQuota(){ const t = quotaText(); document.querySelectorAll(".aiq").forEach(el => { el.textContent = t; el.classList.toggle("warn", LAST_LEFT != null && LAST_LEFT <= 0); }); }
let quotaLoaded = null;
function loadQuota(){
  if(PUBTOK || !ME) return Promise.resolve();
  if(!quotaLoaded) quotaLoaded = (async () => {
    try{
      const g = await fetch(CFG.aiUrl || "/api/ai", {method:"GET", headers:{apikey: CFG.supabaseKey}}); const j = await g.json(); if(j && j.limit) LAST_LIMIT = j.limit;
      const day = new Date().toLocaleDateString("en-CA", {timeZone:"America/Los_Angeles"});
      const {data} = await sb.from("ai_usage").select("n").eq("day", day).eq("user_id", ME.id).maybeSingle();
      if(LAST_LIMIT != null) LAST_LEFT = LAST_LIMIT - ((data && data.n) || 0);
    }catch(e){ quotaLoaded = null; }
  })();
  return quotaLoaded.then(showQuota);
}
const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.onerror = rej; r.readAsDataURL(blob); });
async function aiFetch(body, signal){
  const {data} = await sb.auth.getSession();
  const tok = data && data.session && data.session.access_token;
  if(!tok) throw err("not_granted");
  let res;
  // un reintento si el servidor o la red fallan enseguida; si falló después de mucho esperar, no se repite
  // (sería duplicar la espera). Y un tope: si la IA no empieza a responder en 75 s, se corta con un aviso claro.
  for(let i = 0; i < 2; i++){
    const ctl = new AbortController(), t1 = Date.now(); let late = false;
    const stop = () => ctl.abort(); if(signal){ if(signal.aborted) throw err("cancelled"); signal.addEventListener("abort", stop, {once:true}); }
    const tm = setTimeout(() => { late = true; ctl.abort(); }, 75000);
    try{
      res = await fetch(CFG.aiUrl || "/api/ai", {method:"POST", headers:{"content-type":"application/json", apikey: CFG.supabaseKey, authorization:"Bearer "+tok}, body:JSON.stringify(body), signal: ctl.signal});
    }catch(e){
      if(late){ LAST_AI_ERR = "la IA tardó demasiado"; throw err("timeout"); }
      if(e && e.name === "AbortError") throw err("cancelled");
      const slow = Date.now() - t1 > 8000;
      LAST_AI_ERR = slow ? "se cortó la conexión con la IA después de " + Math.round((Date.now() - t1) / 1000) + " s" : "sin conexión con la IA"; console.warn("IA:", e);
      if(i || slow || (typeof navigator !== "undefined" && navigator.onLine === false)) throw err("upstream_error"); await new Promise(r => setTimeout(r, 1000)); continue;
    }finally{ clearTimeout(tm); if(signal) signal.removeEventListener("abort", stop); }
    if(res.ok || i || ![500, 502, 503, 504, 546].includes(res.status) || Date.now() - t1 > 8000) break;
    console.warn("IA: HTTP", res.status, await res.clone().text().catch(()=>""));
    await new Promise(r => setTimeout(r, 1500));
  }
  const hl = res.headers.get("x-ai-limit"), hr = res.headers.get("x-ai-left");
  if(res.headers.get("x-ai-ms")) console.info("IA:", res.headers.get("x-ai-model") || "Gemini", "empezó a responder en", res.headers.get("x-ai-ms"), "ms", res.headers.get("x-ai-searched") === "1" ? "(con búsqueda)" : "");
  if(hl) LAST_LIMIT = +hl; if(hr != null && hr !== "") LAST_LEFT = +hr;
  if(!res.ok){
    let j = {}; try{ j = await res.json(); }catch(e){}
    LAST_AI_ERR = "error " + res.status + (j.code ? " " + j.code : "") + (j.message ? ": " + String(j.message).slice(0, 160) : "");
    console.warn("IA:", LAST_AI_ERR);
    if(j.limit) LAST_LIMIT = j.limit;
    if(j.code === "daily_limit") LAST_LEFT = 0; else if(typeof j.left === "number") LAST_LEFT = j.left;
    showQuota();
    const code = j.code || (res.status === 429 ? "rate_limited" : res.status === 401 ? "not_granted" : "upstream_error");
    if(code === "daily_limit") toastMsg(dailyMsg());
    throw err(code, {message:j.message});
  }
  return res;
}
async function packImages(images){
  const out = [];
  for(const im of (images||[]).slice(0, 8)){
    if(!im) continue;
    if(typeof im === "string"){ const m = im.match(/^data:([^;]+);base64,(.*)$/); if(m) out.push({mime:m[1], data:m[2]}); continue; }
    out.push({mime: im.type || "image/jpeg", data: await b64(im)});
  }
  return out;
}
function parseJSON(t){
  let s = String(t||"").trim().replace(/^```(?:json)?\s*/i,"").replace(/```\s*$/,"").trim();
  try{ return JSON.parse(s); }catch(e){}
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if(a >= 0 && b > a){ try{ return JSON.parse(s.slice(a, b+1)); }catch(e){} }
  throw err("invalid_json");
}
// SAMPLER(prompt, {onText, signal, images}) → {text}; SAMPLER.json(prompt, opts) → objeto
async function SAMPLER(prompt, o){
  o = o || {};
  const body = {prompt:String(prompt), images: await packImages(o.images), stream: !!o.onText, tier: o.modelTier || "default", search: !!o.search, claude: !!o.claude};
  TRACK.track("ia", (typeof T !== "undefined" && T && T.id) || null, {kind: o.onText ? "charla" : o.images && o.images.length ? "con_imagenes" : "armar"});
  const res = await aiFetch(body, o.signal); showQuota();
  if(!o.onText){ const j = await res.json(); if(j.limit) LAST_LIMIT = j.limit; if(typeof j.left === "number") LAST_LEFT = j.left; showQuota(); return {text: j.text || ""}; }
  const rd = res.body.getReader(), dec = new TextDecoder(); let text = "", idle = false, it = 0;
  // si la respuesta se queda quieta 40 s, se corta y se conserva lo que ya llegó
  const arm = () => { clearTimeout(it); it = setTimeout(() => { idle = true; try{ rd.cancel(); }catch(e){} }, 40000); };
  const stop = () => { try{ rd.cancel(); }catch(e){} };
  if(o.signal) o.signal.addEventListener("abort", stop, {once:true});
  try{
    arm();
    for(;;){ const {done, value} = await rd.read(); if(done) break; arm(); text += dec.decode(value, {stream:true}); try{ o.onText({text}); }catch(e){} }
  }catch(e){ if(o.signal && o.signal.aborted || e && e.name === "AbortError") throw err("cancelled", {text}); throw err("upstream_error", {text}); }
  finally{ clearTimeout(it); if(o.signal) o.signal.removeEventListener("abort", stop); }
  if(o.signal && o.signal.aborted) throw err("cancelled", {text});
  if(idle && !text){ LAST_AI_ERR = "la IA dejó de responder"; throw err("timeout"); }
  return {text};
}
SAMPLER.json = async (prompt, o) => {
  o = o || {};
  const body = {prompt:String(prompt), images: await packImages(o.images), json:true, tier: o.modelTier || "default", search: !!o.search};
  // tope total de 90 s (respuesta entera y reintento incluidos): pasado eso, aviso claro en vez de quedarse pensando
  const ctl = new AbortController(), t0 = Date.now(); let late = false;
  const tm = setTimeout(() => { late = true; ctl.abort(); }, 90000);
  const stop = () => ctl.abort(); if(o.signal){ if(o.signal.aborted) throw err("cancelled"); o.signal.addEventListener("abort", stop, {once:true}); }
  try{
  for(let i = 0; i < 2; i++){
    if(i && Date.now() - t0 > 45000) throw err("invalid_json"); // no repetir si ya se esperó mucho
    let res, j;
    try{ res = await aiFetch(body, ctl.signal); j = await res.json(); }
    catch(e){ if(late){ LAST_AI_ERR = "la IA tardó más de 90 s"; throw err("timeout"); } if(e && e.name === "AbortError") throw err("cancelled"); throw e; }
    if(j.limit) LAST_LIMIT = j.limit; if(typeof j.left === "number") LAST_LEFT = j.left; showQuota();
    SAMPLER.lastSearched = !!j.searched; // si la respuesta salió de una búsqueda en Google
    try{ return parseJSON(j.text); }catch(e){ if(i) throw e; }
  }
  }finally{ clearTimeout(tm); if(o.signal) o.signal.removeEventListener("abort", stop); }
};
SAMPLER.limits = async () => ({images:{maxCount:6}});

/* ---------------- dictado con el reconocimiento de voz del navegador ---------------- */
function makeDict(){
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if(!SR) return null;
  // En el iPhone, desde la app añadida a la pantalla de inicio, el reconocimiento de voz de la página no arranca nunca:
  // ahí se usa el micrófono del teclado.
  const iOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
  if(iOS && standalone) return null;
  let rec = null, on = false, cancel = null;
  const L = {p:[], f:[], s:[]}, emit = (k, x) => L[k].forEach(fn => { try{ fn(x); }catch(e){} });
  return {
    onPartial: fn => L.p.push(fn), onFinal: fn => L.f.push(fn), onState: fn => L.s.push(fn),
    active: () => on,
    start: (opt) => new Promise((resolve, reject) => {
      opt = opt || {}; let reason = "stopped", started = false, ended = false;
      const finish = r => { if(ended) return; ended = true; clearTimeout(wd); on = false; cancel = null; emit("s", {state:"idle", reason: r}); };
      const r0 = new SR(); rec = r0; r0.lang = opt.language === "es" ? "es-ES" : (opt.language || "es-ES"); r0.continuous = !iOS; r0.interimResults = true;
      on = true;
      // si el micrófono no llega a abrirse (pasa en algunos iPhone), no se queda colgado: se avisa y se puede escribir o usar el teclado
      const wd = setTimeout(() => { if(started) return; try{ r0.abort(); }catch(e){} reject(err("unavailable")); finish("unavailable"); }, 12000);
      cancel = () => { if(started) return false; try{ r0.abort(); }catch(e){} reject(err("stopped")); finish("dismissed"); return true; };
      r0.onstart = () => { if(ended) return; started = true; emit("s", {state:"listening"}); resolve(); };
      r0.onresult = e => { let interim = ""; for(let i = e.resultIndex; i < e.results.length; i++){ const r = e.results[i]; if(r.isFinal) emit("f", {text: r[0].transcript.trim() + " "}); else interim += r[0].transcript; } emit("p", {text: interim}); };
      r0.onerror = e => { reason = (e.error === "not-allowed" || e.error === "service-not-allowed") ? "not_granted" : (e.error === "no-speech" || e.error === "aborted") ? "stopped" : "upstream_error"; if(!started){ reject(err(reason === "not_granted" ? "not_granted" : "error")); finish(reason); } };
      r0.onend = () => { if(!started) reject(err(reason === "not_granted" ? "not_granted" : "error")); finish(reason); };
      emit("s", {state:"starting"});
      try{ r0.start(); }catch(e){ reject(err("error")); finish("upstream_error"); }
    }),
    stop: async () => { if(cancel && cancel()) return; if(rec) try{ rec.stop(); }catch(e){} }
  };
}

/* ---------------- descargas ---------------- */
const DOWNLOADS = {
  save: async ({filename, data, mimeType}) => {
    const blob = data instanceof Blob ? data : new Blob([data], {type: mimeType || (/\.html?$/i.test(filename) ? "text/html" : "application/octet-stream")});
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename || "descarga";
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    return {status:"delivered"};
  }
};

/* ---------------- usuario ---------------- */
const USER = {
  id: async () => ME && ME.id,
  isOwner: async () => !!(typeof T !== "undefined" && T && ROLES[T.id] === "owner"),
  can: async () => !PUBTOK && !(typeof T !== "undefined" && T && ROLES[T.id] === "viewer"),
  profiles: async ids => {
    const {data} = await sb.from("profiles").select("id,name,email").in("id", ids);
    const o = {}; (data||[]).forEach(p => { o[p.id] = {name: p.name || (p.email||"").split("@")[0]}; }); return o;
  }
};

/* ---------------- el shim que la app espera ---------------- */
let READY; const ready = new Promise(r => READY = r);
window.claude = {
  use: async name => {
    await ready;
    switch(name){
      case "db": return DB;
      case "user": return USER;
      case "assets": if(PUBTOK) throw err("capability_disabled"); return ASSETS;
      case "sample": if(CFG.ai === false || PUBTOK) throw err("capability_disabled"); return SAMPLER;
      case "dictation": { if(PUBTOK) throw err("capability_disabled"); const d = makeDict(); if(!d) throw err("capability_disabled"); return d; }
      case "downloads": return DOWNLOADS;
      default: throw err("capability_disabled");
    }
  }
};

/* ---------------- personas del viaje abierto ---------------- */
async function loadPeople(t){
  const {data, error} = await sb.rpc("trip_people", {t});
  if(error) return [];
  return data || [];
}
let PEOPLE_ROWS = [];
function afterOpen(id){
  if(PUBTOK){ window.CANWRITE = false; try{ CANWRITE = false; ISOWNER = false; }catch(e){} return; }
  const role = ROLES[id];
  window.CANWRITE = role === "viewer" ? false : true; ISOWNER = role === "owner";
  try{ CANWRITE = role === "viewer" ? false : true; }catch(e){}
  loadPeople(id).then(rows => {
    if(typeof T === "undefined" || !T || T.id !== id) return;
    PEOPLE_ROWS = rows;
    const nx = {};
    rows.filter(r => r.user_id).forEach(r => { nx[r.user_id] = {owner: r.role === "owner", role: r.role}; NAMES[r.user_id] = r.name || (r.email||"").split("@")[0]; });
    PEOPLE = nx;
    try{ renderTripHead(); renderCur(false); }catch(e){}
    if(!qs("#sharesheet").hidden) renderShareSheet();
  });
}

/* ---------------- hoja «Compartir» ---------------- */
const ROLE_TXT = {owner:"Dueño", editor:"Puede editar", viewer:"Solo lectura"};
const PUBLINK = {};   // viaje -> clave del enlace público (null si no hay)
function pubURL(tok){ return location.origin + location.pathname + "?ver=" + tok; }
/* invitación por email: se escribe desde el correo de quien comparte (gratis, sin límites del servidor) */
function inviteText(mail){
  const m = (T && T.meta) || {}, who = (ME && (ME.name || ME.email)) || "Alguien";
  const url = location.origin + location.pathname + "?invita=" + encodeURIComponent(mail) + "#" + T.id;
  return {
    subject: who + " te invitó a «" + (m.destination || "un viaje") + "» en el Cuaderno de viajes",
    body: "¡Hola!\n\n" + who + " te invitó a su viaje «" + (m.destination || "") + "» en el Cuaderno de viajes: el itinerario día por día, los mapas, las fotos y las tareas.\n\n" +
      "Creá tu cuenta gratis con este mismo email (" + mail + ") en este enlace:\n" + url + "\n\nApenas entres, el viaje ya va a estar en tu lista."
  };
}
function inviteButtons(mail, small){
  if(small) return '<button type="button" class="btn ghost sh-resend" data-e="'+escH(mail)+'">Mandar email</button>';
  return '<button type="button" class="btn'+(small?' ghost':' primary')+' sh-inv" data-e="'+escH(mail)+'">'+(small?'Reenviar email':'Enviar email de invitación')+'</button>'+
    (small ? '' : '<button type="button" class="btn ghost sh-invcopy" data-e="'+escH(mail)+'">Copiar invitación</button>');
}
async function sendInvite(mail){
  try{
    const {data} = await sb.auth.getSession(); const tok = data && data.session && data.session.access_token;
    const res = await fetch(CFG.inviteUrl || "/api/invite", {method:"POST", headers:{"content-type":"application/json", apikey: CFG.supabaseKey, authorization:"Bearer "+tok}, body:JSON.stringify({trip:T.id, email:mail})});
    const j = await res.json().catch(() => ({}));
    return res.ok ? {ok:true} : {ok:false, code:j.code || "error"};
  }catch(e){ return {ok:false, code:"network"}; }
}
function mailtoInvite(mail){ const x = inviteText(mail); location.href = "mailto:" + encodeURIComponent(mail) + "?subject=" + encodeURIComponent(x.subject) + "&body=" + encodeURIComponent(x.body); }
function wireInvite(root){
  if(!root) return;
  root.querySelectorAll(".sh-resend").forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = "Mandando…";
    const res = await sendInvite(b.dataset.e);
    if(res.ok){ b.textContent = "Email enviado"; return; }
    b.disabled = false; b.textContent = "Mandar email";
    toastMsg(res.code === "limite" ? "Llegaron al máximo de emails por hoy: se abre su correo para mandarla." : "No se pudo mandar el email automático: se abre su correo para mandarla.");
    mailtoInvite(b.dataset.e);
  });
  root.querySelectorAll(".sh-inv").forEach(b => b.onclick = () => { const x = inviteText(b.dataset.e); location.href = "mailto:" + encodeURIComponent(b.dataset.e) + "?subject=" + encodeURIComponent(x.subject) + "&body=" + encodeURIComponent(x.body); });
  root.querySelectorAll(".sh-invcopy").forEach(b => b.onclick = async () => {
    const x = inviteText(b.dataset.e), t = x.subject + "\n\n" + x.body;
    if(navigator.share){ try{ await navigator.share({title:x.subject, text:x.body}); }catch(e){} return; }
    try{ await navigator.clipboard.writeText(t); toastMsg("Invitación copiada."); }catch(e){ prompt("Copien la invitación:", t); }
  });
}
function tripLink(id){ return location.origin + location.pathname + "#" + id; }
function renderShareSheet(){
  const box = qs("#sharesheet"); if(box.hidden || !T) return;
  const m = T.meta || {}, mine = ROLES[T.id], owner = mine === "owner";
  const rows = PEOPLE_ROWS.slice().sort((a,b) => (a.pending - b.pending) || ((b.role==="owner") - (a.role==="owner")));
  let h = '<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sh-t"><div class="sheethead"><h2 id="sh-t">'+(owner?'Compartir '+escH(m.destination):'Personas en este viaje')+'</h2><button type="button" class="btn ghost" id="sh-close">Cerrar</button></div>';
  h += '<p>Quienes estén acá ven este viaje en su lista. Con <b>Puede editar</b> marcan, califican, anotan, agregan lugares y suben fotos; con <b>Solo lectura</b> solo lo miran. No ven ningún otro de sus viajes.</p>';
  h += '<ul class="people">' + rows.map(r => {
    const me = ME && r.user_id === ME.id, nm = r.pending ? r.email : (r.name || r.email);
    let act = "";
    if(owner && !me && !r.pending) act = '<select class="sh-role" data-u="'+escH(r.user_id)+'" aria-label="Permiso de '+escH(nm)+'"><option value="editor"'+(r.role==="editor"?" selected":"")+'>Puede editar</option><option value="viewer"'+(r.role==="viewer"?" selected":"")+'>Solo lectura</option></select> <button type="button" class="btn ghost sh-rm" data-u="'+escH(r.user_id)+'">Quitar</button>';
    else if(owner && r.pending) act = inviteButtons(r.email, true) + '<button type="button" class="btn ghost sh-cancel" data-e="'+escH(r.email)+'">Cancelar</button>';
    return '<li><span>'+escH(nm)+(me?' <small>(ustedes)</small>':'')+'<br><small>'+(r.pending?'Invitación pendiente: el viaje aparece en su lista cuando cree su cuenta con este email · '+ROLE_TXT[r.role]:escH(r.email)+' · '+ROLE_TXT[r.role])+'</small></span><span class="irow">'+act+'</span></li>';
  }).join("") + '</ul>';
  if(owner){
    h += '<form class="exopt" id="sh-form"><h3>Invitar a alguien</h3><p class="hint">Escriban su email. Si ya tiene cuenta en el Cuaderno, ve el viaje enseguida; si no, queda invitada y lo ve apenas se registre con ese email.</p>'+
      '<input type="email" id="sh-mail" required placeholder="nombre@email.com" autocomplete="email" style="font-family:var(--display);font-size:16px;padding:9px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);width:100%;box-sizing:border-box">'+
      '<div class="irow"><select id="sh-r" style="font-family:var(--display);font-size:15px;padding:7px 8px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink)"><option value="editor">Puede editar</option><option value="viewer">Solo lectura</option></select><button type="submit" class="btn primary">Invitar</button></div><p class="hint" id="sh-msg" aria-live="polite"></p></form>';
  }
  h += '<div class="exopt"><h3>Enlace del viaje</h3><p>Mándenlo por WhatsApp o por mail. Solo lo pueden abrir las personas invitadas: las demás ven un aviso para pedir acceso.</p><div class="irow"><button type="button" class="btn primary" id="sh-link">'+(navigator.share?'Compartir enlace':'Copiar enlace')+'</button></div></div>';
  if(owner){
    const pl = PUBLINK[T.id];
    h += '<div class="exopt"><h3>Enlace público</h3>';
    if(pl === undefined) h += '<p class="hint">Cargando…</p>';
    else if(!pl) h += '<p>Cualquiera con este enlace ve el viaje completo sin crear cuenta, con los cambios al momento. No puede cambiar nada. Las charlas con la IA no se ven.</p><div class="irow"><button type="button" class="btn primary" id="pl-on">Crear enlace público</button></div>';
    else h += '<p>Está activo: cualquiera con el enlace ve el viaje sin cuenta y sin poder cambiar nada.</p><input type="text" readonly id="pl-url" value="'+escH(pubURL(pl))+'" style="font-family:var(--display);font-size:13px;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);width:100%;box-sizing:border-box"><div class="irow"><button type="button" class="btn primary" id="pl-share">'+(navigator.share?'Compartir enlace':'Copiar enlace')+'</button><button type="button" class="btn ghost" id="pl-off">Desactivar</button><button type="button" class="btn ghost" id="pl-new">Cambiar por uno nuevo</button></div><p class="hint">Si lo desactivan o lo cambian, el enlace viejo deja de funcionar enseguida.</p>';
    h += '<p class="hint" id="pl-msg" aria-live="polite"></p></div>';
  }
  box.innerHTML = h + '</div>';
  if(owner){
    const tid = T.id;
    if(PUBLINK[tid] === undefined) sb.rpc("public_link", {t: tid}).then(({data, error}) => { PUBLINK[tid] = error ? null : (data || null); if(T && T.id === tid) renderShareSheet(); });
    const setL = async on => { const {data, error} = await sb.rpc("public_link", {t: tid, on}); if(error){ const m = qs("#pl-msg"); if(m) m.textContent = "No se pudo cambiar el enlace. Prueben de nuevo."; return false; } PUBLINK[tid] = data || null; renderShareSheet(); return true; };
    const b1 = qs("#pl-on"); if(b1) b1.onclick = () => { b1.disabled = true; setL(true); };
    const b2 = qs("#pl-off"); if(b2) b2.onclick = () => { if(!b2.dataset.arm){ b2.dataset.arm = "1"; b2.textContent = "Tocar otra vez para desactivar"; return; } setL(false); };
    const b3 = qs("#pl-new"); if(b3) b3.onclick = async () => { if(!b3.dataset.arm){ b3.dataset.arm = "1"; b3.textContent = "Tocar otra vez: el viejo deja de andar"; return; } if(await setL(false)) await setL(true); };
    const b4 = qs("#pl-share"); if(b4) b4.onclick = async () => {
      const url = pubURL(PUBLINK[tid]);
      if(navigator.share){ try{ await navigator.share({title:(m.destination||"Viaje")+" · Cuaderno de viajes", url}); }catch(e){} return; }
      try{ await navigator.clipboard.writeText(url); toastMsg("Enlace copiado."); }catch(e){ const i = qs("#pl-url"); if(i){ i.select(); } }
    };
  }
  qs("#sh-close").onclick = closeShare; box.onclick = e => { if(e.target === box) closeShare(); };
  qs("#sh-link").onclick = async () => {
    const url = tripLink(T.id);
    if(navigator.share){ try{ await navigator.share({title:(m.destination||"Viaje")+" · Cuaderno de viajes", url}); }catch(e){} return; }
    try{ await navigator.clipboard.writeText(url); toastMsg("Enlace copiado."); }catch(e){ prompt("Copien este enlace:", url); }
  };
  const f = qs("#sh-form");
  if(f) f.onsubmit = async e => {
    e.preventDefault(); const msg = qs("#sh-msg"), mail = qs("#sh-mail").value.trim(), r = qs("#sh-r").value;
    msg.textContent = "Invitando…";
    const {data, error} = await sb.rpc("share_trip", {t:T.id, mail, r});
    if(error){ msg.textContent = /propio/.test(error.message) ? "Ese es su propio email." : /sin_cuenta/.test(error.message) ? "Falta un paso en Supabase para invitar a emails sin cuenta." : /email/.test(error.message) ? "Revisen el email." : "No se pudo invitar. Prueben de nuevo."; return; }
    qs("#sh-mail").value = "";
    PEOPLE_ROWS = await loadPeople(T.id); renderShareSheet();
    const m2 = qs("#sh-msg"); if(!m2) return;
    if(data === "added"){ m2.innerHTML = "<b>Ya tiene cuenta</b>: el viaje ya aparece en su lista."; return; }
    const base = "<b>Todavía no tiene cuenta.</b> Quedó invitada: cuando se registre con <b>"+escH(mail)+"</b>, el viaje aparece en su lista. ";
    m2.innerHTML = base + "<br>¿Le mandamos un email de invitación a <b>"+escH(mail)+"</b>?";
    m2.insertAdjacentHTML("afterend", '<div class="irow" id="sh-ask"><button type="button" class="btn primary" id="sh-yes">Sí, mandar invitación</button><button type="button" class="btn ghost" id="sh-no">No, por ahora no</button></div>');
    qs("#sh-no").onclick = () => { const a = qs("#sh-ask"); if(a) a.remove(); const m = qs("#sh-msg"); if(m) m.innerHTML = base + "No se mandó ningún email. Pueden mandarlo después desde la lista de personas."; };
    qs("#sh-yes").onclick = async () => {
      const a = qs("#sh-ask"); if(a) a.remove();
      const m = qs("#sh-msg"); if(m) m.innerHTML = base + "Mandando el email de invitación…";
      const res = await sendInvite(mail);
      const m3 = qs("#sh-msg"); if(!m3) return;
      if(res.ok){ m3.innerHTML = base + "Le mandamos un email de invitación."; return; }
      m3.innerHTML = base + (res.code === "limite" ? "Llegaron al máximo de emails de invitación por hoy: mándenla desde su correo:" : "No se pudo mandar el email automático: mándenla desde su correo:");
      m3.insertAdjacentHTML("afterend", '<div class="irow" id="sh-invnow">'+inviteButtons(mail)+'</div>');
      wireInvite(qs("#sh-invnow"));
    };
  };
  box.querySelectorAll(".sh-role").forEach(s => s.onchange = async () => { const {error} = await sb.rpc("set_member_role", {t:T.id, u:s.dataset.u, r:s.value}); if(error) toastMsg("No se pudo cambiar el permiso."); PEOPLE_ROWS = await loadPeople(T.id); renderShareSheet(); });
  box.querySelectorAll(".sh-rm").forEach(b => b.onclick = async () => { if(!b.dataset.arm){ b.dataset.arm = "1"; b.textContent = "¿Seguro?"; return; } const {error} = await sb.rpc("remove_member", {t:T.id, u:b.dataset.u}); if(error) toastMsg("No se pudo quitar."); PEOPLE_ROWS = await loadPeople(T.id); renderShareSheet(); });
  wireInvite(box);
  box.querySelectorAll(".sh-cancel").forEach(b => b.onclick = async () => { await sb.rpc("cancel_invite", {t:T.id, mail:b.dataset.e}); PEOPLE_ROWS = await loadPeople(T.id); renderShareSheet(); });
}
async function leave(t){ const {error} = await sb.rpc("remove_member", {t, u:ME.id}); if(error) throw error; delete ROLES[t]; }

/* ---------------- mapa con teselas de OpenStreetMap ---------------- */
function darkMode(){ const a = document.documentElement.getAttribute("data-theme"); return a ? a === "dark" : matchMedia("(prefers-color-scheme: dark)").matches; }
function tileLayer(P, k, W, H){
  // P(lat,lng) es lineal: obtengo su inversa con dos puntos
  const a = P(0, 0), b = P(1, 1), sx = b[0]-a[0], sy = b[1]-a[1];
  const lngAt = x => (x - a[0]) / sx, latAt = y => (y - a[1]) / sy;
  const latC = latAt(H/2), mpp = 1 / k;  // metros por píxel
  let z = Math.round(Math.log2(156543.03 * Math.cos(latC * Math.PI/180) / mpp));
  z = Math.max(2, Math.min(19, z));
  const n = 2 ** z;
  const tx = lng => (lng + 180) / 360 * n;
  const ty = lat => { const r = Math.max(-85, Math.min(85, lat)) * Math.PI/180; return (1 - Math.log(Math.tan(r) + 1/Math.cos(r)) / Math.PI) / 2 * n; };
  const lonOf = x => x / n * 360 - 180;
  const latOf = y => Math.atan(Math.sinh(Math.PI * (1 - 2*y/n))) * 180/Math.PI;
  const x0 = Math.floor(tx(lngAt(0))), x1 = Math.floor(tx(lngAt(W))), y0 = Math.floor(ty(latAt(0))), y1 = Math.floor(ty(latAt(H)));
  if((x1-x0+1)*(y1-y0+1) > 80) return '<rect width="'+W+'" height="'+H+'" fill="var(--land)"/>';
  // OpenStreetMap (sin clave). En modo oscuro se invierten los colores del mapa.
  let g = '<rect width="'+W+'" height="'+H+'" fill="var(--land)"/><g'+(darkMode()?' style="filter:invert(1) hue-rotate(180deg) brightness(.85) contrast(.9) saturate(.6)"':' style="filter:saturate(.75)"')+'>';
  for(let x = x0; x <= x1; x++) for(let y = y0; y <= y1; y++){
    if(y < 0 || y >= n) continue;
    const xx = ((x % n) + n) % n;
    const p0 = P(latOf(y), lonOf(x)), p1 = P(latOf(y+1), lonOf(x+1));
    const url = "https://tile.openstreetmap.org/"+z+"/"+xx+"/"+y+".png";
    g += '<image href="'+url+'" x="'+(p0[0]-0.3).toFixed(1)+'" y="'+(p0[1]-0.3).toFixed(1)+'" width="'+(p1[0]-p0[0]+0.6).toFixed(1)+'" height="'+(p1[1]-p0[1]+0.6).toFixed(1)+'" preserveAspectRatio="none"/>';
  }
  return g + '</g>';
}

/* ---------------- avisos ---------------- */
function toastMsg(t){ try{ toast(t); }catch(e){ alert(t); } }

/* ---------------- pantalla de acceso ---------------- */
function authHTML(mode){
  const T_ = {login:["Entrar","Entren con su email y contraseña."], signup:["Crear cuenta","Es gratis. Con su cuenta guardan sus viajes y los comparten con quien quieran."], reset:["Recuperar contraseña","Les mandamos un enlace por email para elegir una nueva."], newpass:["Nueva contraseña","Elijan la contraseña nueva."], change:["Cambiar contraseña","Elijan la contraseña nueva para su cuenta."]}[mode];
  let h = '<div class="authbox"><div class="eyebrow">Cuaderno de viajes</div><h1>'+T_[0]+'</h1><p>'+T_[1]+'</p><form id="au-form" class="authform">';
  if(mode === "signup") h += '<label for="au-name">Nombre</label><input id="au-name" type="text" autocomplete="name" required maxlength="60">';
  if(mode !== "newpass" && mode !== "change") h += '<label for="au-mail">Email</label><input id="au-mail" type="email" autocomplete="email" required>';
  if(mode !== "reset") h += '<label for="au-pass">Contraseña'+(mode==="login"?"":" (mínimo 8 caracteres)")+'</label><input id="au-pass" type="password" autocomplete="'+(mode==="login"?"current-password":"new-password")+'" required minlength="'+(mode==="login"?1:8)+'">';
  if(mode === "newpass" || mode === "change") h += '<label for="au-pass2">Repetir contraseña</label><input id="au-pass2" type="password" autocomplete="new-password" required minlength="8">';
  h += '<p class="formerr" id="au-err" aria-live="polite"></p><button type="submit" class="btn primary bigbtn">'+T_[0]+'</button></form><div class="authalt">';
  if(mode === "login") h += '<button type="button" class="back" data-m="signup">¿No tienen cuenta? Crear una</button><button type="button" class="back" data-m="reset">Olvidé mi contraseña</button>';
  else if(mode === "change") h += '<button type="button" class="back" id="au-cancel">Cancelar</button>';
  else if(mode !== "newpass") h += '<button type="button" class="back" data-m="login">Ya tengo cuenta: entrar</button>';
  return h + '</div></div>';
}
const INVITA = (() => { try{ const v = new URLSearchParams(location.search).get("invita"); return v && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : ""; }catch(e){ return ""; } })();
function showAuth(mode){
  if(mode === "login" && INVITA && !showAuth.inv){ showAuth.inv = true; mode = "signup"; }
  let box = qs("#auth");
  if(!box){ box = document.createElement("div"); box.id = "auth"; document.body.appendChild(box); }
  box.hidden = false; box.innerHTML = authHTML(mode);
  box.querySelectorAll("[data-m]").forEach(b => b.onclick = () => showAuth(b.dataset.m));
  if(qs("#au-cancel")) qs("#au-cancel").onclick = hideAuth;
  const f = qs("#au-form"), e = qs("#au-err");
  if(INVITA && qs("#au-mail") && !qs("#au-mail").value) qs("#au-mail").value = INVITA;
  if(INVITA && mode === "signup" && !qs("#au-invmsg")) f.insertAdjacentHTML("beforebegin", '<p class="hint" id="au-invmsg">Los invitaron a un viaje. Creen su cuenta con este email y lo van a ver en su lista. Si ya tienen cuenta, toquen «Ya tengo cuenta: entrar».</p>');
  f.onsubmit = async ev => {
    ev.preventDefault(); e.textContent = ""; const btn = f.querySelector("button[type=submit]"); btn.disabled = true;
    const mail = qs("#au-mail") && qs("#au-mail").value.trim(), pass = qs("#au-pass") && qs("#au-pass").value;
    try{
      if(mode === "login"){
        const {error} = await sb.auth.signInWithPassword({email:mail, password:pass});
        if(error) throw new Error(/confirm/i.test(error.message) ? "Primero confirmen el email: les mandamos un enlace." : "Email o contraseña incorrectos.");
      } else if(mode === "signup"){
        const name = qs("#au-name").value.trim();
        const {data, error} = await sb.auth.signUp({email:mail, password:pass, options:{data:{name}, emailRedirectTo: location.origin + location.pathname}});
        if(error) throw new Error(/registered|exists/i.test(error.message) ? "Ya hay una cuenta con ese email. Entren con su contraseña." : /password/i.test(error.message) ? "La contraseña es muy débil: usen al menos 8 caracteres." : "No se pudo crear la cuenta: "+error.message);
        if(!data.session){ box.innerHTML = '<div class="authbox"><h1>Revisen su email</h1><p>Les mandamos un enlace a <b>'+escH(mail)+'</b> para confirmar la cuenta. Después vuelvan acá y entren.</p><button type="button" class="btn primary bigbtn" id="au-back">Volver a entrar</button></div>'; qs("#au-back").onclick = () => showAuth("login"); return; }
      } else if(mode === "reset"){
        const {error} = await sb.auth.resetPasswordForEmail(mail, {redirectTo: location.origin + location.pathname});
        if(error) throw new Error("No se pudo mandar el email. Prueben en unos minutos.");
        e.textContent = "Listo: revisen su email (también el correo no deseado).";
      } else if(mode === "newpass" || mode === "change"){
        if(pass !== qs("#au-pass2").value) throw new Error("Las dos contraseñas no coinciden.");
        const {error} = await sb.auth.updateUser({password:pass});
        if(error) throw new Error(/different|same/i.test(error.message) ? "La contraseña nueva tiene que ser distinta de la anterior." : /session|expired|jwt/i.test(error.message) ? "El enlace venció. Pidan uno nuevo desde «Olvidé mi contraseña»." : "No se pudo cambiar la contraseña: "+error.message);
        if(mode === "change"){ hideAuth(); toastMsg("Contraseña cambiada"); btn.disabled = false; return; }
        history.replaceState(null, "", location.pathname); location.reload();
      }
    }catch(x){ e.textContent = x.message; }
    btn.disabled = false;
  };
}
function hideAuth(){ const b = qs("#auth"); if(b){ b.hidden = true; b.innerHTML = ""; } }

function accountBar(){
  const head = qs("#home .apphead"); if(!head || qs("#acct")) return;
  const d = document.createElement("div"); d.id = "acct"; d.className = "acct";
  d.innerHTML = '<span>'+escH(ME.name || ME.email)+'</span><button type="button" class="back" id="acct-pass">Cambiar contraseña</button><button type="button" class="back" id="acct-out">Salir</button>';
  head.insertBefore(d, head.firstChild);
  qs("#acct-pass").onclick = () => showAuth("change");
  qs("#acct-out").onclick = async () => { LOGGING_OUT = true; try{ localStorage.removeItem("cv-hadsession"); }catch(e){} await sb.auth.signOut(); location.hash = ""; location.reload(); };
}

/* ---------------- arranque ---------------- */
let started = false;
async function onSession(session){
  if(started || !session) return; started = true;
  const u = session.user;
  ME = {id:u.id, email:u.email, name:(u.user_metadata && u.user_metadata.name) || ""};
  try{ localStorage.setItem("cv-lastmail", u.email || ""); localStorage.setItem("cv-hadsession", "1"); }catch(e){}
  hideAuth();
  try{ await sb.rpc("claim_invites"); }catch(e){}
  const {data:pr} = await sb.from("profiles").select("name").eq("id", u.id).maybeSingle();
  if(pr && pr.name) ME.name = pr.name;
  NAMES[ME.id] = ME.name;
  await refreshRoles();
  DB.live();
  accountBar();
  // envolver la apertura de un viaje para cargar sus personas y permisos
  const _open = openTrip;
  openTrip = function(id){ const fresh = !T || T.id !== id; _open(id); if(fresh){ afterOpen(id); TRACK.track("abrir_viaje", id); } };
  // pestañas del viaje
  const TABS = {"-1":"que_comer","-2":"resumen","-3":"fotos","-4":"vista_general","-5":"tareas"};
  const _show = show;
  show = function(i){ _show(i); TRACK.track("pestana", (T && T.id) || null, {tab: TABS[i] || "dia"}); };
  TRACK.track("abrir_app", null, {device: device()});
  TRACK.start();
  let hiddenAt = 0;
  addEventListener("visibilitychange", () => {
    if(document.hidden){ hiddenAt = Date.now(); return; }
    if(hiddenAt && Date.now() - hiddenAt > 30 * 60000) TRACK.track("abrir_app", null, {device: device(), volver: 1});
  });
  adminLink();
  READY();
  boot();
}
// enlace al panel, solo si esta cuenta es administradora (lo decide la base, no la página)
async function adminLink(){
  try{
    const {data} = await sb.rpc("is_admin");
    if(data !== true || qs("#acct-admin")) return;
    const a = document.createElement("a"); a.id = "acct-admin"; a.className = "back"; a.href = "admin.html"; a.textContent = "Panel";
    const bar = qs("#acct"); if(bar) bar.insertBefore(a, qs("#acct-pass"));
  }catch(e){}
}
async function startPublic(){
  document.body.classList.add("ro");
  const home = location.origin + location.pathname;
  let d;
  try{ d = await DB.pubStart(); }
  catch(e){
    let box = qs("#auth"); if(!box){ box = document.createElement("div"); box.id = "auth"; document.body.appendChild(box); }
    box.hidden = false;
    box.innerHTML = e && e.code === "not_found"
      ? '<div class="authbox"><div class="eyebrow">Cuaderno de viajes</div><h1>Este enlace ya no funciona</h1><p>Quien compartió el viaje desactivó el enlace o lo cambió por uno nuevo. Pídanle el enlace actual.</p><a class="btn primary bigbtn" href="'+escH(home)+'">Ir al Cuaderno</a></div>'
      : '<div class="authbox"><div class="eyebrow">Cuaderno de viajes</div><h1>No se pudo abrir el viaje</h1><p>Revisen la conexión y vuelvan a intentarlo.</p><button type="button" class="btn primary bigbtn" onclick="location.reload()">Reintentar</button></div>';
    return;
  }
  window.PUBTRIP = d.trip;
  ROLES[d.trip] = "viewer";
  const bar = document.createElement("div"); bar.className = "robar";
  bar.innerHTML = '<span><b>Solo lectura</b> · Lo ven tal como está, con los cambios al momento.</span><a href="'+escH(home)+'">Crear mi cuaderno</a>';
  document.body.insertBefore(bar, document.body.firstChild);
  if((location.hash || "").slice(1) !== d.trip) history.replaceState(null, "", location.pathname + location.search + "#" + d.trip);
  const _open = openTrip;
  openTrip = function(id){ const fresh = !T || T.id !== id; _open(id); if(fresh) afterOpen(id); };
  READY();
  boot();
}
let LOGGING_OUT = false;
// Después de un cierre inesperado: se completa el email y se muestra el motivo técnico (para diagnosticar)
function logoutNote(){
  const e = qs("#au-err"), f = lastAuthFail();
  if(e) e.textContent = "Se cerró la sesión. Vuelvan a entrar: sus viajes siguen guardados." + (f ? " (motivo: " + (f.code || f.st) + ", " + new Date(f.t).toLocaleString("es") + ")" : "");
  try{ const m = localStorage.getItem("cv-lastmail"), i = qs("#au-mail"); if(m && i && !i.value) i.value = m; if(m && qs("#au-pass")) qs("#au-pass").focus(); }catch(x){}
}
function hasStoredSession(){ try{ return Object.keys(localStorage).some(k => /^sb-.+-auth-token$/.test(k) && localStorage.getItem(k)); }catch(e){ return false; } }
function showReconnect(){
  let box = qs("#auth"); if(!box){ box = document.createElement("div"); box.id = "auth"; document.body.appendChild(box); }
  box.hidden = false; box.innerHTML = '<div class="authbox"><div class="eyebrow">Cuaderno de viajes</div><h1>Conectando…</h1><p>Recuperando su sesión.</p></div>';
}
async function start(){
  if(!CFG.supabaseUrl || /TU-PROYECTO/.test(CFG.supabaseUrl)){
    document.body.insertAdjacentHTML("afterbegin", '<div class="authbox" style="margin:40px auto"><h1>Falta configurar</h1><p>Completen <code>js/config.js</code> con la URL y la clave pública de Supabase.</p></div>');
    return;
  }
  if(PUBTOK) return startPublic();
  sb.auth.onAuthStateChange((ev, session) => {
    if(ev === "PASSWORD_RECOVERY" || (RECOVERY && session)){ showAuth("newpass"); return; }
    if(ev === "SIGNED_OUT" && started && !LOGGING_OUT){ showAuth("login"); logoutNote(); return; }
    if(ev === "SIGNED_IN" && session && started && qs("#auth") && !qs("#auth").hidden && qs("#au-form") && !qs("#au-pass2")){ location.reload(); return; }
    if(session) onSession(session);
  });
  let {data} = await sb.auth.getSession();
  // Hay una sesión guardada pero no se pudo renovar (sin conexión al volver a la app, el teléfono recién despierta…):
  // no se pide la contraseña, se espera a la red y se reintenta.
  if(!data.session && !RECOVERY && hasStoredSession()){
    showReconnect();
    for(let i = 0; i < 6 && !data.session && hasStoredSession(); i++){
      await new Promise(res => { const t = setTimeout(res, 1500 * Math.pow(1.6, i)); addEventListener("online", () => { clearTimeout(t); res(); }, {once:true}); });
      try{ ({data} = await sb.auth.getSession()); if(!data.session && hasStoredSession()){ const x = await sb.auth.refreshSession(); if(x.data && x.data.session) data = {session: x.data.session}; } }catch(e){}
    }
    if(!data.session && hasStoredSession()){
      // sigue sin red: se deja la pantalla de espera y se reintenta cuando vuelva la conexión
      const box = qs("#auth"); if(box) box.innerHTML = '<div class="authbox"><div class="eyebrow">Cuaderno de viajes</div><h1>Sin conexión</h1><p>Su sesión sigue guardada. Cuando vuelva la conexión, la app se abre sola.</p><button type="button" class="btn primary bigbtn" onclick="location.reload()">Reintentar ahora</button></div>';
      addEventListener("online", () => location.reload(), {once:true});
      return;
    }
  }
  if(RECOVERY){ if(data.session){ showAuth("newpass"); return; } showAuth("login"); const e = qs("#au-err"); if(e) e.textContent = "El enlace del email venció o ya se usó. Pidan uno nuevo desde «Olvidé mi contraseña»."; return; }
  if(data.session) onSession(data.session);
  else {
    showAuth("login");
    let had = false; try{ had = localStorage.getItem("cv-hadsession") === "1"; }catch(e){}
    if(had && !LINKERR) logoutNote();
    if(LINKERR){ const e = qs("#au-err"); if(e) e.textContent = /expired/.test(LINKERR[1]) ? "El enlace del email venció o ya se usó. Pidan uno nuevo desde «Olvidé mi contraseña»." : "El enlace del email no es válido. Pidan uno nuevo."; history.replaceState(null, "", location.pathname); }
  }
}

window.Backend = {
  start, fileURL, dailyMsg, aiErr, aiErrDetail: () => LAST_AI_ERR ? " (" + LAST_AI_ERR + ")" : "", loadQuota, showQuota, tileLayer, tiles: CFG.tiles !== false,
  role: id => ROLES[id] || null,
  renderShare: renderShareSheet, leave,
  sb
};
})();
