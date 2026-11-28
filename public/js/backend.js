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
const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
let ME = null;            // {id,email,name}
const ROLES = {};         // tripId -> owner | editor | viewer
const qs = s => document.querySelector(s);
const escH = t => { const d=document.createElement("div"); d.textContent = t==null?"":String(t); return d.innerHTML; };
const err = (code, extra) => Object.assign({code}, extra||{});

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
    const prev = cache.has(p) ? cache.get(p) : undefined;
    cache.set(p, clone(d)); notify(p);
    const {error} = await sb.from("docs").upsert({path:p, data:d}, {onConflict:"path"});
    if(error){ if(prev===undefined) cache.delete(p); else cache.set(p, prev); notify(p); throw dbErr(error); }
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
  return {doc:docRef, collection:colRef, live, cache, local:false};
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
let LAST_LIMIT = null;
function dailyMsg(){ return "Llegaron al límite diario de consultas a la IA" + (LAST_LIMIT ? " ("+LAST_LIMIT+")" : "") + ". Se renueva mañana; mientras tanto pueden seguir usando todo lo demás."; }
const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.onerror = rej; r.readAsDataURL(blob); });
async function aiFetch(body, signal){
  const {data} = await sb.auth.getSession();
  const tok = data && data.session && data.session.access_token;
  if(!tok) throw err("not_granted");
  let res;
  try{
    res = await fetch(CFG.aiEndpoint || "/api/ai", {method:"POST", headers:{"content-type":"application/json", authorization:"Bearer "+tok}, body:JSON.stringify(body), signal});
  }catch(e){ if(e && e.name === "AbortError") throw err("cancelled"); throw err("upstream_error"); }
  if(!res.ok){
    let j = {}; try{ j = await res.json(); }catch(e){}
    if(j.limit) LAST_LIMIT = j.limit;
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
  const body = {prompt:String(prompt), images: await packImages(o.images), stream: !!o.onText, tier: o.modelTier || "default"};
  const res = await aiFetch(body, o.signal);
  if(!o.onText){ const j = await res.json(); return {text: j.text || ""}; }
  const rd = res.body.getReader(), dec = new TextDecoder(); let text = "";
  try{
    for(;;){ const {done, value} = await rd.read(); if(done) break; text += dec.decode(value, {stream:true}); try{ o.onText({text}); }catch(e){} }
  }catch(e){ if(e && e.name === "AbortError") throw err("cancelled", {text}); throw err("upstream_error", {text}); }
  return {text};
}
SAMPLER.json = async (prompt, o) => {
  o = o || {};
  const body = {prompt:String(prompt), images: await packImages(o.images), json:true, tier: o.modelTier || "default"};
  for(let i = 0; i < 2; i++){
    const res = await aiFetch(body, o.signal);
    const j = await res.json();
    try{ return parseJSON(j.text); }catch(e){ if(i) throw e; }
  }
};
SAMPLER.limits = async () => ({images:{maxCount:6}});

/* ---------------- dictado con el reconocimiento de voz del navegador ---------------- */
function makeDict(){
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if(!SR) return null;
  let rec = null, on = false;
  const L = {p:[], f:[], s:[]}, emit = (k, x) => L[k].forEach(fn => { try{ fn(x); }catch(e){} });
  return {
    onPartial: fn => L.p.push(fn), onFinal: fn => L.f.push(fn), onState: fn => L.s.push(fn),
    active: () => on,
    start: (opt) => new Promise((resolve, reject) => {
      opt = opt || {}; let reason = "stopped", started = false;
      rec = new SR(); rec.lang = opt.language === "es" ? "es-ES" : (opt.language || "es-ES"); rec.continuous = true; rec.interimResults = true;
      rec.onstart = () => { on = true; started = true; emit("s", {state:"listening"}); resolve(); };
      rec.onresult = e => { let interim = ""; for(let i = e.resultIndex; i < e.results.length; i++){ const r = e.results[i]; if(r.isFinal) emit("f", {text: r[0].transcript.trim() + " "}); else interim += r[0].transcript; } emit("p", {text: interim}); };
      rec.onerror = e => { reason = (e.error === "not-allowed" || e.error === "service-not-allowed") ? "not_granted" : (e.error === "no-speech" || e.error === "aborted") ? "stopped" : "upstream_error"; if(!started) reject(err(reason === "not_granted" ? "not_granted" : "error")); };
      rec.onend = () => { on = false; emit("s", {state:"idle", reason}); };
      emit("s", {state:"starting"});
      try{ rec.start(); }catch(e){ reject(err("error")); }
    }),
    stop: async () => { if(rec) try{ rec.stop(); }catch(e){} }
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
  can: async () => !(typeof T !== "undefined" && T && ROLES[T.id] === "viewer"),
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
      case "assets": return ASSETS;
      case "sample": if(CFG.ai === false) throw err("capability_disabled"); return SAMPLER;
      case "dictation": { const d = makeDict(); if(!d) throw err("capability_disabled"); return d; }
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
    else if(owner && r.pending) act = '<button type="button" class="btn ghost sh-cancel" data-e="'+escH(r.email)+'">Cancelar</button>';
    return '<li><span>'+escH(nm)+(me?' <small>(ustedes)</small>':'')+'<br><small>'+(r.pending?'Invitación pendiente: entra cuando cree su cuenta con este email · '+ROLE_TXT[r.role]:escH(r.email)+' · '+ROLE_TXT[r.role])+'</small></span><span class="irow">'+act+'</span></li>';
  }).join("") + '</ul>';
  if(owner){
    h += '<form class="exopt" id="sh-form"><h3>Invitar a alguien</h3><p class="hint">Escriban el email con el que la persona tiene (o va a crear) su cuenta en el Cuaderno.</p>'+
      '<input type="email" id="sh-mail" required placeholder="nombre@email.com" autocomplete="email" style="font-family:var(--display);font-size:16px;padding:9px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);width:100%;box-sizing:border-box">'+
      '<div class="irow"><select id="sh-r" style="font-family:var(--display);font-size:15px;padding:7px 8px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink)"><option value="editor">Puede editar</option><option value="viewer">Solo lectura</option></select><button type="submit" class="btn primary">Invitar</button></div><p class="hint" id="sh-msg" aria-live="polite"></p></form>';
  }
  h += '<div class="exopt"><h3>Enlace del viaje</h3><p>Mándenlo por WhatsApp o por mail. Solo lo pueden abrir las personas invitadas: las demás ven un aviso para pedir acceso.</p><div class="irow"><button type="button" class="btn primary" id="sh-link">'+(navigator.share?'Compartir enlace':'Copiar enlace')+'</button></div></div>';
  box.innerHTML = h + '</div>';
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
    if(error){ msg.textContent = /propio/.test(error.message) ? "Ese es su propio email." : /email/.test(error.message) ? "Revisen el email." : "No se pudo invitar. Prueben de nuevo."; return; }
    msg.textContent = data === "added" ? "Listo: ya lo ve en su lista. Mándenle el enlace." : "Invitación guardada: cuando esa persona cree su cuenta con ese email, verá el viaje. Mándenle el enlace.";
    qs("#sh-mail").value = "";
    PEOPLE_ROWS = await loadPeople(T.id); const keep = msg.textContent; renderShareSheet(); const m2 = qs("#sh-msg"); if(m2) m2.textContent = keep;
  };
  box.querySelectorAll(".sh-role").forEach(s => s.onchange = async () => { const {error} = await sb.rpc("set_member_role", {t:T.id, u:s.dataset.u, r:s.value}); if(error) toastMsg("No se pudo cambiar el permiso."); PEOPLE_ROWS = await loadPeople(T.id); renderShareSheet(); });
  box.querySelectorAll(".sh-rm").forEach(b => b.onclick = async () => { if(!b.dataset.arm){ b.dataset.arm = "1"; b.textContent = "¿Seguro?"; return; } const {error} = await sb.rpc("remove_member", {t:T.id, u:b.dataset.u}); if(error) toastMsg("No se pudo quitar."); PEOPLE_ROWS = await loadPeople(T.id); renderShareSheet(); });
  box.querySelectorAll(".sh-cancel").forEach(b => b.onclick = async () => { await sb.rpc("cancel_invite", {t:T.id, mail:b.dataset.e}); PEOPLE_ROWS = await loadPeople(T.id); renderShareSheet(); });
}
async function leave(t){ const {error} = await sb.rpc("remove_member", {t, u:ME.id}); if(error) throw error; delete ROLES[t]; }

