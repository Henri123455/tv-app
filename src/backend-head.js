// TV â€” het "brein" van de iPhone-app.
// Doet wat op de pc server.js doet (lijsten, Ã©Ã©n beste versie, kopjes, zoeken, Top 10, terugkijken),
// maar dan in de app zelf: hij praat rechtstreeks met de Xtream-aanbieder. Geen pc nodig.
// Dit bestand wordt gemaakt door scripts/build.js (kop + gedeelde logica uit server.js + staart).
(function () {
'use strict';
const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
// Ook te testen in een gewone browser met ?app in het adres
if (!NATIVE && !/[?&]app\b/.test(location.search)) return;

const TTL = 30 * 60 * 1000;
const LIST_TTL = 24 * 3600e3; // één keer per dag kijken of er nieuwe films/series zijn
const realFetch = window.fetch.bind(window); // in de app: native (geen CORS- of http-blokkade)

// Opslag: kleine dingen in localStorage, grote lijsten in IndexedDB
const path = { join: (...a) => a.join('/') };
const DATA = 'data';
const readJSON = (f, d) => { try { const v = localStorage.getItem('tv:' + f); return v == null ? d : JSON.parse(v); } catch { return d; } };
const LEARN_FILE = 'learned'; // lessen uit blokkades
const writeJSON = (f, v) => { try { localStorage.setItem('tv:' + f, JSON.stringify(v)); } catch {} };
const idb = (() => {
  let dbp;
  const open = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('tv', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => { const t = db.transaction('kv', mode); const q = fn(t.objectStore('kv')); t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); });
  };
  return { get: k => run('readonly', s => s.get(k)).catch(() => null), set: (k, v) => run('readwrite', s => s.put(v, k)).catch(() => {}), clear: () => run('readwrite', s => s.clear()).catch(() => {}),
    // Alleen sleutels die aan test voldoen weggooien (bijv. alleen de lijsten)
    clearWhere: async test => { const keys = await run('readonly', s => s.getAllKeys()).catch(() => []) || []; await run('readwrite', s => { for (const k of keys) if (test(String(k))) s.delete(k); }).catch(() => {}); } };
})();

let cfg = readJSON('config', null);
let account = null;
const saveCfg = () => writeJSON('config', cfg);
const base = () => cfg.server.replace(/\/+$/, '');
const creds = () => `${encodeURIComponent(cfg.username)}/${encodeURIComponent(cfg.password)}`;
function apiURL(params, c = catalogAcc()) {
  const u = new URL(c.server.replace(/\/+$/, '') + '/player_api.php');
  u.searchParams.set('username', c.username);
  u.searchParams.set('password', c.password);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '' && k[0] !== '_') u.searchParams.set(k, v);
  return u.href;
}

