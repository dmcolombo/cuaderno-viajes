// Datos públicos del proyecto (se pueden publicar: la seguridad la dan los permisos de la base).
window.CUADERNO_CONFIG = {
  supabaseUrl: "https://nhqabidskjqutswucpiy.supabase.co",
  supabaseKey: "sb_publishable__J2_s6O3YV1HmvHJ8Gc3XA_dKaRMv31",
  // IA y emails: funciones de Supabase (supabase/functions/ai e invite). EDGE=false usa las de Cloudflare (functions/api).
  ...(() => {
    const EDGE = false, SB = "https://nhqabidskjqutswucpiy.supabase.co/functions/v1";
    const CF = /\.pages\.dev$/.test(location.hostname) || /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? "" : "https://cuaderno-viajes-6oj.pages.dev";
    return EDGE ? {aiUrl: SB + "/ai", inviteUrl: SB + "/invite"} : {aiUrl: CF + "/api/ai", inviteUrl: CF + "/api/invite"};
  })(),
  ai: true,                // false apaga todas las funciones con IA
  tiles: true              // mapas reales de OpenStreetMap/CARTO; false vuelve al esquema dibujado por la IA
};
