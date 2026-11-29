/* =====================================================================
   Cuaderno de viajes · panel de administrador
   Los datos los da admin_stats() en Supabase, que solo responde a cuentas de app_admins.
   Esta página no guarda nada: solo lee y dibuja.
   ===================================================================== */
(function(){
"use strict";
const CFG = window.CUADERNO_CONFIG || {};
const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {auth:{persistSession:true, autoRefreshToken:true}});
const APP = document.getElementById("app");
const esc = t => { const d = document.createElement("div"); d.textContent = t == null ? "" : String(t); return d.innerHTML; };
const nf = new Intl.NumberFormat("es-ES");
const N = n => nf.format(+n || 0);
const pct = (a, b) => b ? Math.round(100 * a / b) + " %" : "–";
const TZ = "Europe/Madrid";
const fDate = s => { if(!s) return "–"; const d = new Date(/^\d{4}-\d\d-\d\d$/.test(s) ? s + "T12:00:00Z" : s); return isNaN(d) ? "–" : d.toLocaleDateString("es-ES", {day:"numeric", month:"short", year:"2-digit", timeZone: TZ}); };
const fDay = s => { const d = new Date(s + "T12:00:00Z"); return d.toLocaleDateString("es-ES", {weekday:"short", day:"numeric", month:"short", timeZone:"UTC"}); };
const ago = s => {
  if(!s) return "nunca";
  const d = new Date(/^\d{4}-\d\d-\d\d$/.test(s) ? s + "T12:00:00Z" : s), today = new Date(new Date().toLocaleDateString("en-CA", {timeZone: TZ}) + "T12:00:00Z");
  const k = Math.round((today - new Date(d.toLocaleDateString("en-CA", {timeZone: TZ}) + "T12:00:00Z")) / 864e5);
  return k <= 0 ? "hoy" : k === 1 ? "ayer" : "hace " + k + " días";
};
let SIN_MI = false; try{ SIN_MI = localStorage.getItem("cv-admin-sinmi") === "1"; }catch(e){}
let DATA = null, ROLE = null;

const KIND = {visita:"Visita", comida:"Comida", cafe:"Café y dulce", tour:"Tour", noche:"Noche"};
const FEAT = [
  ["done", "Marcar actividades como hechas"], ["rated", "Calificar con caritas"], ["photos", "Subir fotos"],
  ["added_places", "Agregar lugares"], ["reorder", "Reordenar el día"], ["notes", "Notas"], ["tasks", "Tareas"],
  ["reservations", "Reservas (Qué comer)"], ["food", "Guía Qué comer"], ["chat", "Pedir cambios (IA)"], ["questions", "Preguntar (IA)"],
  ["shared", "Compartir con otras personas"], ["public", "Enlace público"]
];
const EV = {
  abrir_app:"Abrir la app", abrir_viaje:"Abrir un viaje", crear_viaje:"Crear un viaje", pestana:"Pestaña", guardar:"Guardar", subir:"Subir", ia:"IA"
};
const WHAT = {
  vista_general:"Vista general", tareas:"Tareas", dia:"Un día", que_comer:"Qué comer", fotos:"Fotos", resumen:"Resumen",
  marcar_hecha:"marcar hecha", calificar:"calificar", marcar:"desmarcar / mover", agregar_lugar:"agregar lugar", reordenar:"reordenar",
  notas:"nota", reservas:"reserva", pedir_cambios:"pedir cambios", preguntar:"preguntar", itinerario:"itinerario", tramos:"tramos", mapa:"mapa",
  foto:"foto", archivo:"archivo", charla:"charla (Preguntar / Pedir cambios)", con_imagenes:"con imágenes", armar:"armar itinerario, guía, tareas"
};

function msg(t){ APP.innerHTML = '<p class="msg">' + t + '</p>'; }

async function load(){
  const {data:s} = await sb.auth.getSession();
  if(!s || !s.session){ msg('Para ver el panel, primero entren a la app con su cuenta.<br><br><a href="./">Ir a la app</a>'); return; }
  const {data, error} = await sb.rpc("admin_stats", {sin_mi: SIN_MI});
  if(error){
    if(/solo_admin/.test(error.message || "")) msg('Esta cuenta no es administradora.<br><br><a href="./">Volver a la app</a>');
    else if(/admin_stats|function/.test(error.message || "")) msg('Falta activar el panel en Supabase (el archivo «2026-11-29-panel-admin.sql»).<br><br><small>' + esc(error.message) + '</small>');
    else msg('No se pudieron cargar los datos. Revisen la conexión y prueben de nuevo.<br><br><small>' + esc(error.message) + '</small>');
    return;
  }
  DATA = data;
  const rr = await sb.rpc("admin_role");   // 'owner' | 'admin' (si falta el SQL del dueño, queda en null)
  ROLE = rr.error ? null : rr.data;
  render();
}

/* ---------- piezas ---------- */
function tile(k, v, d){ return '<div class="tile"><div class="k">' + k + '</div><div class="v">' + v + '</div>' + (d ? '<div class="d">' + d + '</div>' : '') + '</div>'; }
function hbars(rows, opt){
  opt = opt || {};
  if(!rows.length) return '<p class="note">' + (opt.empty || "Todavía no hay datos.") + '</p>';
  const max = Math.max(1, ...rows.map(r => +r.v || 0));
  return '<div class="hb" role="list">' + rows.map(r =>
    '<div class="l" role="listitem" title="' + esc(r.l) + '">' + esc(r.l) + '</div>' +
    '<div class="t" title="' + esc(r.tip || (r.l + ": " + N(r.v))) + '"><div class="f" style="width:' + (100 * (+r.v || 0) / max).toFixed(1) + '%"></div></div>' +
    '<div class="n">' + N(r.v) + (r.x ? ' <small>' + r.x + '</small>' : '') + '</div>').join("") + '</div>';
}
// columnas verticales con línea de base, cuadrícula suave y detalle al pasar
function vbars(id, pts, opt){
  opt = opt || {};
  const W = opt.w || 720, H = opt.h || 180, L = 28, B = 22, T = 8, n = pts.length;
  const max = Math.max(1, ...pts.map(p => p.v));
  const step = niceStep(max), top = Math.ceil(max / step) * step;
  const bw = (W - L) / n, y = v => T + (H - T - B) * (1 - v / top);
  let g = "";
  for(let v = 0; v <= top; v += step) g += '<line class="gl" x1="' + L + '" x2="' + W + '" y1="' + y(v).toFixed(1) + '" y2="' + y(v).toFixed(1) + '"/><text class="ax" x="' + (L - 6) + '" y="' + (y(v) + 4).toFixed(1) + '" text-anchor="end">' + v + '</text>';
  pts.forEach((p, i) => {
    const x = L + i * bw, w = Math.max(1, bw - 2), h = Math.max(0, y(0) - y(p.v));
    const r = Math.min(4, w / 2, h);
    const path = h > 0 ? 'M' + (x + 1) + ',' + y(0) + 'V' + (y(p.v) + r) + 'q0,-' + r + ' ' + r + ',-' + r + 'H' + (x + 1 + w - r) + 'q' + r + ',0 ' + r + ',' + r + 'V' + y(0) + 'Z' : '';
    g += '<g data-i="' + i + '"><rect class="hit" x="' + x + '" y="' + T + '" width="' + bw + '" height="' + (H - T) + '"/>' + (path ? '<path class="bar" d="' + path + '"/>' : '') + '</g>';
    if(p.lab) g += '<text class="ax" x="' + (x + bw / 2) + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(p.lab) + '</text>';
  });
  return '<div class="chart" id="' + id + '"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(opt.label || "") + '">' + g + '</svg></div>';
}
function niceStep(max){ const raw = max / 4, p = Math.pow(10, Math.floor(Math.log10(raw || 1))), m = raw / p; return Math.max(1, (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p); }
function wireTip(id, pts){
  const box = document.getElementById(id); if(!box) return;
  let tip = null;
  const hide = () => { if(tip){ tip.remove(); tip = null; } };
  box.querySelectorAll("g[data-i]").forEach(g => {
    const show = () => {
      const p = pts[+g.dataset.i], r = g.querySelector(".hit").getBoundingClientRect(), b = box.getBoundingClientRect();
      if(!tip){ tip = document.createElement("div"); tip.className = "tip"; box.appendChild(tip); }
      tip.innerHTML = p.tip;
      const x = Math.min(Math.max(r.left - b.left + r.width / 2, 70), b.width - 70);
      tip.style.left = x + "px"; tip.style.top = "8px";
    };
    g.addEventListener("mouseenter", show); g.addEventListener("click", show);
  });
  box.addEventListener("mouseleave", hide);
}
// tabla ordenable con buscador
function table(id, cols, rows, opt){
  opt = opt || {};
  return '<input type="search" id="' + id + '-q" placeholder="' + (opt.ph || "Buscar…") + '" aria-label="Buscar en la tabla">' +
    '<div class="tablewrap"><table id="' + id + '"><thead><tr>' + cols.map((c, i) => '<th data-c="' + i + '" class="' + (c.num ? "num" : "") + '">' + c.h + '</th>').join("") + '</tr></thead><tbody></tbody></table></div>';
}
function wireTable(id, cols, rows, sortCol, desc){
  const tb = document.querySelector("#" + id + " tbody"), q = document.getElementById(id + "-q");
  let sc = sortCol, sd = desc !== false;
  function draw(){
    const f = (q.value || "").trim().toLowerCase();
    const list = rows.filter(r => !f || cols.some(c => String(c.s ? c.s(r) : "").toLowerCase().includes(f) || String(c.txt ? c.txt(r) : "").toLowerCase().includes(f)));
    const key = cols[sc].s;
    list.sort((a, b) => { const x = key(a), y = key(b); const c = (x == null) - (y == null) || (x < y ? -1 : x > y ? 1 : 0); return sd ? -c : c; });
    tb.innerHTML = list.length ? list.map(r => '<tr>' + cols.map(c => '<td class="' + (c.num ? "num" : "") + '">' + c.v(r) + '</td>').join("") + '</tr>').join("") : '<tr><td colspan="' + cols.length + '" class="em">Nada que mostrar.</td></tr>';
    document.querySelectorAll("#" + id + " th").forEach((th, i) => th.setAttribute("aria-sort", i === sc ? (sd ? "descending" : "ascending") : "none"));
  }
  document.querySelectorAll("#" + id + " th").forEach((th, i) => th.onclick = () => { if(sc === i) sd = !sd; else { sc = i; sd = !!cols[i].num || !!cols[i].date; } draw(); });
  q.oninput = draw; draw();
}

/* ---------- panel ---------- */
function render(){
  const D = DATA, t = D.totals || {}, daily = D.daily || [], users = D.users || [], trips = D.trips || [];
  const avgDays = t.trips ? (t.trip_days / t.trips).toFixed(1).replace(".", ",") : "–";
  const tracking = D.tracking_since ? "El registro detallado de uso empezó el " + fDate(D.tracking_since) + "." : "El registro detallado de uso empieza cuando alguien abra la app con esta versión.";
  let h = '<header><div><h1>Panel del Cuaderno</h1><p class="sub">Actualizado ' + new Date(D.generated).toLocaleString("es-ES", {timeZone: TZ, dateStyle:"medium", timeStyle:"short"}) + ' (hora de España) · <a href="./">Volver a la app</a></p></div>' +
    '<div class="ctrl"><label><input type="checkbox" id="sinmi"' + (SIN_MI ? " checked" : "") + '> Sin contar mi cuenta</label><button type="button" id="reload">Actualizar</button></div></header>';

  h += '<div class="tiles">' +
    tile("Usuarios registrados", N(t.users), "+" + N(t.new_7d) + " esta semana · +" + N(t.new_30d) + " en 30 días") +
    tile("Activos hoy", N(t.active_1d), pct(t.active_1d, t.users) + " de los registrados") +
    tile("Activos 7 días", N(t.active_7d), pct(t.active_7d, t.users) + " de los registrados") +
    tile("Activos 30 días", N(t.active_30d), pct(t.active_30d, t.users) + " de los registrados") +
    tile("Viajes creados", N(t.trips), N(t.trip_days) + " días en total · " + avgDays + " por viaje") +
    tile("Actividades", N(t.stops), N(t.done) + " marcadas como hechas (" + pct(t.done, t.stops) + ")") +
    tile("Fotos subidas", N(t.photos), "en " + N((D.features.photos || {}).trips) + " viajes") +
    tile("Consultas a la IA", N(t.ai_30d), "últimos 30 días") +
    tile("Viajes compartidos", N(t.trips_shared), N(t.public_links) + " con enlace público · " + N(t.pending_invites) + " invitaciones pendientes") +
  '</div>';

  // actividad diaria
  const narrow = innerWidth < 600, last = daily.slice(narrow ? -30 : -60);
  const pts = last.map((d, i) => ({v: d.active, lab: (i % 7 === (last.length - 1) % 7) ? new Date(d.d + "T12:00:00Z").toLocaleDateString("es-ES", {day:"numeric", month:"short", timeZone:"UTC"}) : "",
    tip: "<b>" + esc(fDay(d.d)) + "</b><br>" + N(d.active) + " activos · " + N(d.new) + " nuevos<br>" + N(d.ai) + " consultas IA · " + N(d.events) + " acciones"}));
  h += '<section class="card"><h2>Personas activas por día</h2><p class="sub">Últimos ' + last.length + ' días. Cuenta a quien abrió la app, guardó algo o usó la IA ese día. Toquen una columna para ver el detalle.</p>' + vbars("ch-daily", pts, {w: narrow ? 380 : 720, h: narrow ? 200 : 180, label:"Personas activas por día"}) + '</section>';

  // usuarios
  const ucols = [
    {h:"Persona", s:r => (r.name || r.email).toLowerCase(), txt:r => r.email, v:r => esc(r.name || "(sin nombre)") + (r.admin ? '<span class="badge">admin</span>' : '') + '<br><span class="em">' + esc(r.email) + '</span>'},
    {h:"Alta", date:1, s:r => r.created || "", v:r => fDate(r.created)},
    {h:"Última vez", date:1, s:r => r.last_active || "", v:r => ago(r.last_active)},
    {h:"Días activo (7)", num:1, s:r => r.days_7, v:r => N(r.days_7)},
    {h:"Días activo (30)", num:1, s:r => r.days_30, v:r => N(r.days_30)},
    {h:"Aperturas (30)", num:1, s:r => r.sessions_30, v:r => N(r.sessions_30)},
    {h:"Viajes propios", num:1, s:r => r.trips_owned, v:r => N(r.trips_owned)},
    {h:"Compartidos con", num:1, s:r => r.trips_shared_with, v:r => N(r.trips_shared_with)},
    {h:"Fotos", num:1, s:r => r.photos, v:r => N(r.photos)},
    {h:"Hechas", num:1, s:r => r.done, v:r => N(r.done)},
    {h:"IA (30)", num:1, s:r => r.ai_30, v:r => N(r.ai_30)},
    {h:"Dispositivo", s:r => r.device || "", v:r => esc(r.device || "–")}
  ];
  h += '<section class="card"><h2>Usuarios (' + N(users.length) + ')</h2><p class="sub">Toquen un título para ordenar. «Días activo» = días distintos en que usó la app.</p>' + table("t-users", ucols, users, {ph:"Buscar por nombre o email…"}) + '</section>';

  // viajes
  const tcols = [
    {h:"Destino", s:r => (r.destination || "").toLowerCase(), txt:r => r.country + " " + (r.owner || ""), v:r => esc(r.destination || "(sin nombre)") + '<br><span class="em">' + esc(r.country || "") + '</span>'},
    {h:"Fechas", date:1, s:r => r.start || "", v:r => r.start ? fDate(r.start) + " – " + fDate(r.end) : "–"},
    {h:"Días", num:1, s:r => r.days, v:r => N(r.days)},
    {h:"Dueño", s:r => (r.owner || "").toLowerCase(), v:r => esc(r.owner || "–")},
    {h:"Personas", num:1, s:r => r.people, v:r => N(r.people) + (r.public ? '<span class="badge">público</span>' : '')},
    {h:"Actividades", num:1, s:r => r.stops, v:r => N(r.stops) + (r.added ? ' <span class="em">(' + N(r.added) + ' agregadas)</span>' : '')},
    {h:"Hechas", num:1, s:r => r.stops ? r.done / r.stops : 0, v:r => N(r.done) + ' <span class="em">' + pct(r.done, r.stops) + '</span>'},
    {h:"Calificadas", num:1, s:r => r.rated, v:r => N(r.rated)},
    {h:"Fotos", num:1, s:r => r.photos, v:r => N(r.photos)},
    {h:"Notas", num:1, s:r => r.notes, v:r => N(r.notes)},
    {h:"Tareas", num:1, s:r => r.tasks, v:r => N(r.tasks)},
    {h:"Preguntas IA", num:1, s:r => r.questions, v:r => N(r.questions)},
    {h:"Creado", date:1, s:r => r.created || "", v:r => fDate(r.created)},
    {h:"Último cambio", date:1, s:r => r.updated || "", v:r => ago(r.updated)}
  ];
  h += '<section class="card"><h2>Viajes (' + N(trips.length) + ')</h2><p class="sub">Todos los viajes con lo que tiene cada uno.</p>' + table("t-trips", tcols, trips, {ph:"Buscar destino, país o dueño…"}) + '</section>';

  // lugares y tipos
  const places = (D.places || []).map(p => ({l:p.country, v:p.trips, x:N(p.days) + " días", tip:p.country + ": " + p.destinations}));
  const kinds = (D.kinds || []).map(k => ({l:KIND[k.kind] || k.kind, v:k.n, x:pct(k.done, k.n) + " hechas", tip:(KIND[k.kind] || k.kind) + ": " + N(k.n) + " actividades, " + N(k.done) + " hechas, " + N(k.added) + " agregadas a mano o con IA (" + N(k.ai) + " con IA)"}));
  h += '<div class="grid2 gwrap"><section class="card"><h2>Destinos por país</h2><p class="sub">Viajes por país y días en total. Pasen por encima para ver las ciudades.</p>' + hbars(places) + '</section>' +
    '<section class="card"><h2>Tipos de actividades</h2><p class="sub">Todas las actividades de todos los viajes y qué parte se marcó como hecha.</p>' + hbars(kinds) + '</section></div>';

  // funciones
  const f = D.features || {};
  const feats = FEAT.map(([k, l]) => ({l, v:(f[k] || {}).trips || 0, x:N((f[k] || {}).users || 0) + " pers.", tip:l + ": " + N((f[k] || {}).trips || 0) + " de " + N(t.trips) + " viajes, " + N((f[k] || {}).users || 0) + " personas"})).sort((a, b) => b.v - a.v);
  h += '<section class="card"><h2>Qué funciones usan</h2><p class="sub">Cuántos viajes (de ' + N(t.trips) + ') usan cada cosa, y cuántas personas distintas lo hicieron.</p>' + hbars(feats) + '</section>';

  // registro de uso
  const evs = (D.events || []).map(e => ({l:(EV[e.ev] || e.ev) + (e.what ? " · " + (WHAT[e.what] || e.what) : ""), v:e.n, x:N(e.users) + " pers."}));
  const devs = (D.devices || []).map(d => ({l:d.device, v:d.users, x:N(d.n) + " aperturas", tip:d.device + ": " + N(d.users) + " personas"}));
  const hours = Array.from({length:24}, (_, i) => { const r = (D.hours || []).find(x => x.h === i); const v = r ? r.n : 0; return {v, lab: i % 3 === 0 ? String(i) : "", tip:"<b>" + i + ":00 – " + i + ":59</b><br>" + N(v) + " acciones"}; });
  h += '<section class="card"><h2>Qué hacen en la app</h2><p class="sub">Últimos 30 días, del registro de uso. Una misma acción repetida en 5 minutos cuenta una vez. ' + esc(tracking) + '</p>' + hbars(evs, {empty:"Todavía no hay registro de uso. " + tracking}) + '</section>';
  h += '<div class="grid2 gwrap"><section class="card"><h2>Dispositivos</h2><p class="sub">Personas por dispositivo, últimos 30 días. «(app)» = la abren desde el ícono en la pantalla de inicio.</p>' + hbars(devs) + '</section>' +
    '<section class="card"><h2>A qué hora la usan</h2><p class="sub">Acciones por hora del día (España), últimos 30 días.</p>' + vbars("ch-hours", hours, {w:380, h:170, label:"Acciones por hora del día"}) + '</section></div>';

  h += '<p class="note">La actividad anterior al registro de uso se calcula con lo que quedó guardado (últimos cambios, consultas a la IA y último inicio de sesión), así que para fechas viejas puede quedar corta.</p>';
  if(ROLE === "owner") h += '<section class="card" id="admins"><h2>Administradores</h2><p class="sub">Solo el dueño de la app ve esta parte y puede dar o quitar acceso al panel. Los administradores solo pueden mirar.</p><div id="adm-body"><p class="note">Cargando…</p></div></section>';
  APP.innerHTML = h;
  if(ROLE === "owner") loadAdmins();

  wireTip("ch-daily", pts); wireTip("ch-hours", hours);
  wireTable("t-users", ucols, users, 2, true);
  wireTable("t-trips", tcols, trips, 12, true);
  document.getElementById("reload").onclick = () => { msg("Cargando…"); load(); };
  document.getElementById("sinmi").onchange = e => { SIN_MI = e.target.checked; try{ localStorage.setItem("cv-admin-sinmi", SIN_MI ? "1" : "0"); }catch(x){} msg("Cargando…"); load(); };
}

/* ---------- administradores (solo el dueño; lo controla la base con admin_list / admin_grant / admin_revoke) ---------- */
async function loadAdmins(note){
  const box = document.getElementById("adm-body"); if(!box) return;
  const {data, error} = await sb.rpc("admin_list");
  if(error){ box.innerHTML = '<p class="note">No se pudo cargar la lista. ' + esc(error.message) + '</p>'; return; }
  box.innerHTML = '<div class="tablewrap"><table><thead><tr><th>Persona</th><th>Rol</th><th></th></tr></thead><tbody>' +
    (data || []).map(a => '<tr><td>' + esc(a.name || "(sin nombre)") + '<br><span class="em">' + esc(a.email) + '</span></td><td>' + (a.is_owner ? "Dueño" : "Administrador") + '<br><span class="em">desde ' + fDate(a.added_at) + '</span></td><td>' +
      (a.is_owner ? '' : '<button type="button" class="adm-rm" data-u="' + esc(a.user_id) + '" data-n="' + esc(a.name || a.email) + '">Quitar acceso</button>') + '</td></tr>').join("") +
    '</tbody></table></div>' +
    '<form id="adm-form" style="margin-top:14px"><label for="adm-mail" style="display:block;font-weight:700;margin-bottom:6px">Dar acceso a otra cuenta</label>' +
    '<p class="note" style="margin:0 0 8px">Tiene que tener cuenta en el Cuaderno. Escriban el email con el que se registró.</p>' +
    '<div class="ctrl"><input type="email" id="adm-mail" required placeholder="nombre@email.com" autocomplete="off" style="font:inherit;font-size:16px;padding:7px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);flex:1;min-width:200px">' +
    '<button type="submit">Dar acceso</button></div><p class="note" id="adm-msg" aria-live="polite">' + esc(note || "") + '</p></form>';
  box.querySelectorAll(".adm-rm").forEach(b => b.onclick = async () => {
    if(!b.dataset.arm){ b.dataset.arm = "1"; b.textContent = "Tocar otra vez para quitar"; return; }
    b.disabled = true;
    const {data:r, error:e} = await sb.rpc("admin_revoke", {u: b.dataset.u});
    loadAdmins(e ? "No se pudo quitar el acceso." : r === "es_dueno" ? "Al dueño no se le puede quitar el acceso." : b.dataset.n + " ya no puede ver el panel.");
  });
  document.getElementById("adm-form").onsubmit = async ev => {
    ev.preventDefault();
    const mail = document.getElementById("adm-mail").value.trim(), m = document.getElementById("adm-msg");
    m.textContent = "Guardando…";
    const {data:r, error:e} = await sb.rpc("admin_grant", {mail});
    if(e){ m.textContent = "No se pudo dar el acceso. " + e.message; return; }
    if(r === "sin_cuenta"){ m.textContent = "No hay ninguna cuenta con ese email. Pídanle que se registre primero en la app."; return; }
    loadAdmins(r === "ya_es" ? mail + " ya era administrador." : "Listo: " + mail + " ya puede ver el panel (botón «Panel» al recargar la app).");
  };
}

load();
})();