/* ---------------- mapa con teselas de OpenStreetMap (CARTO) ---------------- */
function darkMode(){ const a = document.documentElement.getAttribute("data-theme"); return a ? a === "dark" : matchMedia("(prefers-color-scheme: dark)").matches; }
function tileLayer(P, k, W, H){
  // P(lat,lng) es lineal: obtengo su inversa con dos puntos
  const a = P(0, 0), b = P(1, 1), sx = b[0]-a[0], sy = b[1]-a[1];
  const lngAt = x => (x - a[0]) / sx, latAt = y => (y - a[1]) / sy;
  const latC = latAt(H/2), mpp = 1 / k;  // metros por píxel
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let z = Math.round(Math.log2(156543.03 * Math.cos(latC * Math.PI/180) / mpp));
  z = Math.max(2, Math.min(19, z));
  const n = 2 ** z;
  const tx = lng => (lng + 180) / 360 * n;
  const ty = lat => { const r = Math.max(-85, Math.min(85, lat)) * Math.PI/180; return (1 - Math.log(Math.tan(r) + 1/Math.cos(r)) / Math.PI) / 2 * n; };
  const lonOf = x => x / n * 360 - 180;
  const latOf = y => Math.atan(Math.sinh(Math.PI * (1 - 2*y/n))) * 180/Math.PI;
  const x0 = Math.floor(tx(lngAt(0))), x1 = Math.floor(tx(lngAt(W))), y0 = Math.floor(ty(latAt(0))), y1 = Math.floor(ty(latAt(H)));
  if((x1-x0+1)*(y1-y0+1) > 80) return '<rect width="'+W+'" height="'+H+'" fill="var(--land)"/>';
  const style = darkMode() ? "dark_all" : "rastertiles/voyager";
  const sub = "abcd", r2 = dpr > 1 ? "@2x" : "";
  let g = '<rect width="'+W+'" height="'+H+'" fill="var(--land)"/><g>';
  for(let x = x0; x <= x1; x++) for(let y = y0; y <= y1; y++){
    if(y < 0 || y >= n) continue;
    const xx = ((x % n) + n) % n;
    const p0 = P(latOf(y), lonOf(x)), p1 = P(latOf(y+1), lonOf(x+1));
    const url = "https://"+sub[(x+y)&3]+".basemaps.cartocdn.com/"+style+"/"+z+"/"+xx+"/"+y+r2+".png";
    g += '<image href="'+url+'" x="'+(p0[0]-0.3).toFixed(1)+'" y="'+(p0[1]-0.3).toFixed(1)+'" width="'+(p1[0]-p0[0]+0.6).toFixed(1)+'" height="'+(p1[1]-p0[1]+0.6).toFixed(1)+'" preserveAspectRatio="none"/>';
  }
  return g + '</g>';
}