// Cache: geheugen + IndexedDB; verouderd wordt op de achtergrond ververst (je wacht er nooit op)
const cache = new Map();
// Lege film-info ("info": []) geeft de aanbieder soms als het druk is: niet bewaren, na 10 min opnieuw proberen
const weakInfo = (key, v) => /^vi:/.test(key) && (!v || !v.info || Array.isArray(v.info));
// Serie echt geopend en de bewaarde afleveringen zijn ouder dan 3 uur: vers ophalen (nieuwe afleveringen), hooguit 5 s wachten
async function freshSeries(k, id, pr) {
  const old = await pr, e = cache.get(k);
  if (!old || !e || Date.now() - e.t < 3 * 3600e3 || braked()) return old;
  // Al een verse vraag onderweg (zelfde serie tegelijk geopend)? Die delen
  const fresh = e.freshP || (e.freshP = api({ action: 'get_series_info', series_id: id, _bg: 'now', _tag: k + ':vers' }).then(v => {
    if (v && v.episodes) { cache.set(k, { t: Date.now(), p: Promise.resolve(v) }); idb.set((cfg ? cfg.username : '') + '|' + k, { t: Date.now(), v }); }
    return v;
  }).finally(() => { e.freshP = null; }));
  const v = await Promise.race([fresh.catch(() => null), new Promise(r => setTimeout(() => r(null), 5000))]);
  return v && v.episodes ? v : old;
}
function cached(key, fn, disk = false, ttl = TTL) {
  const dkey = () => (cfg ? cfg.username : '') + '|' + key;
  const refresh = hit => {
    if (hit.busy) return; hit.busy = true;
    fn().then(v => { const w = weakInfo(key, v); cache.set(key, { t: Date.now(), p: Promise.resolve(v), weak: w }); if (disk && !w) idb.set(dkey(), { t: Date.now(), v }); }).catch(() => { hit.busy = false; });
  };
  const hit = cache.get(key);
  if (hit) { if (Date.now() - hit.t > (hit.weak ? 10 * 60e3 : ttl) && !hit.queued) { hit.queued = true; scheduleRefresh(key, () => refresh(hit)); } return hit.p; }
  const entry = { t: Date.now(), p: null };
  entry.p = (async () => {
    if (disk) {
      const d = await idb.get(dkey());
      if (d && !weakInfo(key, d.v)) { entry.t = d.t; if (Date.now() - d.t > ttl && !entry.queued) { entry.queued = true; scheduleRefresh(key, () => refresh(entry)); } return d.v; }
    }
    const v = await fn();
    if (weakInfo(key, v)) entry.weak = true; else if (disk) idb.set(dkey(), { t: Date.now(), v });
    return v;
  })();
  cache.set(key, entry);
  entry.p.catch(() => cache.delete(key));
  return entry.p;
}

let active = 0;
const waiting = [];
function limited(fn) {
  return new Promise((resolve, reject) => {
    const run = () => { active++; fn().then(resolve, reject).finally(() => { active--; waiting.shift()?.(); }); };
    active < 4 ? run() : waiting.push(run);
  });
}
async function api(params) {
  for (let attempt = 0; ; attempt++) {
    // Eerst de rem (rustig aan bij de aanbieder, anders blokkeert hij je adres; _bg = achtergrondwerk, mag wachten),
    // pas daarna een plekje in de rij. Zo staat wat jij aantikt nooit achter achtergrondwerk te wachten.
    await apiGate(params._bg === 'now' ? 'now' : !!params._bg, params._tag);
    try {
      // Wat jij aantikt hoeft niet te wachten op een vrij plekje (grote lijsten kunnen die lang bezet houden)
      const run = params._bg === 'now' || params._tag ? (fn => fn()) : limited;
      return await run(async () => {
        const r = await realFetch(apiURL(params), { signal: AbortSignal.timeout(!params.category_id && /streams$|^get_series$/.test(params.action || '') ? 120000 : params._bg === 'now' ? 10000 : 30000) });
        // Weigering (403/429/5xx/509...) telt mee voor de noodrem, net als op de pc
        if (!r.ok) { if (isReject(r.status)) noteReject('lijst ' + r.status); const err = new Error('API ' + r.status); err.status = r.status; throw err; }
        const j = await r.json();
        noteHealth(true); // alleen een echt goed antwoord telt als "verbonden"
        return j;
      });
    } catch (e) {
      const txt = (e?.name || '') + ' ' + String(e?.message || e);
      // Geen antwoord / hangende verbinding (typisch voor een blokkade) = ook een weigering
      const dead = e?.name === 'TypeError' || /fetch failed|load failed|network|timeout|timed out|abort/i.test(txt);
      if (dead) { noteHealth(false); noteReject('geen antwoord'); }
      // Noodrem aan of duidelijk geweigerd: meteen stoppen, niet nog eens proberen (dat maakt een blokkade alleen erger).
      // Wat jij aantikt: geen antwoord = niet nog eens proberen (anders sta je een minuut naar een laadscherm te kijken)
      if (attempt >= 1 || braked() || (e?.status && e.status < 500) || e?.status === 509 || e?.status === 512 || params._bg === 'now') throw e;
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

// ===================== Gedeelde logica (uit server.js) =====================