/* ---------------- importar viajes de un archivo (copia de la versión de Claude) ----------------
   Formato: {"format":"cuaderno-viajes/1","docs":{"trips/<id>":{…},"trips/<id>/<col>/<doc>":{…}},
             "assets":{"<idViejo>":{"type":"image/jpeg","data":"<base64>"}}}
   "__ME__" en by/doneBy/who se reemplaza por la persona que importa. */
async function importBundle(B, onProg){
  if(!B || B.format !== "cuaderno-viajes/1" || !B.docs) throw new Error("El archivo no es una copia del Cuaderno.");
  const say = t => { try{ onProg && onProg(t); }catch(e){} };
  let txt = JSON.stringify(B.docs).replace(/__ME__/g, ME.id);
  const docs = JSON.parse(txt);
  const trips = Object.keys(docs).filter(p => /^trips\/[a-z0-9]+$/.test(p)).map(p => p.split("/")[1]);
  const done = [];
  for(const t0 of trips){
    let t = t0;
    const root = docs["trips/"+t0];
    say("Copiando «"+(root.destination||t0)+"»…");
    let r = await sb.from("docs").insert({path:"trips/"+t, data:root});
    if(r.error){ t = "t" + Date.now().toString(36) + Math.random().toString(36).slice(2,5); r = await sb.from("docs").insert({path:"trips/"+t, data:root}); }
    if(r.error) throw new Error("No se pudo crear «"+(root.destination||t0)+"»: "+r.error.message);
    const rows = [];
    for(const p of Object.keys(docs)){
      const seg = p.split("/");
      if(seg[1] !== t0 || seg.length !== 4) continue;
      const d = docs[p];
      if(seg[2] === "fotos" && d.asset && B.assets && B.assets[d.asset]){
        const a = B.assets[d.asset];
        const bin = Uint8Array.from(atob(a.data), c => c.charCodeAt(0));
        try{ const up = await ASSETS.upload(new Blob([bin], {type:a.type||"image/jpeg"}), {type:a.type||"image/jpeg", trip:t}); d.asset = up.id; }
        catch(e){ continue; }
        say("Copiando fotos de «"+(root.destination||t0)+"»…");
      } else if(seg[2] === "fotos" && d.asset) continue;
      rows.push({path:"trips/"+t+"/"+seg[2]+"/"+seg[3], data:d});
    }
    for(let i = 0; i < rows.length; i += 200){
      const {error} = await sb.from("docs").upsert(rows.slice(i, i+200), {onConflict:"path"});
      if(error) throw new Error("Falló al copiar «"+(root.destination||t0)+"»: "+error.message);
    }
    ROLES[t] = "owner"; done.push(root.destination || t);
  }
  return done;
}
function importUI(){
  const head = qs("#home .homeact"); if(!head || qs("#imp-file")) return;
  const lab = document.createElement("label");
  lab.className = "btn bigbtn"; lab.style.position = "relative"; lab.style.overflow = "hidden"; lab.style.cursor = "pointer";
  lab.innerHTML = 'Importar copia<input type="file" id="imp-file" accept=".json,application/json" style="position:absolute;inset:0;opacity:0;cursor:pointer">';
  head.appendChild(lab);
  qs("#imp-file").onchange = async e => {
    const f = e.target.files && e.target.files[0]; if(!f) return;
    try{
      const B = JSON.parse(await f.text());
      const names = await importBundle(B, t => toastMsg(t));
      toastMsg("Listo: " + names.join(", ") + ". Recargando…");
      setTimeout(() => location.reload(), 1200);
    }catch(x){ toastMsg(x.message || "No se pudo importar el archivo."); }
    e.target.value = "";
  };
}

/* ---------------- avisos ---------------- */
function toastMsg(t){ try{ toast(t); }catch(e){ alert(t); } }

/* ---------------- pantalla de acceso ---------------- */
function authHTML(mode){
  const T_ = {login:["Entrar","Entren con su email y contraseña."], signup:["Crear cuenta","Es gratis. Con su cuenta guardan sus viajes y los comparten con quien quieran."], reset:["Recuperar contraseña","Les mandamos un enlace por email para elegir una nueva."], newpass:["Nueva contraseña","Elijan la contraseña nueva."]}[mode];
  let h = '<div class="authbox"><div class="eyebrow">Cuaderno de viajes</div><h1>'+T_[0]+'</h1><p>'+T_[1]+'</p><form id="au-form" class="authform">';
  if(mode === "signup") h += '<label for="au-name">Nombre</label><input id="au-name" type="text" autocomplete="name" required maxlength="60">';
  if(mode !== "newpass") h += '<label for="au-mail">Email</label><input id="au-mail" type="email" autocomplete="email" required>';
  if(mode !== "reset") h += '<label for="au-pass">Contraseña'+(mode==="login"?"":" (mínimo 8 caracteres)")+'</label><input id="au-pass" type="password" autocomplete="'+(mode==="login"?"current-password":"new-password")+'" required minlength="'+(mode==="login"?1:8)+'">';
  h += '<p class="formerr" id="au-err" aria-live="polite"></p><button type="submit" class="btn primary bigbtn">'+T_[0]+'</button></form><div class="authalt">';
  if(mode === "login") h += '<button type="button" class="back" data-m="signup">¿No tienen cuenta? Crear una</button><button type="button" class="back" data-m="reset">Olvidé mi contraseña</button>';
  else if(mode !== "newpass") h += '<button type="button" class="back" data-m="login">Ya tengo cuenta: entrar</button>';
  return h + '</div></div>';
}
function showAuth(mode){
  let box = qs("#auth");
  if(!box){ box = document.createElement("div"); box.id = "auth"; document.body.appendChild(box); }
  box.hidden = false; box.innerHTML = authHTML(mode);
  box.querySelectorAll("[data-m]").forEach(b => b.onclick = () => showAuth(b.dataset.m));
  const f = qs("#au-form"), e = qs("#au-err");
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
      } else if(mode === "newpass"){
        const {error} = await sb.auth.updateUser({password:pass});
        if(error) throw new Error("No se pudo cambiar la contraseña.");
        location.hash = ""; location.reload();
      }
    }catch(x){ e.textContent = x.message; }
    btn.disabled = false;
  };
}
function hideAuth(){ const b = qs("#auth"); if(b){ b.hidden = true; b.innerHTML = ""; } }

function accountBar(){
  const head = qs("#home .apphead"); if(!head || qs("#acct")) return;
  const d = document.createElement("div"); d.id = "acct"; d.className = "acct";
  d.innerHTML = '<span>'+escH(ME.name || ME.email)+'</span><button type="button" class="back" id="acct-out">Salir</button>';
  head.insertBefore(d, head.firstChild);
  qs("#acct-out").onclick = async () => { await sb.auth.signOut(); location.hash = ""; location.reload(); };
}

/* ---------------- arranque ---------------- */
let started = false;
async function onSession(session){
  if(started || !session) return; started = true;
  const u = session.user;
  ME = {id:u.id, email:u.email, name:(u.user_metadata && u.user_metadata.name) || ""};
  hideAuth();
  try{ await sb.rpc("claim_invites"); }catch(e){}
  const {data:pr} = await sb.from("profiles").select("name").eq("id", u.id).maybeSingle();
  if(pr && pr.name) ME.name = pr.name;
  NAMES[ME.id] = ME.name;
  await refreshRoles();
  DB.live();
  accountBar(); importUI();
  // envolver la apertura de un viaje para cargar sus personas y permisos
  const _open = openTrip;
  openTrip = function(id){ const fresh = !T || T.id !== id; _open(id); if(fresh) afterOpen(id); };
  READY();
  boot();
}
async function start(){
  if(!CFG.supabaseUrl || /TU-PROYECTO/.test(CFG.supabaseUrl)){
    document.body.insertAdjacentHTML("afterbegin", '<div class="authbox" style="margin:40px auto"><h1>Falta configurar</h1><p>Completen <code>js/config.js</code> con la URL y la clave pública de Supabase.</p></div>');
    return;
  }
  sb.auth.onAuthStateChange((ev, session) => {
    if(ev === "PASSWORD_RECOVERY"){ showAuth("newpass"); return; }
    if(session) onSession(session);
  });
  const {data} = await sb.auth.getSession();
  if(data.session && !/type=recovery/.test(location.hash)) onSession(data.session);
  else if(!/type=recovery/.test(location.hash)) showAuth("login");
}

window.Backend = {
  start, fileURL, dailyMsg, tileLayer, tiles: CFG.tiles !== false,
  role: id => ROLES[id] || null,
  renderShare: renderShareSheet, leave, importBundle,
  sb
};
})();
