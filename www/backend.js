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
// ---------- Namen opschonen ----------
const SMALLCAPS = { 'ᴀ': 'A', 'ʙ': 'B', 'ᴄ': 'C', 'ᴅ': 'D', 'ᴇ': 'E', 'ꜰ': 'F', 'ɢ': 'G', 'ʜ': 'H', 'ɪ': 'I', 'ᴊ': 'J', 'ᴋ': 'K', 'ʟ': 'L', 'ᴍ': 'M', 'ɴ': 'N', 'ᴏ': 'O', 'ᴘ': 'P', 'ʀ': 'R', 'ꜱ': 'S', 'ᴛ': 'T', 'ᴜ': 'U', 'ᴠ': 'V', 'ᴡ': 'W', 'ʏ': 'Y', 'ᴢ': 'Z' };
const SUP = /[ᴬ-ᵪᶛ-ᶿʰ-˿⁰-₟]/g;
const fixCaps = s => String(s || '').replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ]/g, c => SMALLCAPS[c]);
const plain = s => fixCaps(fixCaps(s).normalize('NFKC'));
const COUNTRY_RE = /^\s*([A-Z]{2,4})\s*(?:\||│|\sI\s)\s*/;
const QUALITY = /\b(16K|8K|4K|UHD|FHD|HD|SD|HEVC|H265|RAW|VIP|REC|50FPS|60FPS|BACKUP)\b/gi;
// Versiering van de aanbieder weghalen (✦●✦●, ★, ═══, emoji's); de titel zelf blijft staan.
// "ZIGGO SP⚽️RT" → "ZIGGO SPORT"
const DECOR = /[←-⇿⌀-⏿─-➿⤀-⥿⬀-⯿〰〽️‍⃣]|\p{Extended_Pictographic}/gu;
const stripDecor = s => String(s || '').replace(/([A-Za-z])⚽️?(?=[A-Za-z])/g, '$1O').replace(DECOR, ' ').replace(/\s{2,}/g, ' ').trim();
const cleanName = s => stripDecor(String(s || '').replace(COUNTRY_RE, '').replace(/^\s*\[[A-Z]{2,4}\]\s*/, ''));
const countryOf = s => { const m = String(s || '').match(COUNTRY_RE); return m ? m[1] : 'OVERIG'; };
// Zendernaam zonder land, kwaliteit en versiering: "16ᴋ | NPO 1ᵁᴴᴰ" → "NPO 1"
const channelName = s => {
  let n = stripDecor(fixCaps(s).replace(SUP, ''));
  for (let i = 0; i < 3; i++) n = n.replace(/^\s*(?:[A-Z]{2,4}|16K|8K|4K)\s*(?:\||│|:)\s*/i, '').replace(/^\s*\[[^\]]{1,24}\]\s*/, '');
  n = n.replace(/^\s*NL\s+/, '').replace(QUALITY, '').replace(/\(\s*\)|\[\s*\]/g, '');
  return n.replace(/\s+/g, ' ').replace(/^[\s|:-]+|[\s|:-]+$/g, '').trim();
};
const ALIAS = { ESPN: 'ESPN1', ZIGGOSPORT1: 'ZIGGOSPORT', NPO1HD: 'NPO1' };
const chanKey = s => { const k = channelName(s).toUpperCase().replace(/[^A-Z0-9+]+/g, '').replace(/SPORTS(?=\d*$)/, 'SPORT'); return ALIAS[k] || k; };
// Taallabel uit de titel: "[NL] Wonder (2017)" → NL, "[NL : NETFLIX ] …" → NL
const langTag = s => (String(s || '').match(/^\s*\[\s*([A-Z]{2,4})\b/) || [])[1] || '';
// Zelfde film/serie in een andere versie (punt erachter, HQ, ander taallabel) → zelfde sleutel
const titleKey = n => fold(n).replace(/\[[^\]]*\]/g, '').replace(/\b(hq|qhd|4k|uhd|fhd|nl gesproken|dubbed|cam versie|hdcam|cam|telesync|hdts)\b/g, '').replace(/\b(480|576|720|1080|2160)p\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\b((19|20)\d\d) (de|en|fr|nl|be|vl|es|it|tr|pl|pt|ger|eng)$/, '$1');

async function categories(type) {
  const action = { live: 'get_live_categories', vod: 'get_vod_categories', series: 'get_series_categories' }[type];
  return cached('cat:' + type, async () => {
    // Klein en nodig voor elk scherm: voorrang (anders wachtte Series achter tientallen filmlijsten)
    const raw = await api({ action, _bg: 'now' });
    const list = raw.map((c, i) => ({ id: String(c.category_id), name: cleanName(c.category_name), code: countryOf(c.category_name), order: i }));
    list.forEach(c => { if (c.code === 'NED' || c.code === 'HOL') c.code = 'NL'; });
    return list.sort((a, b) => (b.code === 'NL') - (a.code === 'NL') || a.order - b.order);
  }, true);
}

// Kapotte plaatjes van de aanbieder repareren:
//  - cover.diatunnel.link bestaat niet meer, maar de bestandsnaam is de TMDB-code van de poster
//  - weserv.moviemeter.nl blokkeert ons; het echte adres staat erin (?url=…)
function fixIcon(u) {
  u = String(u || '').trim();
  let m;
  // Ook series-covers ("/images/series/<code>_small.jpg") en rare subdomeinen van diatunnel
  if ((m = u.match(/diatunnel\.link(?::\d+)?\/images\/(?:[a-z]+\/)?([A-Za-z0-9]{20,40})(?:_\w+)?\.(jpe?g|png)/i))) return `https://image.tmdb.org/t/p/w600_and_h900_bestv2/${m[1]}.${m[2]}`;
  if ((m = u.match(/^https?:\/\/weserv\.[^/]+\/?\?url=([^&]+)/i))) { const inner = decodeURIComponent(m[1]); return /^https?:/.test(inner) ? inner : 'https://' + inner; }
  return u.replace(/^http:\/\/image\.tmdb\.org/, 'https://image.tmdb.org');
}

function slim(type, x) {
  if (type === 'live') return { id: x.stream_id, n: cleanName(x.name), i: x.stream_icon || '', c: String(x.category_id), raw: x.name, ...(Number(x.tv_archive) === 1 ? { ar: Number(x.tv_archive_duration) || 1 } : {}) };
  const extra = { lg: langTag(x.name), ...(/\bHQ\b/i.test(x.name) ? { hq: 1 } : {}) };
  if (type === 'vod') return { id: x.stream_id, n: cleanName(x.name).replace(/\s+HQ\b/i, '').replace(/\s*\.$/, ''), i: fixIcon(x.stream_icon), c: String(x.category_id), r: Number(x.rating) || 0, e: x.container_extension || 'mp4', a: Number(x.added) || 0, ...extra };
  return { id: x.series_id, n: cleanName(x.name).replace(/^\[[^\]]*\]\s*/, '').replace(/\s*\.$/, ''), i: fixIcon(x.cover), c: String(x.category_id), r: Number(x.rating) || 0, b: (x.backdrop_path || [])[0] || '', p: x.plot || '', ...(x.genre ? { g: String(x.genre).slice(0, 60) } : {}), y: (x.releaseDate || x.release_date || '').slice(0, 4), a: Number(x.last_modified) || 0, ...extra };
}

async function list(type, cat) {
  const action = { live: 'get_live_streams', vod: 'get_vod_streams', series: 'get_series' }[type];
  // Een categorie halen we uit de complete lijst (die al klaarstaat): direct, en nooit "laden mislukt"
  if (cat && type !== 'live') {
    let all = null;
    try { all = await list(type); } catch {}
    if (all) return catList(type, all, String(cat));
  }
  return cached(`list5:${type}:${cat || 'all'}`, async () => {
    const raw = await api({ action, category_id: cat || '' });
    return (Array.isArray(raw) ? raw : []).filter(x => !Number(x.is_adult)).map(x => slim(type, x));
  }, true);
}

// ---------- Populair in Nederland ----------
// Netflix publiceert elke week de officiële Top 10 per land. De laatste ~26 weken voor Nederland
// tellen mee (recent zwaarder). Daarbovenop telt wat er in deze app bekeken wordt.
const NF_FILE = path.join(DATA, 'netflix-nl.json');
const popKey = n => titleKey(n).replace(/\b(19|20)\d\d\b/g, '').replace(/\s+/g, ' ').trim();
let nf = { v: 0, films: new Map(), tv: new Map() };
function useNetflix(d) { nf = { v: d.t, films: new Map(d.films), tv: new Map(d.tv) }; }
async function loadNetflixNL() {
  const saved = readJSON(NF_FILE, null);
  if (saved) useNetflix(saved);
  if (saved && Date.now() - saved.t < 24 * 3600e3) return;
  // Elke dag klaargezet door GitHub (Netflix Top 10 NL + wat deze week trending is in Nederland, zie tv-iphone-app)
  try {
    const r = await fetch('https://raw.githubusercontent.com/Henri123455/tv-app/main/data/netflix-nl.json?t=' + Date.now(), { signal: AbortSignal.timeout(60000) });
    if (!r.ok) return;
    const d = await r.json();
    if (saved && saved.t === d.t) return;
    writeJSON(NF_FILE, d); useNetflix(d);
    console.log(`Populair in Nederland bijgewerkt (${d.day || d.week})`);
  } catch {}
}
function popScore(type, x) {
  const n = (type === 'vod' ? nf.films : nf.tv).get(popKey(x.n)) || 0;
  const v = viewTrend(`${type}:${x.id}`);
  const ageDays = x.a ? (Date.now() / 1000 - x.a) / 86400 : 999;
  // Wat Nederland deze week kijkt telt het zwaarst, daarna wat er in deze app bekeken wordt.
  // Echte kinderfilms/-series altijd achteraan (in de kinderrijen zelf blijft de volgorde gewoon kloppen)
  return n * 100 + v * 15 + (x.r || 0) + Math.max(0, 90 - ageDays) / 90 * 10 - (isKid(type, x) ? 1e6 : 0);
}
// Elke score één keer uitrekenen en dan sorteren (scheelt veel rekenwerk op de telefoon)
const byPop = (type, items) => items.map(x => [popScore(type, x), x]).sort((a, b) => b[0] - a[0]).map(e => e[1]);

// ---------- Echte kinderfilms: alles uit de kinder-categorieën (Kinderfilms, Bioscoop Kids, Disney+ Kids, NL gesproken …) ----------
// Niet weg, wel achteraan. Gezinsfilms die niet in zo'n categorie staan blijven gewoon vooraan.
const KIDS_CAT = /KIDS|KINDER|GESPROKEN|SINTERKLAAS|CARTOON|JUNIOR/;
const kidKeys = { vod: new Set(), series: new Set() };
// Ook "NL gesproken" (Nederlands nagesproken) telt als kinderfilm, waar die ook staat
const isKid = (type, x) => /GESPROKEN/i.test(x.n || '') || (!!kidKeys[type]?.size && kidKeys[type].has(titleKey(x.n)));
// Titels uit een paar categorieën (op de telefoon vervangen door alleen die categorieën ophalen)
async function listCats(type, ids) { const all = await list(type); return memo(all, 'cats:' + [...ids].join(','), () => all.filter(x => ids.has(x.c))); }
async function loadKids(type) {
  if (type === 'live') return 0;
  const cats = await categories(type);
  const ids = new Set(cats.filter(c => c.code === 'NL' && KIDS_CAT.test(plain(c.name).toUpperCase())).map(c => c.id));
  const items = await listCats(type, ids);
  kidKeys[type] = memo(items, 'kids', () => new Set(items.map(x => titleKey(x.n))));
  return kidKeys[type].size;
}

// ---------- Eén versie per titel, Nederlands gaat voor ----------
async function nlCatSet(type) {
  const cats = await categories(type);
  return memo(cats, 'nlset', () => {
    const s = new Set(cats.filter(c => c.code === 'NL').map(c => c.id));
    s.cam = new Set(cats.filter(c => /\bCAM\b/i.test(c.name)).map(c => c.id)); // bijv. "BIOSCOOP CAM VERSIE"
    return s;
  });
}
// Bioscoop-opnames (CAM) alleen als er geen normale versie is: herkend aan de naam én aan de categorie
const isCam = (x, nlSet) => /\b(HD)?CAM\b|TELESYNC|\bHDTS\b/i.test(x.n || '') || !!nlSet?.cam?.has(x.c);
// "HQ"-versies komen van een externe site: bij nieuwe films vaak een bioscoop-opname, en de server ligt vaker plat.
// Daarom gaat de eigen versie van de aanbieder voor; HQ alleen als die er niet is.
function versionScore(x, nlSet) {
  return (isCam(x, nlSet) ? -50 : 0) + (nlSet.has(x.c) ? 8 : 0) + (x.lg === 'NL' ? 4 : x.lg === 'ALL' || !x.lg ? 1 : 0) + (x.hq ? -2 : 0) + (x.i ? 1 : 0);
}
function bestVersion(versions, nlSet) {
  return versions.reduce((a, b) => versionScore(b, nlSet) > versionScore(a, nlSet) ? b : a);
}
// Losse sleutel: zonder jaartal, (SUB) en spaties, zodat "Batmanvs Two Face" en "Batman vs. Two-Face (2017)" bij elkaar horen
// Series ook zonder lidwoord vooraan en zonder landje achteraan ("Het Jachtseizoen (2016) BE" = "Jachtseizoen (2016)")
const looseKey = (k, series) => {
  let l = k.replace(/\b(19|20)\d\d\b/g, '').replace(/\b(sub|subs|subbed)\b/g, '').replace(/\s+/g, ' ').trim();
  if (series) l = l.replace(/ (be|nl|vl)$/, '').replace(/^(de|het|the) (?=\S)/, '');
  return l.replace(/ /g, '');
};
const yearOfKey = k => (k.match(/\b(19|20)\d\d\b/) || [])[0] || '';
// Titels zonder jaartal bij de versie mét jaartal voegen, maar alleen als er precies één jaartal is (remakes blijven apart).
// Series: het jaartal is bij de aanbieder vaak het nieuwste seizoen ("De Rijdende Rechter (2024)" en "(2026)", "Penoza (2010)"
// en "(2010-2017)"): jaartallen die hooguit 3 jaar schelen zijn dezelfde serie. Verder uit elkaar = remake/reboot, apart
// ("Medisch Centrum West (1988)" en "(2024)", "Doctor Who (1963)" en "(2005)"). Zonder jaartal in de naam telt het jaar van de aanbieder.
// Bij gelijke versies de mooiste naam: met lidwoord, zonder landje erachter ("De Schiphol Diamantroof" i.p.v. "Schiphol Diamantroof")
const nicerFirst = v => v.slice().sort((a, b) => nameNice(b.n) - nameNice(a.n));
const nameNice = n => (/^(de|het|the|een) /i.test(n || '') ? 1 : 0) - (/ (BE|NL)(\s*\(\d{4}\))?\s*$/.test(n || '') ? 1 : 0);
const itemsOfGroup = v => Array.isArray(v) ? v : v?.v || [];
function looseMerge(g, merge) {
  const buckets = new Map();
  for (const [k, v] of g) {
    const series = itemsOfGroup(v).some(x => x && 'p' in x); // alleen series hebben een beschrijving (p) in de lijst
    const l = looseKey(k, series); if (!l) continue;
    const b = (series ? 's:' : 'v:') + l;
    if (!buckets.has(b)) buckets.set(b, []); buckets.get(b).push([k, v]);
  }
  for (const [b, list] of buckets) {
    if (list.length < 2) continue;
    if (b[0] === 'v') {
      const years = new Set(list.map(([k]) => yearOfKey(k)).filter(Boolean));
      if (years.size > 1) continue;
      const [k0, v0] = list.find(([k]) => yearOfKey(k)) || list[0];
      for (const [k, v] of list) if (k !== k0) { merge(v0, v); g.delete(k); }
      continue;
    }
    // Eerst de namen mét jaartal in groepjes; namen zonder jaartal bij het groepje met het dichtstbijzijnde jaar van de aanbieder
    const provY = v => Math.min(...itemsOfGroup(v).map(x => Number(String(x.y || '').slice(0, 4)) || 9999));
    const clusters = [];
    for (const [e, y] of list.filter(([k]) => yearOfKey(k)).map(e => [e, Number(yearOfKey(e[0]))]).sort((a, c) => a[1] - c[1])) {
      const last = clusters[clusters.length - 1];
      if (last && y - last.y <= 3) { last.push(e); last.y = y; } else { const c = [e]; c.y = y; c.y0 = y; clusters.push(c); }
    }
    for (const e of list.filter(([k]) => !yearOfKey(k))) {
      const y = provY(e[1]);
      if (!clusters.length) { const c = [e]; c.y = c.y0 = y; clusters.push(c); continue; }
      const best = clusters.length === 1 || y === 9999 ? (clusters.length === 1 ? clusters[0] : null)
        : clusters.reduce((a, c) => Math.min(Math.abs(y - c.y0), Math.abs(y - c.y)) < Math.min(Math.abs(y - a.y0), Math.abs(y - a.y)) ? c : a);
      if (best) best.push(e); else clusters.push([e]);
    }
    for (const c of clusters) {
      if (c.length < 2) continue;
      const [k0, v0] = c.find(([k]) => yearOfKey(k)) || c[0];
      for (const [k, v] of c) if (k !== k0) { merge(v0, v); g.delete(k); }
    }
  }
}
function dedupe(items, nlSet) {
  const g = new Map();
  for (const x of items) { const k = titleKey(x.n); if (!g.has(k)) g.set(k, []); g.get(k).push(x); }
  looseMerge(g, (into, from) => into.push(...from));
  return [...g.values()].map(v => {
    const best = bestVersion(v, nlSet);
    if (v.length < 2) return best;
    // De andere versies onthouden: werkt de beste even niet (bijv. een kapotte HQ-server), dan neemt de app de volgende
    const rest = v.filter(x => x !== best).sort((a, b) => versionScore(b, nlSet) - versionScore(a, nlSet));
    return { ...best, alt: rest.slice(0, 4).map(x => ({ id: x.id, e: x.e })) };
  });
}
// Alle Nederlandse titels, één versie elk, populairste eerst
// Alle versies van één titel voor de knop "Bron": de beste (die de app al koos) eerst, dan Nederlands, CAM als laatste
async function versionsOf(type, id, name, items) {
  const key = titleKey(name || ''), nlSet = await nlCatSet(type);
  const cats = new Map((await categories(type)).map(c => [c.id, c]));
  const seen = new Set();
  const score = x => (String(x.id) === String(id) ? 1000 : 0) + versionScore(x, nlSet);
  return items.filter(x => titleKey(x.n) === key && !seen.has(String(x.id)) && seen.add(String(x.id)))
    .sort((a, b) => score(b) - score(a)).slice(0, 12)
    .map(x => ({ id: x.id, e: x.e, cat: cats.get(x.c)?.name || '', ...(x.hq ? { hq: 1 } : {}), ...(isCam(x, nlSet) ? { cam: 1 } : {}), ...(nlSet.has(x.c) || x.lg === 'NL' ? { nl: 1 } : {}) }));
}

async function nlPool(type) {
  const [all, nlSet, kids] = await Promise.all([list(type), nlCatSet(type), loadKids(type)]);
  return memo(all, `nlpool:${nf.v}:${viewsVersion}:${kids}`, () => byPop(type, dedupe(all.filter(x => nlSet.has(x.c)), nlSet)));
}
async function nlKeys(type) {
  const pool = await nlPool(type);
  return memo(pool, 'keys', () => new Set(pool.map(x => titleKey(x.n))));
}
// Alles (ook buitenlands), maar wat in het Nederlands bestaat alleen in het Nederlands
async function allPool(type) {
  const [all, nlSet, pool] = await Promise.all([list(type), nlCatSet(type), nlPool(type)]);
  const keys = await nlKeys(type);
  return memo(pool, 'all', () => [...pool, ...byPop(type, dedupe(all.filter(x => !nlSet.has(x.c) && !keys.has(titleKey(x.n))), nlSet))]);
}

// Eén rij (categorie of samengevoegde categorieën, bijv. "Bioscoop" + "Bioscoop HQ"), populairste links
async function catList(type, all, catIds) {
  const [nlSet, kids] = await Promise.all([nlCatSet(type), loadKids(type)]);
  const ids = new Set(catIds.split(','));
  const isNL = [...ids].some(id => nlSet.has(id));
  const keys = isNL ? null : await nlKeys(type);
  return memo(all, `cat:${catIds}:${nf.v}:${viewsVersion}:${kids}`, () => {
    let items = dedupe(all.filter(x => ids.has(x.c)), nlSet);
    if (keys) items = items.filter(x => !keys.has(titleKey(x.n)));
    return byPop(type, items);
  });
}

// Categorieën voor Films en Series: HQ/TEST-varianten samengevoegd, bekende diensten bovenaan, kinderen onderaan
const ROW_ORDER = {
  vod: [/^BIOSCOOP$/, /^NETFLIX$/, /^VIDEOLAND$/, /^DISNEY\+$/, /^AMAZON PRIME$/, /^HBO MAX$/, /^PATHE THUIS$/, /^SKY ?SHOWTIME$/, /^APPLE TV\+$/, /^VIAPLAY$/, /^NPO\+/, /GESPROKEN/, /^PARAMOUNT/, /KLASSIEKERS|IMDB/, /^MOVIES/, /^OLD BUT GOLD/, /^LIONSGATE/],
  series: [/^NETFLIX$/, /^VIDEOLAND$/, /^SERIES$/, /^NPO\+/, /HBO/, /^DISNEY\+$/, /APPLE|AMAZON/, /^SKY ?SHOWTIME$/, /^VIAPLAY$/, /^CANAL\+/, /^PARAMOUNT/, /^HULU/, /^DISCOVERY/, /^STARZ/, /^PEACOCK/, /^TV SHOWS/],
};
const KIDS_ROW = /KIDS|KINDER|ANIME|CRUNCHYROLL|SINTERKLAAS|KERST|CARTOON/;
const LOW_ROW = /CAM VERSIE|BLACK|FAITH|WITHLOVE|VUDU|BOX MOVIES|GOOGLE PLAY|FIGHTCLUB|CONCERT|90 DAY|NORDIC/;
async function rowCategories(type) {
  const cats = await categories(type);
  if (type === 'live') return cats;
  return memo(cats, 'rows', () => {
    const base = n => plain(n).toUpperCase().replace(/\(TEST\)|\bQHD\b|\bHQ\b/g, '').replace(/\s+/g, ' ').trim();
    const groups = new Map();
    for (const c of cats) {
      const k = c.code + '|' + base(c.name);
      const g = groups.get(k);
      if (g) g.id += ',' + c.id; else groups.set(k, { ...c, id: c.id, name: base(c.name) });
    }
    const rank = c => {
      const n = c.name;
      if (KIDS_ROW.test(n)) return 900;
      if (LOW_ROW.test(n)) return 500;
      const i = (ROW_ORDER[type] || []).findIndex(re => re.test(n));
      return i >= 0 ? i : 100;
    };
    return [...groups.values()].sort((a, b) => (b.code === 'NL') - (a.code === 'NL') || (a.code === 'NL' ? rank(a) - rank(b) : 0) || a.order - b.order);
  });
}

// Plaatjes aanvullen voor titels zonder (werkend) plaatje: uit de detailinfo van de aanbieder
// Ontbrekend of kapot plaatje: eerst de plaatjes uit de detailinfo van de aanbieder (alleen een plaatje dat echt laadt),
// anders de poster opzoeken bij JustWatch op titel en jaar. De uitkomst wordt per titel onthouden.
async function imageOk(u) {
  if (!/^https?:\/\//.test(u || '')) return false;
  // Harde grens van 6 s (op de telefoon luistert het native verzoek niet altijd naar een afbreek-signaal)
  const check = fetch(u, { signal: AbortSignal.timeout(6000) }).then(r => r.ok && /^image\//.test(r.headers.get('content-type') || ''), () => false);
  return Promise.race([check, new Promise(res => setTimeout(() => res(false), 6500))]);
}
const JW_SEARCH = `query S($q: String!) { popularTitles(country: NL, first: 5, filter: { searchQuery: $q }) {
  edges { node { objectType content(country: NL, language: "nl") { title originalTitle originalReleaseYear posterUrl } } } } }`;
async function justWatchPoster(type, name) {
  const year = +(String(name).match(/\((\d{4})/) || [])[1] || 0;
  const q = tidyTitle(name);
  if (!q) return '';
  const r = await fetch('https://apis.justwatch.com/graphql', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ query: JW_SEARCH, variables: { q } }),
  });
  if (!r.ok) return '';
  const want = type === 'vod' ? 'MOVIE' : 'SHOW';
  const hits = ((await r.json()).data?.popularTitles?.edges || []).map(e => e.node).filter(n => n.content?.posterUrl);
  // Alleen dezelfde titel (Nederlandse of originele naam) telt, liefst met hetzelfde jaar: nooit "een film uit hetzelfde jaar"
  const key = popKey(q);
  const same = n => n.objectType === want && (popKey(n.content.title) === key || popKey(n.content.originalTitle) === key);
  const best = hits.find(n => same(n) && (!year || Math.abs(n.content.originalReleaseYear - year) <= 1))
    || (!year ? null : hits.find(n => same(n) && Math.abs(n.content.originalReleaseYear - year) <= 3));
  return best ? 'https://images.justwatch.com' + best.content.posterUrl.replace('{profile}', 's592').replace('{format}', 'jpg') : '';
}
// Titel zonder jaartal, taal-labels en [haakjes] om op te zoeken
const tidyTitle = n => String(n || '').replace(/\[[^\]]*\]/g, '').replace(/\(\s*\d{4}[^)]*\)/g, '').replace(/\b(NL GESPROKEN|HQ|4K|UHD)\b/gi, '').replace(/\s+/g, ' ').trim();
// Jaartal van een serie = het jaar van de nieuwste aflevering van het laatste seizoen.
// De info van de aanbieder is soms oud (Andy & Melisa: afleveringen "2015"), terwijl de naam wel "(2026)" zegt:
// daarom telt ook het (laatste) jaar in de naam mee, en wint het nieuwste.
const yearIn = d => { const y = +String(d || '').slice(0, 4); return y > 1900 && y <= new Date().getFullYear() + 1 ? y : 0; };
const nameYear = n => Math.max(0, ...[...String(n || '').matchAll(/\b(19\d\d|20\d\d)\b/g)].map(m => yearIn(m[1])));
function seriesYear(info, name) {
  const eps = info?.episodes || {};
  const last = Object.keys(eps).filter(k => Number(k) > 0).sort((a, b) => a - b).pop();
  const air = Math.max(0, ...(eps[last] || []).map(e => yearIn(e.info?.air_date || e.info?.releasedate)),
    ...(Array.isArray(info?.seasons) ? info.seasons : []).filter(s => String(s.season_number) === String(last)).map(s => yearIn(s.air_date)));
  const i = Array.isArray(info?.info) ? {} : info?.info || {};
  return Math.max(air, nameYear(name)) || yearIn(i.releaseDate || i.release_date) || 0;
}
// Groepsvragen (jaartallen, plaatjes, gids op de kaarten) hooguit ~2 s laten wachten: wat dan nog niet binnen is,
// komt op de achtergrond binnen en vraagt de app later nog eens. Anders houden ze de (maar 6) verbindingen van de
// browser minutenlang bezet (achtergrondwerk mag maar ~20 per minuut) en blijft alles laden, ook Instellingen.
const soon = (p, ms = 2000) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
async function seriesYears(ids, names = {}) {
  const out = {};
  await soon(Promise.all(ids.slice(0, 16).map(async id => {
    try { out[id] = seriesYear(await cached('si:' + id, () => api({ action: 'get_series_info', series_id: id, _bg: 1, _tag: 'si:' + id }), true), names[id]); } catch { out[id] = 0; }
  })));
  return out;
}

// ---------- Extra bij een film/serie: IMDb-score en "lijkt op" (via JustWatch), alleen titels die wij ook hebben ----------
const JW_EXTRA = `query S($q: String!) { popularTitles(country: NL, first: 5, filter: { searchQuery: $q }) {
  edges { node { objectType content(country: NL, language: "nl") { title originalTitle originalReleaseYear scoring { imdbScore imdbVotes } }
    ... on Movie { similarTitlesV2(country: NL, first: 30) { edges { node { objectType content(country: NL, language: "nl") { title originalTitle } } } } }
    ... on Show { similarTitlesV2(country: NL, first: 30) { edges { node { objectType content(country: NL, language: "nl") { title originalTitle } } } } }
  } } } }`;
async function titleExtra(type, name) {
  const q = tidyTitle(name), year = +(String(name).match(/\((\d{4})/) || [])[1] || 0;
  if (!q) return { imdb: 0, similar: [] };
  const jw = await cached(`jwx:${type}:${popKey(name)}`, async () => {
    const r = await fetch('https://apis.justwatch.com/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000), body: JSON.stringify({ query: JW_EXTRA, variables: { q } }) });
    if (!r.ok) throw new Error('JustWatch ' + r.status);
    const want = type === 'vod' ? 'MOVIE' : 'SHOW', key = popKey(q);
    const hits = ((await r.json()).data?.popularTitles?.edges || []).map(e => e.node);
    const same = n => n.objectType === want && (popKey(n.content?.title) === key || popKey(n.content?.originalTitle) === key);
    const hit = hits.find(n => same(n) && (!year || Math.abs((n.content.originalReleaseYear || 0) - year) <= 1)) || hits.find(same);
    if (!hit) return { imdb: 0, votes: 0, similar: [] };
    return {
      imdb: hit.content.scoring?.imdbScore || 0, votes: hit.content.scoring?.imdbVotes || 0,
      similar: (hit.similarTitlesV2?.edges || []).map(e => e.node).filter(n => n.objectType === want).map(n => [n.content.title, n.content.originalTitle]),
    };
  }, true);
  // "Lijkt op" koppelen aan onze eigen titels (Nederlandse lijst, populairste versie)
  const pool = await nlPool(type);
  const byKey = memo(pool, 'popkeys', () => { const m = new Map(); for (const x of pool) { const k = popKey(x.n); if (!m.has(k)) m.set(k, x); } return m; });
  const own = popKey(name), similar = [];
  for (const [t, o] of jw.similar || []) {
    const x = byKey.get(popKey(t)) || byKey.get(popKey(o));
    if (x && popKey(x.n) !== own && !similar.includes(x) && !isKid(type, x)) similar.push(x);
  }
  return { imdb: jw.imdb, votes: jw.votes, similar: similar.slice(0, 20) };
}

// Titels die de app meestuurt (om op te zoeken als de aanbieder zelf geen naam in de info heeft)
const artNames = s => { try { const o = JSON.parse(s || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };
async function artFor(type, ids, names = {}) {
  const out = {};
  await soon(Promise.all(ids.slice(0, 24).map(async id => {
    try {
      out[id] = await cached(`art3:${type}:${id}`, async () => {
        const j = type === 'vod'
          ? await cached('vi:' + id, () => api({ action: 'get_vod_info', vod_id: id, _bg: 1, _tag: 'vi:' + id }), true)
          : await cached('si:' + id, () => api({ action: 'get_series_info', series_id: id, _bg: 1, _tag: 'si:' + id }), true);
        const i = Array.isArray(j.info) ? {} : j.info || {};
        const tries = [...new Set((type === 'vod' ? [i.movie_image, i.cover_big] : [i.cover]).map(fixIcon).filter(Boolean))];
        for (const u of tries) if (await imageOk(u)) return u;
        const jw = await Promise.race([justWatchPoster(type, names[id] || i.name || i.o_name || '').catch(() => ''), new Promise(res => setTimeout(() => res(''), 9000))]);
        if (jw) return jw;
        // Laatste kans: een liggende foto uit de info (alleen als die echt laadt)
        for (const u of [...new Set((i.backdrop_path || []).map(fixIcon))].filter(u => u && !tries.includes(u)).slice(0, 2)) if (await imageOk(u)) return u;
        return '';
      }, true, 7 * 864e5);
    } catch { out[id] = ''; }
  })));
  return out;
}

// ---------- Ondertitels van internet: OpenSubtitles (via de openbare Stremio-dienst, zonder account) ----------
// Heeft een film of aflevering zelf geen (Nederlandse) ondertitel, dan deze. Eerst het IMDb-nummer opzoeken
// (JustWatch), dan per taal een paar ondertitels. Nederlands en Engels.
const JW_IDS = `query S($q: String!) { popularTitles(country: NL, first: 8, filter: { searchQuery: $q }) {
  edges { node { objectType content(country: NL, language: "nl") { title originalTitle originalReleaseYear externalIds { imdbId tmdbId } } } } } }`;
const SUB_HOST = /^https:\/\/[\w.-]+\.strem\.io\//;
async function imdbOf(type, name, year, tmdb) {
  return (await extIdsOf(type, name, year, tmdb)).imdb;
}
// IMDb- en TMDB-nummer via JustWatch (het TMDB-nummer van de aanbieder klopt soms niet, dat van JustWatch wel)
async function extIdsOf(type, name, year, tmdb) {
  const q = tidyTitle(name); if (!q) return {};
  year = Number(year) || nameYear(name);
  return cached(`ids:${type}:${popKey(name)}:${year}:${tmdb || ''}`, async () => {
    const r = await fetch('https://apis.justwatch.com/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000), body: JSON.stringify({ query: JW_IDS, variables: { q } }) });
    if (!r.ok) throw new Error('JustWatch ' + r.status);
    const want = type === 'series' ? 'SHOW' : 'MOVIE';
    const hits = ((await r.json()).data?.popularTitles?.edges || []).map(e => e.node).filter(n => n.objectType === want && n.content?.externalIds?.imdbId);
    const key = popKey(q);
    const same = n => popKey(n.content.title || '') === key || popKey(n.content.originalTitle || '') === key;
    const near = n => !year || Math.abs((n.content.originalReleaseYear || 0) - year) <= 1;
    const hit = (tmdb && hits.find(n => String(n.content.externalIds.tmdbId) === String(tmdb))) || hits.find(n => same(n) && near(n)) || (!year && hits.find(same));
    return hit ? { imdb: hit.content.externalIds.imdbId, tmdb: String(hit.content.externalIds.tmdbId || '') } : {};
  }, true);
}

// ---------- Intro, recap en aftiteling per aflevering (voor "Intro overslaan" en "Volgende aflevering") ----------
// Twee gratis databases waar kijkers de precieze tijden invullen: TheIntroDB (via TMDB-nummer) en IntroDB (via IMDb).
// Antwoord in seconden: { recap: [van, tot] | null, intro: [van, tot] | null, credits: van | null, post: bool }.
// Onbekend = null: dan geen knop (liever geen knop dan een sprong naar de verkeerde plek).
async function episodeSegments(name, year, tmdb, season, episode) {
  const s = Number(season) || 1, e = Number(episode) || 0;
  if (!e) return {};
  const ids = await extIdsOf('series', name, year, tmdb).catch(() => ({}));
  const tm = ids.tmdb || tmdb, im = ids.imdb;
  if (!tm && !im) return {};
  return cached(`segs:${tm || ''}:${im || ''}:${s}:${e}`, async () => {
    const get = u => fetch(u, { headers: { 'user-agent': 'tv-app' }, signal: AbortSignal.timeout(8000) }).then(r => r.ok ? r.json() : null).catch(() => null);
    const [a, b] = await Promise.all([
      tm ? get(`https://api.theintrodb.org/v2/media?tmdb_id=${tm}&season=${s}&episode=${e}`) : null,
      im ? get(`https://api.introdb.app/segments?imdb_id=${im}&season=${s}&episode=${e}`) : null,
    ]);
    if (!a && !b) throw new Error('intro-databases niet bereikbaar'); // niet onthouden, later opnieuw
    const fromA = k => { const x = (a?.[k] || [])[0]; return x ? [(x.start_ms || 0) / 1000, x.end_ms == null ? null : x.end_ms / 1000] : null; };
    const fromB = k => { const x = b?.[k]; return x ? [(x.start_ms || 0) / 1000, x.end_ms == null ? null : x.end_ms / 1000] : null; };
    // Een stuk telt als het 3 s tot 4 min duurt en in de eerste 20 minuten zit
    const ok = r => r && r[1] != null && r[1] - r[0] >= 3 && r[1] - r[0] <= 240 && r[1] <= 1200;
    const pick = (...l) => l.find(ok) || null;
    const credA = fromA('credits'), credB = fromB('outro');
    return {
      recap: pick(fromA('recap'), fromB('recap')),
      intro: pick(fromA('intro'), fromB('intro')),
      credits: credA?.[0] > 300 ? credA[0] : credB?.[0] > 300 ? credB[0] : null,
      post: !!(b?.post_credits || a?.post_credits?.length),
    };
  }, true);
}
async function subtitleList(type, name, year, tmdb, season, episode) {
  const imdb = await imdbOf(type, name, year, tmdb).catch(() => '');
  if (!imdb) return [];
  const id = type === 'series' ? `series/${imdb}:${Number(season) || 1}:${Number(episode) || 1}` : `movie/${imdb}`;
  const list = await cached('osub:' + id, async () => {
    const r = await fetch(`https://opensubtitles-v3.strem.io/subtitles/${id}.json`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('ondertitels ' + r.status);
    return (await r.json()).subtitles || [];
  }, true);
  const out = [], per = { nl: 0, en: 0 };
  for (const s of list) {
    const lang = /^(nld|dut)$/.test(s.lang) ? 'nl' : s.lang === 'eng' ? 'en' : '';
    if (!lang || per[lang] >= 4 || !SUB_HOST.test(s.url || '')) continue;
    per[lang]++; out.push({ lang, url: s.url });
  }
  return out;
}

// ---------- Nu op tv: per zender wat er nu is en wat er hierna komt (voor de kaarten bij Live TV) ----------
async function epgNow(ids) {
  const out = {};
  let late = true;
  await soon(Promise.all(ids.slice(0, 24).map(async id => {
    try {
      const j = await cached('epg:' + id, () => api({ action: 'get_short_epg', stream_id: id, limit: 4, _bg: 1, _tag: 'epg:' + id }));
      const l = (j.epg_listings || []).map(e => ({ t: decodeB64(e.title), s: Number(e.start_timestamp), e: Number(e.stop_timestamp) }));
      const now = Date.now() / 1000, i = l.findIndex(x => x.s <= now && x.e > now);
      if (i >= 0) out[id] = { t: l[i].t, s: l[i].s, e: l[i].e, n: l.slice(i + 1).find(x => x.t && x.t !== l[i].t)?.t || '' };
    } catch {}
  })).then(() => { late = false; }));
  if (late) out._late = 1; // niet alles binnen: de app vraagt de rest later nog eens
  return out;
}

// ---------- Live: één beste versie per zender, ingedeeld in kopjes ----------
// Gemeten (okt 2026): niets is echt 4K/8K/16K. Odido = 1080p50 H.264 ~6,6 Mbps (beste en werkt overal),
// "HD Nederland" = 1080p50 HEVC ~2,5 Mbps, 16K/4K/8K = 1080p ~2-3 Mbps, SD = 540p.
function sourceRank(catName) {
  const n = plain(catName).toUpperCase();
  if (/ODIDO/.test(n)) return 10;
  if (/^SD\b/.test(n)) return 1;
  if (/^(HD|FHD)\b/.test(n)) return 6;
  if (/^(16K|4K|UHD)\b/.test(n)) return 5;
  if (/^8K\b/.test(n)) return 4;
  return 3;
}
const isQualityCat = name => /^(16K|8K|4K|UHD|FHD|HD|SD)\b/i.test(plain(name).trim()) || /^ODIDO$/i.test(plain(name).trim());

const MAIN_ORDER = ['NPO1', 'NPO2', 'NPO3', 'RTL4', 'RTL5', 'SBS6', 'RTL7', 'RTL8', 'NET5', 'VERONICA', 'SBS9', 'RTLZ', 'NPOPOLITIEKENNIEUWS', 'NPO1EXTRA', 'NPO2EXTRA'];
const TOPICS = [
  ['Nederlandse zenders', (n) => /^(NPO|RTL|SBS|NET 5|VERONICA|VTV|SBS9)\b/.test(n) && !/SPORT|EVENT/.test(n)],
  ['ESPN & Ziggo Sport', (n) => /ESPN|ZIGGO/.test(n)],
  ['Voetbal', (n, c) => /VOETBAL|FOOTBALL|EREDIVISIE|KEUKEN ?KAMPIOEN|CHAMPIONS|FEYENOORD|AJAX|PSV/.test(n + ' ' + c)],
  ['Formule 1 & racing', (n, c) => /\bF1\b|FORMUL|RACING|MOTOGP|NASCAR|INDYCAR/.test(n + ' ' + c)],
  ['DAZN & Viaplay', (n, c) => /DAZN|VIAPLAY/.test(n + ' ' + c)],
  ['Meer sport', (n, c) => /SPORT|EUROSPORT|FIGHT|UFC|GLORY|PPV|DARTS|TENNIS|GOLF|LIVE EVENT/.test(n + ' ' + c)],
  ['Films & series', (n, c) => /FILM|MOVIE|SERIE|HBO|VIDEOLAND|RAKUTEN|CINE|STAR ?CHANNEL|NETFLIX|SKYSHOWTIME/.test(n + ' ' + c)],
  ['Kids', (n, c) => /KIDS|NICK|JUNIOR|CARTOON|BOOMERANG|ZAPP|BABY|DISNEY|KINDER/.test(n + ' ' + c)],
  ['Documentaires', (n, c) => /DOCU|DISCOVERY|NAT ?GEO|NATIONAL GEO|HISTORY|ANIMAL|TLC|INVESTIGATION|CRIME/.test(n + ' ' + c)],
  ['Muziek & radio', (n, c) => /MUSIC|MUZIEK|RADIO|MTV|TMF|SLAM|538|QMUSIC|XITE|STINGRAY/.test(n + ' ' + c)],
  ['Regionaal', (n, c) => /REGIO|OMROEP|RTV|TV WEST|TV NOORD|BRABANT|GELDERLAND|AT5|FRYSLAN|DRENTHE|RIJNMOND|ZEELAND|LIMBURG|FLEVOLAND|BUITENLAND|BVN/.test(n + ' ' + c)],
  ['24/7 zenders', (n, c) => /ENJOY|24\/7|NONSTOP/.test(c)],
];
// Losse uitzendingen ("Feyenoord - Ajax", "2026 4 Post-Race Show") na de vaste zenders
const isEvent = n => /\s-\s|^LIVE\b|^\d{4}\s|^\d{1,2}[-/.]\d{1,2}\b|PERSCONFERENTIE|EVENT ONLY|\bVS\.?\b/i.test(n);
// Vaste zenders (die bij meerdere bronnen bestaan) eerst, losse extra kanalen daarna, uitzendingen als laatste
const natural = (a, b) => isEvent(a.n) - isEvent(b.n) || ((b.alt?.length >= 2) - (a.alt?.length >= 2)) || a.n.localeCompare(b.n, 'nl', { numeric: true, sensitivity: 'base' });

// Alle versies van een zender samenvoegen; de beste bron eerst, de rest als reserve (alt)
function mergeChannels(entries) {
  const groups = new Map();
  for (const { x, cat } of entries) {
    const key = chanKey(x.raw);
    if (!key) continue;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, versions: [], cats: new Set() });
    g.versions.push({ x, rank: sourceRank(cat.name) });
    if (!isQualityCat(cat.name)) g.cats.add(plain(cat.name).toUpperCase());
  }
  return [...groups.values()].map(g => {
    g.versions.sort((a, b) => b.rank - a.rank);
    const best = g.versions[0].x;
    const icon = (g.versions.find(v => v.x.i) || g.versions[0]).x.i;
    // Naam: liefst de "volledige" schrijfwijze ("ESPN 1" i.p.v. "ESPN")
    const named = g.versions.find(v => channelName(v.x.raw).toUpperCase().replace(/[^A-Z0-9+]+/g, '') === g.key) || g.versions[0];
    return { key: g.key, cats: [...g.cats].join(' '), item: { id: best.id, n: channelName(named.x.raw) || best.n, i: icon, alt: g.versions.slice(1, 6).map(v => v.x.id) } };
  });
}

async function liveHome() {
  const [all, cats] = await Promise.all([list('live'), categories('live')]);
  return memo(all, 'home:' + viewsVersion, () => {
    const catById = new Map(cats.map(c => [c.id, c]));
    const nl = all.map(x => ({ x, cat: catById.get(x.c) })).filter(e => e.cat && e.cat.code === 'NL');
    const merged = mergeChannels(nl);
    const rows = new Map(TOPICS.map(([t]) => [t, []]));
    rows.set('Meer zenders', []);
    for (const m of merged) {
      const n = m.item.n.toUpperCase();
      const topic = (TOPICS.find(([, test]) => test(n, m.cats)) || ['Meer zenders'])[0];
      rows.get(topic).push(m.item);
    }
    const main = rows.get('Nederlandse zenders');
    main.sort((a, b) => {
      const ia = MAIN_ORDER.indexOf(chanKey(a.n)), ib = MAIN_ORDER.indexOf(chanKey(b.n));
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || natural(a, b);
    });
    // Binnen een kopje (ESPN, Ziggo Sport …): de nu meest bekeken zenders eerst
    const watched = x => viewTrend('live:' + x.id) + (x.alt || []).reduce((s, id) => s + viewTrend('live:' + id), 0);
    for (const [t, l] of rows) if (t !== 'Nederlandse zenders') l.sort((a, b) => watched(b) - watched(a) || natural(a, b));
    const countries = new Map();
    for (const c of cats) if (c.code !== 'NL' && c.code !== 'OVERIG') countries.set(c.code, (countries.get(c.code) || 0) + 1);
    return {
      nl: [...rows].filter(([, l]) => l.length).map(([title, items]) => ({ title, items })),
      countries: [...countries].map(([code, n]) => ({ code, n })),
    };
  });
}

// ---------- Sport vandaag: alle wedstrijden, races en gevechten van vandaag op de Nederlandse sportzenders ----------
// Uit de programmagids van de sportzenders (ESPN, Ziggo Sport, Viaplay, DAZN …); herhalingen en studio-praat eruit.
const SPORT_TOPIC = /ESPN|ZIGGO|VOETBAL|FORMULE|RACING|DAZN|VIAPLAY|SPORT/i;
const NO_SPORT = /herhaling|samenvatting|highlights|replay|\(r\)|magazine|studio|journaal|nieuws|teleshop|programma|gesloten|einde uitzending|to be announced|tba$|vandaag|dit was|weekend|legends|iconic|voorbeschouwing|nabeschouwing|preview|review|documentaire|podcast|^ziggo( sport)?( tv)?$|^espn\s*\d*$|^viaplay|^dazn$/i;
let sportCache = null;
async function sportToday() {
  if (sportCache && Date.now() - sportCache.t < 30 * 60e3) return sportCache.data; // hooguit eens per half uur (36 gids-vragen)
  const home = await liveHome();
  const chans = home.nl.filter(r => SPORT_TOPIC.test(r.title)).flatMap(r => r.items).slice(0, 36);
  const now = Date.now() / 1000, end = new Date(); end.setHours(23, 59, 59, 999);
  const out = [];
  for (let i = 0; i < chans.length; i += 6) {
    await Promise.all(chans.slice(i, i + 6).map(async ch => {
      try {
        const j = await api({ action: 'get_short_epg', stream_id: ch.id, limit: 16, _bg: 1 });
        for (const e of j.epg_listings || []) {
          const s = Number(e.start_timestamp), en = Number(e.stop_timestamp), t = decodeB64(e.title).trim();
          if (!t || en < now || s > end.getTime() / 1000 || en - s < 20 * 60 || NO_SPORT.test(t)) continue;
          out.push({ s, e: en, t, d: decodeB64(e.description).slice(0, 160), ch: { id: ch.id, n: ch.n, i: ch.i, alt: ch.alt } });
        }
      } catch {}
    }));
  }
  // Zelfde uitzending op meerdere zenders: één keer (eerste zender)
  const seen = new Set();
  const data = out.sort((a, b) => a.s - b.s || a.ch.n.localeCompare(b.ch.n))
    .filter(x => { const k = x.t.toLowerCase() + '|' + x.s; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 80);
  sportCache = { t: Date.now(), data };
  return data;
}

// Ander land: kwaliteitscategorieën (8K/4K/HD/SD …) worden één rij "Zenders" met per zender de beste versie
async function liveCountry(code) {
  const [all, cats] = await Promise.all([list('live'), categories('live')]);
  return memo(all, 'country:' + code, () => {
    const mine = cats.filter(c => c.code === code);
    const ids = new Set(mine.map(c => c.id));
    const byCat = new Map(mine.map(c => [c.id, []]));
    for (const x of all) if (ids.has(x.c)) byCat.get(x.c).push(x);
    const quality = mine.filter(c => isQualityCat(c.name));
    const rows = [];
    if (quality.length) {
      const merged = mergeChannels(quality.flatMap(c => byCat.get(c.id).map(x => ({ x, cat: c }))));
      rows.push({ title: 'Zenders', items: merged.map(m => m.item).sort(natural) });
    }
    for (const c of mine) {
      if (isQualityCat(c.name)) continue;
      const merged = mergeChannels(byCat.get(c.id).map(x => ({ x, cat: c })));
      if (merged.length) rows.push({ title: plain(c.name), items: merged.map(m => m.item) });
    }
    return rows;
  });
}

// ---------- Zoeken: beste match, nieuwste of meest bekeken; Nederlands gaat voor ----------
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
// Zoekvorm (zoekterm én titels): accenten weg, æ→ae, œ→oe, ß→ss, ø→o, & → and (en "en" = "and"), leestekens → spatie.
// Zo vindt "spider man" en "spiderman" ook "Spider-Man", "mission impossible" "Mission: Impossible", "aeon flux" "Æon Flux".
const LIG = { 'æ': 'ae', 'œ': 'oe', 'ß': 'ss', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ł': 'l', 'ı': 'i' };
const ROMAN = { ii: 2, iii: 3, iv: 4, vi: 6, vii: 7, viii: 8 };
const snorm = s => {
  let t = String(s || '').toLowerCase();
  t = /[^\x00-\x7f]/.test(t) ? t.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[æœßøđðþłı]/g, c => LIG[c]).replace(/&/g, ' and ').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    : (t.indexOf('&') < 0 ? t : t.replace(/&/g, ' and ')).replace(/[^a-z0-9]+/g, ' ');
  t = t.trim();
  // Romeinse cijfers achter een woord als cijfer: "frozen ii" = "frozen 2", "rocky iv" = "rocky 4"
  if (t.indexOf(' i') >= 0 || t.indexOf(' v') >= 0) t = t.replace(/ (ii|iii|iv|vi|vii|viii)(?= |$)/g, (m, r) => ' ' + ROMAN[r]);
  return t.indexOf('en') < 0 ? t : t.replace(/\ben\b/g, 'and');
};
const YEAR_ONLY = /^ (19|20)\d\d$/;
function matchScore(name, needle) { return matchFolded(snorm(name), needle); }
// n en needle allebei in zoekvorm. Ook zonder spaties vergelijken ("spiderman" = "spider man")
function matchFolded(n, needle) {
  if (n === needle) return 100;
  if (n.startsWith(needle)) return YEAR_ONLY.test(n.slice(needle.length)) ? 95 : 85;
  const i = n.indexOf(needle);
  if (i > 0) return n[i - 1] === ' ' ? 70 : 45;
  const nc = needle.indexOf(' ') < 0 ? needle : needle.replace(/ /g, '');
  if (nc.length >= 3) {
    const c = n.replace(/ /g, '');
    if (c === nc) return 98;
    if (c.startsWith(nc)) return 80;
    if (c.includes(nc)) return 40;
  }
  const words = needle.split(' ');
  // Losse letters alleen als heel woord ("m a s h" niet in elke titel met een m, a, s en h)
  return words.length > 1 && words.every(w => w.length > 1 ? n.includes(w) : (' ' + n + ' ').includes(' ' + w + ' ')) ? 30 : 0;
}

// ---- Tikfouten: "zigo sprot" vindt toch "Ziggo Sport" ----
// Afstand tussen twee woorden (letters vervangen/toevoegen/weglaten/omdraaien), stopt vroeg boven max
// (drie hergebruikte rijen in plaats van steeds nieuwe lijstjes: dit draait voor tienduizenden woorden per zoekopdracht)
let edRows = [new Int32Array(64), new Int32Array(64), new Int32Array(64)];
function editDistance(a, b, max) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  if (edRows[0].length <= lb) edRows = [0, 1, 2].map(() => new Int32Array(lb * 2 + 2));
  let [prev2, prev, cur] = edRows;
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    const ai = a.charCodeAt(i - 1), ap = i > 1 ? a.charCodeAt(i - 2) : -1;
    cur[0] = i; let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const bj = b.charCodeAt(j - 1);
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ai === bj ? 0 : 1));
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && ap === bj) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v; if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    const r = prev2; prev2 = prev; prev = cur; cur = r;
  }
  return prev[lb];
}
const maxTypos = len => len >= 7 ? 2 : len >= 4 ? 1 : 0;
// Zoekindex per lijst (één keer opgebouwd, in stukjes zodat de telefoon niet hapert): alle namen in zoekvorm,
// achter elkaar in één lange tekst (met en zonder spaties; zoeken = één snelle indexOf), plus woord → items voor tikfouten
// Even loslaten zodat scherm en vinger voorgaan (pc: setImmediate; telefoon: MessageChannel, zonder de 4 ms van setTimeout)
const pause = typeof setImmediate === 'function' ? () => new Promise(r => setImmediate(r))
  : typeof MessageChannel === 'function' ? (() => { const ch = new MessageChannel(), q = []; ch.port1.onmessage = () => q.shift()?.(); return () => new Promise(r => { q.push(r); ch.port2.postMessage(0); }); })()
  : () => new Promise(r => setTimeout(r, 0));
function searchIndex(type, arr) {
  return memo(arr, 'idx', async () => {
    const n = arr.length, CH = 6000, names = new Array(n), comp = new Array(n), starts = new Int32Array(n), cstarts = new Int32Array(n);
    let pos = 1, cpos = 1;
    for (let i = 0; i < n; i++) {
      if (i % CH === CH - 1) await pause();
      const s = snorm(type === 'live' ? channelName(arr[i].raw) : arr[i].n), c = s.indexOf(' ') < 0 ? s : s.replace(/ /g, '');
      names[i] = s; comp[i] = c; starts[i] = pos; cstarts[i] = cpos; pos += s.length + 1; cpos += c.length + 1;
    }
    await pause();
    const idx = { names, big: '\n' + names.join('\n') + '\n', bigC: '\n' + comp.join('\n') + '\n', starts, cstarts, keys: new Array(n), fuzzy: new Map() };
    // Woordenlijst voor tikfouten daarna op de achtergrond (zoeken hoeft daar niet op te wachten)
    idx.tokP = (async () => {
      const tok = new Map();
      for (let i = 0; i < n; i++) {
        if (i % CH === CH - 1) await pause();
        const ws = names[i].split(' ');
        for (let k = 0; k < ws.length; k++) { const w = ws[k]; if (w.length < 2 || ws.indexOf(w) < k) continue; const l = tok.get(w); if (l) l.push(i); else tok.set(w, [i]); }
      }
      idx.tok = tok; idx.words = [...tok.keys()];
    })();
    return idx;
  });
}
// Welk item hoort bij plek p in de lange tekst (binair zoeken)
function idxAt(starts, p) { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= p) lo = m; else hi = m - 1; } return lo; }
// Alle items die bij de zoekterm passen, met score. Eén teken: alleen titels die zo heten of zo beginnen ("M", "9")
function scanIndex(idx, needle) {
  const cand = new Set(), { big, bigC, starts, cstarts } = idx;
  const each = (hay, st, s, off = 0) => { for (let p = hay.indexOf(s); p >= 0; p = hay.indexOf(s, p + 1)) cand.add(idxAt(st, p + off)); };
  if (needle.length === 1) { each(big, starts, '\n' + needle + ' ', 1); each(big, starts, '\n' + needle + '\n', 1); }
  else {
    each(big, starts, needle);
    const nc = needle.replace(/ /g, '');
    if (nc.length >= 3) each(bigC, cstarts, nc);
    const words = needle.split(' ');
    if (words.length > 1) {
      const longest = words.reduce((a, b) => b.length > a.length ? b : a), extra = new Set();
      // Alleen losse letters ("m a s h"): alleen waar die letter een heel woord is
      for (const pat of longest.length > 1 ? [longest] : [' ' + longest + ' ', '\n' + longest + ' ']) for (let p = big.indexOf(pat); p >= 0; p = big.indexOf(pat, p + 1)) extra.add(idxAt(starts, p + (pat[0] === '\n' ? 1 : 0)));
      for (const i of extra) if (!cand.has(i) && matchFolded(idx.names[i], needle)) cand.add(i);
    }
  }
  const out = [];
  for (const i of cand) { const s = matchFolded(idx.names[i], needle); if (s) out.push([i, s]); }
  return out;
}
// Async en in stukjes: op de telefoon blijft het scherm zo vloeiend terwijl hij tikfouten zoekt
async function fuzzyHits(idx, needle) {
  if (idx.fuzzy.has(needle)) return idx.fuzzy.get(needle);
  const parts = needle.split(' ').filter(w => w.length >= 2);
  let result = null, work = 0;
  const tick = () => ++work % 20000 === 0;
  // Woorden per lengte (eenmalig per index): alleen woorden van ongeveer dezelfde lengte gaan langs de tikfoutentest
  const byLen = idx.byLen ||= idx.words.reduce((m, w) => { const l = m.get(w.length); if (l) l.push(w); else m.set(w.length, [w]); return m; }, new Map());
  for (const t of parts) {
    // Getallen nooit met tikfouten ("1917" is niet "1997")
    const d = /\d/.test(t) ? 0 : maxTypos(t.length), set = new Set(), add = w => { for (const i of idx.tok.get(w)) set.add(i); };
    for (const w of idx.words) {
      if (tick()) await pause();
      if (w.startsWith(t)) add(w);
      // Deel van een aan elkaar geschreven woord ("roof" in "diamantroof")
      else if (t.length >= 4 && !/\d/.test(t) && w.length > t.length && w.includes(t)) add(w);
      // Begin van een langer woord met één tikfout ("zigo" → "ziggosport")
      else if (d && w.length > t.length + 1 && t.length >= 4 && editDistance(t, w.slice(0, t.length), 1) <= 1) add(w);
    }
    if (d) for (let L = t.length - d; L <= t.length + d; L++) for (const w of byLen.get(L) || []) { if (tick()) await pause(); if (!w.startsWith(t) && editDistance(t, w, d) <= d) add(w); }
    result = result ? new Set([...result].filter(i => set.has(i))) : set;
    if (!result.size) break;
  }
  const out = result ? [...result] : [];
  if (idx.fuzzy.size > 200) idx.fuzzy.clear();
  idx.fuzzy.set(needle, out);
  return out;
}

// ---- Hoe vaak iets in deze app bekeken is (alle profielen samen). De aanbieder geeft geen kijkcijfers. ----
const VIEWS = path.join(DATA, 'views2.json');
const views = readJSON(VIEWS, {});
let viewsTimer;
function addView(k, item) {
  const v = views[k] ||= { c: 0, ts: [] };
  v.c++;
  v.ts = [...v.ts.filter(t => Date.now() - t < 14 * 864e5), Date.now()].slice(-100);
  if (item && item.n) v.item = Object.fromEntries(Object.entries(item).filter(([key, val]) => ['id', 'n', 'i', 'alt', 'e', 'b', 'p', 'c', 'r', 'a'].includes(key) && val != null && val !== ''));
  clearTimeout(viewsTimer);
  viewsTimer = setTimeout(() => writeJSON(VIEWS, views), 2000);
  // Gesorteerde lijsten hoogstens elke 5 minuten opnieuw ordenen (scheelt rekenwerk)
  if (Date.now() - lastBump > 5 * 60e3) { viewsVersion++; lastBump = Date.now(); }
}
let viewsVersion = 0, lastBump = 0;
const viewCount = k => views[k]?.c || 0;
const viewTrend = k => { const v = views[k]; if (!v) return 0; const now = Date.now(); return v.ts.reduce((a, t) => a + Math.pow(0.5, (now - t) / (2 * 864e5)), 0); };

// Top 10 van dit moment: recent kijken telt zwaarder (live: per 6 uur half zo zwaar, films/series per 2 dagen).
// Te weinig gekeken? Dan aangevuld met de grootste Nederlandse zenders / best beoordeelde nieuwe titels.
async function top10(type) {
  const now = Date.now(), half = type === 'live' ? 6 * 3600e3 : 2 * 864e5;
  const trending = Object.entries(views)
    .filter(([k, v]) => k.startsWith(type + ':') && v.item)
    .map(([, v]) => ({ item: v.item, s: v.ts.reduce((a, t) => a + Math.pow(0.5, (now - t) / half), 0) }))
    .filter(x => x.s > 0.05).sort((a, b) => b.s - a.s).map(x => x.item);
  let fill = [];
  if (type === 'live') {
    const h = await liveHome();
    fill = [...(h.nl[0]?.items || []).slice(0, 6), ...(h.nl.find(r => /ESPN/.test(r.title))?.items || []).filter(x => x.alt?.length >= 2).slice(0, 4)];
  } else {
    // Wat in Nederland nu het meest bekeken wordt (Netflix Top 10 NL + kijken in deze app)
    const kids = new Set((await categories(type)).filter(c => c.code === 'NL' && KIDS_ROW.test(plain(c.name).toUpperCase())).map(c => c.id));
    return (await nlPool(type)).filter(x => x.i && !kids.has(x.c) && !isKid(type, x)).slice(0, 10);
  }
  // Zelfde titel in andere versie (HQ, NL gesproken, …) maar één keer
  const keyOf = x => fold(x.n).replace(/\[[^\]]*\]|\b(hq|4k|uhd|nl gesproken)\b/g, '').replace(/[^a-z0-9]+/g, '');
  const seen = new Set(), out = [];
  for (const x of [...trending, ...fill]) { const k = keyOf(x); if (seen.has(k)) continue; seen.add(k); out.push(x); if (out.length === 10) break; }
  return out;
}

const SEARCH_SKIP = new Set(['AR', 'TR', 'IN', 'IR', 'SO', 'AL', 'KO', 'ASIA', 'RUS', 'SR', 'EXYU']);
async function search(query, sort = 'match') {
  const needle = snorm(query);
  const out = { live: [], vod: [], series: [] };
  if (!needle) return out;
  // Eerst overal precies zoeken; tikfouten alleen als er in totaal weinig gevonden is ("dune 2" vindt de films, dus geen
  // "Danefæ" of "Duke" erbij) en niet bij losse letters ("wall e", "m a s h": dat vindt het precieze zoeken al)
  const exact = {};
  for (const t of ['live', 'vod', 'series']) {
    const catById = new Map((await categories(t)).map(c => [c.id, c]));
    // (telefoon: searchList = de complete lijst pas als de index daarvan klaar is, tot dan de Nederlandse)
    const all = await (typeof searchList === 'function' ? searchList : list)(t);
    const idx = await searchIndex(t, all);
    // Films/series uit Arabische, Turkse, Indiase enz. categorieën niet (populaire titels staan ook in de NL/Engelse lijsten)
    const skip = t === 'live' ? () => false : i => SEARCH_SKIP.has(catById.get(all[i].c)?.code);
    exact[t] = { catById, all, idx, skip, found: scanIndex(idx, needle).filter(([i]) => !skip(i)) };
  }
  const fuzzOk = needle.length >= 2 && !/(^| )\S( |$)/.test(needle) && exact.live.found.length + exact.vod.found.length + exact.series.found.length < 8;
  for (const t of ['live', 'vod', 'series']) {
    const { catById, all, idx, skip } = exact[t];
    const found = exact[t].found;
    // Weinig of niets gevonden? Dan ook met tikfouten zoeken (niet bij één teken: dan alleen precies die titel).
    // Ook dan geen Turkse enz. titels
    if (fuzzOk) {
      const have = new Set(found.map(([i]) => i));
      await idx.tokP;
      for (const i of await fuzzyHits(idx, needle)) if (!have.has(i) && !skip(i)) found.push([i, 25]);
    }
    let hits;
    if (t === 'live') {
      // Per land één beste versie van elke zender
      const byCountry = new Map(), scoreOf = new Map();
      for (const [i, s] of found) {
        const x = all[i], c = catById.get(x.c); if (!c) continue;
        if (!byCountry.has(c.code)) byCountry.set(c.code, []);
        byCountry.get(c.code).push({ x, cat: c });
        scoreOf.set(x.id, s);
      }
      // Bestaat de zender in Nederland, dan alleen de Nederlandse (geen Duitse "Ziggo Sport" ernaast)
      const merged = [...byCountry].map(([code, e]) => [code, mergeChannels(e)]);
      const nlChannelKeys = new Set((merged.find(([code]) => code === 'NL')?.[1] || []).map(m => m.key));
      hits = merged.flatMap(([code, ms]) => ms.filter(m => code === 'NL' || !nlChannelKeys.has(m.key))
        .map(m => ({ ...m.item, nl: code === 'NL' ? 1 : 0, base: Math.max(scoreOf.get(m.item.id) || 0, matchScore(m.item.n, needle)) || 25 })));
    } else {
      // Zelfde titel in meerdere talen/versies: alleen de beste (Nederlandse) versie
      const nlSet = await nlCatSet(t), groups = new Map();
      for (const [i, s] of found) {
        const x = all[i], k = idx.keys[i] ??= titleKey(x.n);
        const g = groups.get(k) || { v: [], s: 0 };
        g.v.push(x); g.s = Math.max(g.s, s); groups.set(k, g);
      }
      looseMerge(groups, (into, from) => { into.v.push(...from.v); into.s = Math.max(into.s, from.s); });
      hits = [...groups.values()].map(g => { const x = bestVersion(g.v.length > 1 ? nicerFirst(g.v) : g.v, nlSet); return { ...x, nl: nlSet.has(x.c) ? 1 : 0, base: g.s }; });
    }
    // Populariteit (duur om uit te rekenen) alleen voor alles als daarop gesorteerd wordt, anders alleen voor de 80 die je ziet
    const pop = sort === 'popular', vOf = x => { x.v = t === 'live' ? viewTrend(`live:${x.id}`) : popScore(t, x); };
    for (const x of hits) { x.score = x.base + x.nl * 12; delete x.base; if (pop) vOf(x); }
    const byMatch = (a, b) => b.score - a.score || a.n.length - b.n.length;
    const cmp = {
      match: byMatch,
      new: (a, b) => (b.a || 0) - (a.a || 0) || byMatch(a, b),
      popular: (a, b) => b.nl - a.nl || b.v - a.v || byMatch(a, b),
    }[sort] || byMatch;
    out[t] = hits.sort(cmp).slice(0, 80);
    if (!pop) out[t].forEach(vOf);
  }
  return out;
}

// ---------- Terugkijken ----------
async function archiveChannels() {
  const [all, cats] = await Promise.all([list('live'), categories('live')]);
  return memo(all, 'archive', () => {
    const nl = new Set(cats.filter(c => c.code === 'NL').map(c => c.id));
    const groups = new Map();
    for (const x of all) {
      if (!x.ar || !nl.has(x.c)) continue;
      const key = chanKey(x.raw);
      const g = groups.get(key);
      if (!g || x.ar > g.days) groups.set(key, { id: x.id, n: channelName(x.raw), i: x.i || g?.i || '', days: x.ar, key });
    }
    return [...groups.values()].sort((a, b) => {
      const ia = MAIN_ORDER.indexOf(a.key), ib = MAIN_ORDER.indexOf(b.key);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.n.localeCompare(b.n, 'nl', { numeric: true });
    }).map(({ key, ...x }) => x);
  });
}
async function archiveDay(id, date) {
  if (!/^\d+$/.test(String(id)) || !/^\d{4}-\d\d-\d\d$/.test(String(date))) return [];
  const key = 'arch:' + id;
  const t = await cached(key, () => api({ action: 'get_simple_data_table', stream_id: id }));
  const hit = cache.get(key); if (hit) hit.t = Math.min(hit.t, Date.now() - TTL + 10 * 60 * 1000); // na 10 min verversen
  const now = Date.now() / 1000;
  return (t.epg_listings || [])
    .filter(e => Number(e.has_archive) === 1 && String(e.start).startsWith(date) && Number(e.start_timestamp) < now)
    .map(e => ({ t: decodeB64(e.title), d: decodeB64(e.description), at: String(e.start).slice(0, 16), s: Number(e.start_timestamp), e: Number(e.stop_timestamp) }));
}

// Afgeleide lijsten onthouden zolang de bronlijst dezelfde is
const memos = new WeakMap();
function memo(src, key, fn) {
  let m = memos.get(src);
  if (!m) memos.set(src, m = new Map());
  if (!m.has(key)) m.set(key, fn());
  return m.get(key);
}

function decodeB64(s) { try { return Buffer.from(s || '', 'base64').toString('utf8'); } catch { return ''; } }

// ---------- Twee (of meer) accounts: voelt als één, kiest per keer afspelen het account waar niemand op kijkt ----------
// cfg.accounts = alle accounts van dezelfde aanbieder, cfg.primary = waar hij bij voorkeur op zit.
// Lijsten (zenders/films/series) komen van het primaire account, of van het eerste dat nog geldig is.
// Mijn lijst en verder kijken horen bij je profiel, niet bij een account: dat geldt dus voor allebei.
const accList = () => !cfg ? [] : (Array.isArray(cfg.accounts) && cfg.accounts.length ? cfg.accounts : [{ server: cfg.server, username: cfg.username, password: cfg.password }]);
const accId = a => a ? a.username + '@' + String(a.server).replace(/\/+$/, '') : '';
const accBase = a => a.server.replace(/\/+$/, '');
const accCreds = a => `${encodeURIComponent(a.username)}/${encodeURIComponent(a.password)}`;
const hostOf = s => { try { return new URL(s).host; } catch { return String(s || ''); } };
const accErr = (status, msg) => Object.assign(new Error(msg), { status });
const accInfos = new Map();
const accBusy = new Map(); // account → tot wanneer overslaan (de aanbieder zei net "vol" of gaf geen beeld)
function accInfo(a, maxAge = T.infoAge) {
  const k = accId(a), hit = accInfos.get(k);
  // Verlopen of onbereikbaar account: maar eens per 5 minuten opnieuw vragen (anders blokkeert de aanbieder je adres)
  if (hit && maxAge > 0 && (!hit.last || !accValid(hit.last)) && hit.done) maxAge = Math.max(maxAge, 300000);
  if (hit && Date.now() - hit.t < maxAge) return hit.p;
  const e = { t: Date.now(), last: hit?.last || null };
  plog(accId(a) === accId(accOrder()[0]) ? 'info' : 'info2');
  e.p = apiGate('now').then(() => fetch(apiURL({}, a), { signal: AbortSignal.timeout(5000) })).then(r => { noteHealth(true); if (isReject(r.status)) noteReject('account ' + r.status); return r.json(); }, err => { noteHealth(false); if (!/pauze/.test(err?.message || '')) noteReject('account geen antwoord'); throw err; }).then(j => { const u = j?.user_info || null; if (u) e.last = u; return u; }).catch(() => e.last).finally(() => { e.done = true; });
  accInfos.set(k, e);
  return e.p;
}
const accValid = u => !!u && Number(u.auth) === 1 && !/expired|banned|disabled/i.test(u.status || '') && !(Number(u.exp_date) > 0 && Number(u.exp_date) * 1000 < Date.now());
const primaryIdx = () => Math.min(Math.max(0, Number(cfg?.primary) || 0), Math.max(0, accList().length - 1));
function accOrder() { const l = accList(), p = primaryIdx(); return l.length ? [l[p], ...l.filter((_, i) => i !== p)] : []; }
var catalogPick = null;
function catalogAcc() { return (catalogPick && accList().some(a => accId(a) === accId(catalogPick)) ? catalogPick : accOrder()[0]) || cfg; }
async function refreshCatalog() {
  const order = accOrder();
  if (order.length < 2) { catalogPick = null; return; }
  // Eén voor één: het tweede account wordt alleen gevraagd als het primaire niet werkt
  for (const a of order) if (accValid(await accInfo(a, 30 * 60e3))) { catalogPick = a; return; }
  catalogPick = order[0];
}
// Welk account nu? Primair als daar niemand op kijkt; kijkt daar iemand, dan het account waar niemand op kijkt;
// anders het account met de meeste plek. Verlopen accounts en accounts die net "vol" zeiden worden overgeslagen.
// BELANGRIJK (gemeten 2026-11-26): deze aanbieder blokkeert je hele internetadres een paar uur als er kort na elkaar
// veel geweigerde verzoeken binnenkomen (meer schermen dan het account mag = "509", of een verlopen account).
// En hij telt een nieuwe verbinding pas na een paar seconden mee. Daarom houdt de app zelf bij hoeveel verbindingen
// hij per account open heeft (en nog even daarna, zolang de aanbieder ze vasthoudt) en opent hij er nooit meer dan mag.
const accOpen = new Map(); // account → aantal eigen verbindingen (open, of net dicht maar nog vastgehouden)
// lingerMs = hoe lang de aanbieder dit soort verbinding na het stoppen nog meetelt (live ~3 s, film ~5 min)
function holdConn(a, holdMs = 4000, lingerMs = 6 * 60e3) {
  if (!a) return () => {};
  const k = accId(a); accOpen.set(k, (accOpen.get(k) || 0) + 1); connDirty(); saveOwn();
  let done = false;
  const free = () => { accOpen.set(k, Math.max(0, (accOpen.get(k) || 1) - 1)); addOwnLinger(k, lingerMs); fullUntil = 0; connDirty(); };
  // holdMs 0 = meteen vrij (zelfde apparaat start iets anders: dan direct hetzelfde account weer gebruiken)
  return () => { if (done) return; done = true; if (holdMs > 0) setTimeout(free, holdMs); else free(); };
}
const ownOpen = a => accOpen.get(accId(a)) || 0;
// Net zelf gestopt? De aanbieder telt die verbinding soms nog minuten mee. Voor dit apparaat is dat scherm gewoon vrij:
// een nieuwe stream op hetzelfde account vervangt de oude (de aanbieder gooit de oudste eruit). Dus nooit "vol" door jezelf.
// Per eigen (gestopte) sessie: u = tot wanneer hij voor het kiezen van een account meetelt, s = tot wanneer de
// schermenteller hem als "van jezelf" ziet. De aanbieder houdt een film na veel doorspoelen soms ~15 min vast;
// zonder die ruimere marge stond er "2 schermen in gebruik" terwijl alleen jij keek (Henri, 2026-12-13).
// Ook na een herstart van de app onthouden (data/eigen.json): anders zag de nieuwe server jouw film van net als
// 'iemand anders', zei 'vol' en pakte hij het tweede account erbij (= echt 2 schermen bij de aanbieder).
const OWN_FILE = path.join(DATA, 'eigen.json');
const recentOwn = new Map(Object.entries(readJSON(OWN_FILE, {})).map(([k, l]) => [k, (Array.isArray(l) ? l : []).filter(e => e && e.s > Date.now())]));
let ownSaveT = null;
function saveOwn() {
  if (ownSaveT) return;
  ownSaveT = setTimeout(() => {
    ownSaveT = null;
    const now = Date.now(), out = {};
    for (const [k, l] of recentOwn) { const v = l.filter(e => e.s > now); if (v.length) out[k] = v; }
    // Wat nu open staat telt na een herstart als 'net gestopt' (film-marge: we weten niet wat het was)
    for (const [k, n] of accOpen) for (let i = 0; i < n; i++) (out[k] ||= []).push({ u: now + 6 * 60e3, s: now + 16 * 60e3 });
    try { writeJSON(OWN_FILE, out); } catch {}
  }, 1000);
}
setInterval(() => { for (const n of accOpen.values()) if (n > 0) return saveOwn(); }, 30000);
const showFor = ms => ms >= 5 * 60e3 ? 16 * 60e3 : ms >= 60000 ? 3 * 60e3 : 30000;
function addOwnLinger(k, ms) {
  const now = Date.now();
  recentOwn.set(k, [...(recentOwn.get(k) || []).filter(e => e.s > now), { u: now + ms, s: now + showFor(ms) }].slice(-8));
  saveOwn();
}
const ownLinger = a => (recentOwn.get(accId(a)) || []).filter(e => e.u > Date.now()).length;
const ownLingerShow = a => (recentOwn.get(accId(a)) || []).filter(e => e.s > Date.now()).length;
const ownLingerUntil = a => Math.max(0, ...(recentOwn.get(accId(a)) || []).map(e => e.u).filter(u => u > Date.now() + 20000));
// Hoe lang de aanbieder een gestopte verbinding nog meetelt (gemeten): live .ts ~3 s, afspeellijsten ~1 min, films ~5 min
const lingerFor = p => /^live\/.*\.ts$/.test(p) ? 8000 : /^(movie|series)\//.test(p) ? 6 * 60e3 : 90000;
// ---- Lijsten verversen op een rustig moment ----
// Bij het opstarten meteen (automatisch), maar niet terwijl er gekeken wordt. Eén ding tegelijk, en alles gaat
// daarna ook nog door de rem (dus geen blokkade). De gids (epg) altijd meteen.
const refreshQ = new Map();
let refreshTimer = null;
const APP_START = Date.now();
function quietNow() {
  if (Date.now() - APP_START < 3000) return false; // bij het opstarten: meteen (alles gaat door de rem)
  for (const v of accOpen.values()) if (v > 0) return false;
  return true;
}
function scheduleRefresh(key, fn) {
  if (/^epg:/.test(key)) return fn();
  refreshQ.set(key, fn);
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    if (!refreshQ.size) { clearInterval(refreshTimer); refreshTimer = null; return; }
    if (!quietNow()) return;
    const [k, f] = refreshQ.entries().next().value;
    refreshQ.delete(k); f();
  }, 4000);
}
// ---- Is de aanbieder bereikbaar? (voor de meter in Instellingen) ----
// Alleen afgeleid van wat de app toch al vraagt. Geen antwoord/verbinding geweigerd = waarschijnlijk geblokkeerd.
const health = { okAt: 0, failAt: 0, since: 0 };
function noteHealth(ok) {
  const now = Date.now();
  if (ok) { health.okAt = now; health.since = 0; }
  else { health.failAt = now; if (!health.since) health.since = now; if (cfg) suspectBan(); }
}
function healthView() {
  const blocked = health.since && health.failAt > health.okAt;
  if (braked()) return { state: 'pause', since: 0, until: brake.until, why: brake.why, okAt: health.okAt, checked: Math.max(health.okAt, health.failAt) };
  return { state: blocked ? 'blocked' : health.okAt ? 'ok' : 'unknown', since: blocked ? health.since : 0, okAt: health.okAt, checked: Math.max(health.okAt, health.failAt) };
}
// ---- LEREN VAN BLOKKADES ----
// De app houdt bij wat hij de laatste minuten aan de aanbieder vroeg (logboek). Komt er toch een blokkade (aanbieder
// onbereikbaar terwijl internet wel werkt), dan kijkt hij in het logboek wat er vlak ervoor gebeurde, bepaalt de
// waarschijnlijke oorzaak en zet de regels voor die oorzaak een stap strenger (hooguit 3 stappen, zodat alles blijft
// werken: alleen wat trager/voorzichtiger). Die lessen blijven bewaard, ook na een herstart.
const LEARN_CAUSES = {
  schermen: 'Te veel schermen tegelijk of te snel na elkaar op hetzelfde account (eruit gegooid of "vol").',
  zappen: 'Te veel nieuwe streams in korte tijd (snel zappen of films starten).',
  vragen: 'Te veel vragen aan de aanbieder in korte tijd (lijsten, gids, info).',
  weigeringen: 'De aanbieder weigerde een paar keer kort na elkaar.',
  accounts: 'Beide accounts werden vaak kort na elkaar gecontroleerd.',
};
const LEARN_FIX = {
  schermen: 'Een gestopt scherm telt nu langer als bezet, een vol account wordt langer overgeslagen en tussen streams zit meer tijd.',
  zappen: 'Tussen het openen van streams zit nu meer tijd, en er mogen er minder per minuut.',
  vragen: 'De app vraagt nu rustiger (meer tijd tussen vragen, minder achtergrondwerk per minuut).',
  weigeringen: 'De noodrem grijpt nu eerder in en de pauze duurt langer.',
  accounts: 'Het tweede account wordt nu minder vaak gecontroleerd.',
};
const T = {}; // huidige instellingen (standaard, of strenger na een les)
const learned = { levels: {}, lessons: [] };
function applyLevels() {
  const L = c => Math.min(3, learned.levels[c] || 0), at = (c, arr) => arr[L(c)];
  Object.assign(T, {
    brakeHits: at('weigeringen', [3, 2, 2, 1]), brakeMin: at('weigeringen', [3, 5, 8, 12]),
    apiGap: at('vragen', [700, 1000, 1500, 2000]), bgPerMin: at('vragen', [30, 20, 12, 8]), perMin: at('vragen', [24, 18, 14, 10]),
    openGap: Math.max(at('zappen', [1200, 2000, 3000, 4000]), at('schermen', [1200, 1500, 2000, 3000])),
    openPerMin: at('zappen', [20, 12, 8, 6]),
    holdLive: at('schermen', [1000, 2000, 3000, 4000]), holdFilm: at('schermen', [20000, 40000, 60000, 90000]),
    busyMs: at('schermen', [60000, 120000, 180000, 300000]),
    infoAge: at('accounts', [30000, 60000, 120000, 300000]),
  });
  // De telefoon-app legt hier zijn eigen (strengere) grenzen op; op de pc bestaat deze functie niet
  if (typeof phoneLimits === 'function') phoneLimits(T);
}
function loadLearned() {
  const d = readJSON(LEARN_FILE, null);
  if (d && typeof d === 'object') { learned.levels = d.levels || {}; learned.lessons = d.lessons || []; }
  // Oude lessen zonder enige aanwijzing (alles 0, "waarschijnlijk iets anders") maakten de app vroeger toch strenger.
  // Die niveaus terugdraaien: alleen lessen met echte metingen tellen.
  for (const c of Object.keys(learned.levels)) {
    const real = learned.lessons.filter(l => (l.causes || []).includes(c) && Object.values(l.m || {}).some(v => v > 1)).length;
    if (real < learned.levels[c]) { learned.levels[c] = real; if (!real) delete learned.levels[c]; }
  }
  applyLevels();
}
applyLevels();
// Logboek: wat er de laatste 20 minuten naar de aanbieder ging
const plogBuf = [];
function plog(k, n) {
  const now = Date.now();
  plogBuf.push({ t: now, k, n: n == null ? '' : String(n).slice(0, 40) });
  while (plogBuf.length && (plogBuf.length > 1500 || now - plogBuf[0].t > 20 * 60e3)) plogBuf.shift();
}
// Vlak voor de blokkade: wat gebeurde er? Score per oorzaak (1 = duidelijk te veel)
function banMetrics(until) {
  // Alleen wat VOOR de blokkade gebeurde; 'geen antwoord' is een gevolg van de blokkade, geen oorzaak
  const w = plogBuf.filter(e => e.t < until - 500 && until - e.t <= 10 * 60e3 && !(e.k === 'reject' && /geen antwoord/.test(e.n)));
  const peak = (kinds, win) => { let m = 0; const l = w.filter(e => kinds.includes(e.k)); for (let i = 0, j = 0; i < l.length; i++) { while (l[i].t - l[j].t > win) j++; m = Math.max(m, i - j + 1); } return m; };
  const cnt = k => w.filter(e => e.k === k).length;
  const m = { weigeringen: cnt('reject'), vol: cnt('vol'), eruit: cnt('kick'), films: cnt('redirect'), opens2min: peak(['open', 'redirect'], 120000), vragenPerMin: peak(['api', 'info', 'info2'], 60000), tweedeAccount: cnt('info2') };
  const score = {
    weigeringen: m.weigeringen / 2,
    schermen: m.vol * 1.5 + m.eruit * 1.5 + Math.max(0, m.films - 2) / 2,
    zappen: m.opens2min / 6,
    vragen: m.vragenPerMin / 25,
    accounts: m.tweedeAccount / 3,
  };
  return { m, score };
}
function learnFromBan(since) {
  const { m, score } = banMetrics(since);
  let causes = Object.keys(score).filter(c => score[c] >= 1);
  const top = Object.keys(score).sort((a, b) => score[b] - score[a])[0];
  // Niets duidelijk te veel van deze app zelf? Dan waarschijnlijk een ander apparaat of andere app op hetzelfde
  // account (die gooien elkaar eruit): dat valt onder schermen.
  // Niets duidelijk te veel van deze app zelf? Dan lag het aan iets anders (ander apparaat, storing bij de aanbieder):
  // noteren, maar de app NIET strenger maken (dat maakte starten en kijken alleen maar trager, 2026-12-08)
  if (!causes.length && score[top] >= 0.3) causes = [top];
  if (!causes.length) {
    learned.lessons.unshift({ t: since, causes: [], m, text: 'Geen duidelijke oorzaak in deze app (waarschijnlijk een ander apparaat of een storing bij de aanbieder).', fix: 'Niets veranderd.' });
    learned.lessons = learned.lessons.slice(0, 20); writeJSON(LEARN_FILE, learned); return;
  }
  for (const c of causes) learned.levels[c] = Math.min(3, (learned.levels[c] || 0) + 1);
  const atMax = causes.filter(c => learned.levels[c] >= 3);
  learned.lessons.unshift({ t: since, causes, m,
    text: causes.map(c => LEARN_CAUSES[c]).join(' '), fix: causes.map(c => LEARN_FIX[c]).join(' ') + (atMax.length ? ' (dit staat nu op het strengst)' : '') });
  learned.lessons = learned.lessons.slice(0, 20);
  applyLevels();
  writeJSON(LEARN_FILE, learned);
  try { console.log('[leren] blokkade om ' + new Date(since).toLocaleTimeString('nl-NL') + ': ' + causes.join(', ') + ' ' + JSON.stringify(m)); } catch {}
}
// Blokkade herkennen: de aanbieder geeft geen antwoord meer, maar internet werkt wel. Twee keer controleren
// (na 45 s en nog eens na 60 s), hooguit een les per half uur.
const banCheck = { timer: null, lastBan: 0 };
const BAN_FIRST = 45000, BAN_SECOND = 60000;
async function internetOk() {
  try { const r = await fetch('https://www.gstatic.com/generate_204', { signal: AbortSignal.timeout(5000), cache: 'no-store' }); return r.status < 500; } catch { return false; }
}
async function providerUp() {
  try { const u = new URL(catalogAcc().server); await fetch(u.origin + '/', { signal: AbortSignal.timeout(6000), cache: 'no-store' }); return true; } catch { return false; }
}
function suspectBan() {
  if (banCheck.timer || Date.now() - banCheck.lastBan < 30 * 60e3) return;
  const since = health.since || Date.now();
  const step = async n => {
    banCheck.timer = null;
    if (health.okAt > since) return; // weer antwoord gekregen: geen blokkade
    if (await providerUp()) return;
    if (!(await internetOk())) return; // internet zelf ligt eruit
    if (n < 2) { banCheck.timer = setTimeout(() => step(n + 1), BAN_SECOND); return; }
    banCheck.lastBan = Date.now();
    learnFromBan(since);
  };
  banCheck.timer = setTimeout(() => step(1), BAN_FIRST);
}
function learnView() { return { levels: learned.levels, lessons: learned.lessons.slice(0, 10), settings: T }; }
// ---- NOODREM: nooit doorgaan als de aanbieder weigert ----
// De blokkades (2026-11-25/26) kwamen steeds van een reeks geweigerde verzoeken kort na elkaar ("vol" = 509,
// verlopen adres, verkeerde inlog, geen antwoord). Daarom: weigert de aanbieder 3 keer binnen een minuut, dan gaat er
// een paar minuten NIETS meer naar de aanbieder (geen lijsten, geen streams, geen controles). Wat al in de app staat
// blijft gewoon werken. Gebeurt het binnen een half uur weer, dan duurt de pauze steeds langer (3, 6, 12, 24 min).
// Onthouden over een herstart heen (2026-12-13): anders vroeg elke herstart van de app meteen weer van alles aan een
// aanbieder die net blokkeerde, en dat verlengde de blokkade
const BRAKE_FILE = path.join(DATA, 'noodrem.json');
const brake = { hits: [], until: 0, level: 0, lastTrip: 0, why: '', ...(({ until, level, lastTrip, why }) => ({ until: Number(until) || 0, level: Number(level) || 0, lastTrip: Number(lastTrip) || 0, why: String(why || '') }))(readJSON(BRAKE_FILE, {}) || {}) };
const BRAKE_WIN = 60000;
function noteReject(why) {
  const now = Date.now();
  plog('reject', why);
  brake.hits = brake.hits.filter(t => now - t < BRAKE_WIN); brake.hits.push(now);
  if (brake.hits.length < T.brakeHits || now < brake.until) return;
  brake.level = now - brake.lastTrip < 30 * 60e3 ? Math.min(brake.level + 1, 3) : 0;
  brake.lastTrip = now; brake.hits = []; brake.why = String(why || '');
  brake.until = now + T.brakeMin * 60e3 * 2 ** brake.level;
  try { writeJSON(BRAKE_FILE, { until: brake.until, level: brake.level, lastTrip: brake.lastTrip, why: brake.why }); } catch {}
  try { console.log('[noodrem] ' + brake.why + ' -> pauze tot ' + new Date(brake.until).toLocaleTimeString('nl-NL')); } catch {}
}
const braked = () => Date.now() < brake.until;
const brakeErr = () => accErr(503, 'Even pauze bij de aanbieder (beveiliging tegen blokkade)');
// Statuscodes die als "geweigerd" tellen (404 = bron bestaat niet, dat is geen weigering)
const isReject = st => st === 401 || st === 403 || st === 429 || st === 509 || st === 512 || (st >= 500 && st !== 501);
// ---- Rem op ALLE vragen aan de aanbieder (lijsten, info, gids, schermen tellen) ----
// Gemeten 2026-11-26: na "Alles opnieuw laden" vuurde de app honderden vragen in een paar seconden af (gids per
// zender, info per film/serie, sportgids) en blokkeerde de aanbieder je adres. Nu: hooguit 1 vraag per seconde,
// en achtergrondwerk (gids op de kaarten, posters, jaartallen, sport) hooguit 20 per minuut. Wat jij aantikt
// (een film openen, de gids in de speler) gaat altijd voor.
// Drie rijen: "nu" (wat jij aantikt: film/serie openen, gids in de speler, schermen) gaat altijd eerst,
// dan gewone lijsten, dan achtergrondwerk.
const apiQ = { now: [], fg: [], bg: [], last: 0, bgTimes: [], allTimes: [], timer: null };
function apiGate(bg, tag) {
  return new Promise((res, rej) => {
    if (braked()) return rej(brakeErr());
    const q = bg === 'now' ? apiQ.now : bg ? apiQ.bg : apiQ.fg;
    q.push({ res, rej, tag });
    // Wacht de rij op een lange pauze (minuutgrens) en komt er iets wat jij aantikt? Niet laten wachten.
    if (bg !== true && bg !== 1 && apiQ.timer && apiQ.long) { clearTimeout(apiQ.timer); apiQ.timer = null; }
    // Te veel achtergrondwerk in de rij (snel scrollen)? De oudste vragen laten vallen: die kaarten zijn al uit beeld
    while (apiQ.bg.length > 40) apiQ.bg.shift().rej(new Error('te druk'));
    pumpApi();
  });
}
// Wat al klaarstond (bijv. info die alvast werd opgehaald toen je muis over een film ging) en nu echt wordt
// geopend: naar voren, zodat je er niet op wacht.
function promoteApi(tag) {
  for (const q of [apiQ.bg, apiQ.fg]) {
    const i = q.findIndex(e => e.tag === tag);
    if (i < 0) continue;
    apiQ.now.unshift(q.splice(i, 1)[0]);
    if (apiQ.timer && apiQ.long) { clearTimeout(apiQ.timer); apiQ.timer = null; }
    return pumpApi();
  }
}
function pumpApi() {
  if (apiQ.timer) return;
  apiQ.long = false;
  const now = Date.now();
  apiQ.bgTimes = apiQ.bgTimes.filter(t => now - t < 60000);
  // Gemeten 2026-12-05: bij het opstarten zonder bewaarde lijsten gingen er 38 vragen in een minuut uit en blokkeerde
  // de aanbieder je adres. Nu in totaal hooguit T.perMin per minuut; wat jij aantikt ("nu") gaat altijd voor.
  apiQ.allTimes = apiQ.allTimes.filter(t => now - t < 60000);
  // Nooit veel vragen vlak na elkaar (2026-12-13: 24 vragen in 17 s = geblokkeerd): hooguit T.per10 per 10 s,
  // wat jij aantikt mag er 2 meer
  const in10 = apiQ.allTimes.filter(t => now - t < 10000);
  if (T.per10 && in10.length >= T.per10 + (apiQ.now.length ? 2 : 0)) { apiQ.timer = setTimeout(() => { apiQ.timer = null; pumpApi(); }, 10000 - (now - in10[0]) + 20); return; }
  const canAll = apiQ.allTimes.length < T.perMin;
  const canBg = apiQ.allTimes.length < T.perMin - 6 && apiQ.bgTimes.length < T.bgPerMin;
  if (!apiQ.now.length && !(canAll && apiQ.fg.length) && !(canBg && apiQ.bg.length)) {
    if (apiQ.bg.length || apiQ.fg.length) {
      const oldest = !canAll ? apiQ.allTimes[0] : apiQ.bgTimes[0];
      apiQ.long = true;
      apiQ.timer = setTimeout(() => { apiQ.timer = null; pumpApi(); }, Math.max(50, 60000 - (now - oldest) + 10));
    }
    return;
  }
  const wait = Math.max(0, apiQ.last + (apiQ.now.length && T.nowGap ? Math.min(T.nowGap, T.apiGap) : T.apiGap) - now);
  apiQ.timer = setTimeout(() => {
    apiQ.timer = null; apiQ.last = Date.now();
    const t = Date.now(), all = apiQ.allTimes.filter(x => t - x < 60000).length < T.perMin;
    const next = apiQ.now.shift() || (all && apiQ.fg.shift()) || (apiQ.bg.length && apiQ.allTimes.filter(x => t - x < 60000).length < T.perMin - 6 && apiQ.bgTimes.filter(x => t - x < 60000).length < T.bgPerMin ? (apiQ.bgTimes.push(t), apiQ.bg.shift()) : null);
    if (next) apiQ.allTimes.push(t);
    if (braked()) next?.rej(brakeErr()); else next?.res();
    pumpApi();
  }, wait);
}
// Nieuwe verbindingen rustig openen: minstens 1,2 s ertussen en hooguit 20 per minuut (anders ziet het eruit als een aanval)
const gate = { last: 0, times: [] };
async function connGate() {
  if (braked()) throw brakeErr();
  const now = Date.now();
  gate.times = gate.times.filter(t => now - t < 60000);
  if (gate.times.length >= T.openPerMin) throw accErr(503, 'Even rustig aan');
  plog('open');
  const wait = Math.max(0, gate.last + T.openGap - now);
  gate.last = now + wait; gate.times.push(now + wait);
  // Telt mee in de vragen per minuut: dan wijkt het achtergrondwerk (lijsten, posters) als je snel zapt
  if (T.per10) apiQ.allTimes.push(now + wait);
  if (wait) await new Promise(r => setTimeout(r, wait));
  // (vroeger ook nog in de API-rij wachten: kostte ~1,5 s per start, terwijl een stream naar een andere server gaat)
}
// Welk account nu? Primair als daar niemand op kijkt; kijkt daar iemand, dan het account waar niemand op kijkt;
// anders het account met de meeste plek. Verlopen accounts en accounts die net "vol" zeiden worden overgeslagen.
// full = alles bezet: dan NIET bij de aanbieder proberen (dat levert alleen een "509" op en telt mee voor een blokkade).
// Eén voor één, primair eerst. Een volgend account wordt pas aangesproken als het vorige vol is of niet werkt
// (de aanbieder lijkt het niet te waarderen als twee accounts steeds vanaf één adres worden gecontroleerd).
// Eerst de eigen telling: zit dit apparaat zelf al op het account, dan hoeft de aanbieder niet gevraagd te worden.
const knownMax = a => Number(accInfos.get(accId(a))?.last?.max_connections) || 1;
// Alles vol gezien? Dan 90 s lang meteen "vol" zeggen zonder de aanbieder te vragen (op "vol" blijven drukken of
// automatisch opnieuw proberen = geen verkeer). Stopt dit apparaat zelf met kijken, dan meteen opnieuw kijken.
var fullUntil = 0;
async function pickAccount(avoid) {
  const order = accOrder();
  if (Date.now() < fullUntil && !avoid) return { a: order[0], full: true };
  let first = null;
  for (const a of order) {
    if (accId(a) === accId(avoid) || (accBusy.get(accId(a)) || 0) > Date.now()) continue;
    first ||= a;
    if (ownOpen(a) >= knownMax(a)) continue; // zelf vol: niet vragen
    const hit = accInfos.get(accId(a));
    const quick = hit?.last && hit.done && Date.now() - hit.t < 180000 && accValid(hit.last);
    const u = quick ? hit.last : await accInfo(a);
    if (quick && Date.now() - hit.t > T.infoAge) accInfo(a).catch(() => {});
    if (order.length > 1 && !accValid(u)) continue;
    const max = Number(u?.max_connections) || 1, used = Math.max(Math.max(0, (Number(u?.active_cons) || 0) - ownLinger(a)), ownOpen(a));
    if (used < max) return { a, full: false };
  }
  if (!avoid) fullUntil = Date.now() + 90000;
  return { a: first || order[0], full: true };
}
const markBusy = (a, ms = T.busyMs) => { if (a) { plog('vol'); accBusy.set(accId(a), Date.now() + Math.max(ms, T.busyMs)); } };
// Adres bij de aanbieder voor "live/123.ts", "movie/55.mkv", "timeshift/90/2026-11-25:20-00/123.m3u8".
// sticky: zo lang (ms, verlengd bij elk gebruik) blijft hetzelfde ding op hetzelfde account. Een film moet op één
// account blijven (elk nieuw account = een extra scherm bij de aanbieder).
const accSticky = new Map();
async function streamURL(p, { sticky = 0, avoid = null } = {}) {
  const i = p.indexOf('/'), kind = p.slice(0, i), rest = p.slice(i + 1);
  let s = accSticky.get(p), fresh = false;
  if (!s || !sticky || Date.now() - s.t > sticky || avoid) {
    s = { t: Date.now(), p: pickAccount(avoid) };
    accSticky.set(p, s); fresh = true;
    if (accSticky.size > 300) for (const [k, v] of accSticky) if (Date.now() - v.t > 3600e3) accSticky.delete(k);
  }
  s.t = Date.now();
  const r = await s.p, a = r.a;
  // Niets vrij: deze keuze niet onthouden, de volgende keer opnieuw kijken. (Iets dat al op een account loopt, zoals
  // de volgende stukjes van een film, is nooit "vol": dat is je eigen scherm.)
  if (r.full && fresh && accSticky.get(p) === s) accSticky.delete(p);
  return { url: `${accBase(a)}/${kind}/${accCreds(a)}/${rest}`, acc: a, full: r.full && fresh, fresh };
}
// Live nooit "vastplakken" aan een account: een net gesloten zender houdt de aanbieder nog ~3 s vast, dus elke keer
// opnieuw kiezen (met de eigen telling erbij). Films wel: die moeten op één account blijven.
const STICKY_VOD = 3 * 3600e3, STICKY_LIVE = 0;
async function accountsView() {
  // Meteen antwoorden met wat al bekend is (instellingen openen moet direct gaan, en mag de aanbieder niet belasten).
  // Alleen het primaire account wordt (op de achtergrond, hooguit eens per minuut) bijgewerkt; het tweede account
  // alleen als het toch al gebruikt werd.
  const l = accList(), p = primaryIdx();
  const known = a => accInfos.get(accId(a))?.last || null;
  if (l[p] && !known(l[p])) await accInfo(l[p], 60000).catch(() => null); else if (l[p]) accInfo(l[p], 60000).catch(() => {});
  const infos = l.map(known);
  return l.map((a, i) => {
    const u = infos[i] || {};
    return { i, name: a.name || '', username: a.username, host: hostOf(a.server), primary: i === p, valid: accValid(infos[i]), status: infos[i] ? (u.status || '') : 'Niet bereikbaar',
      exp: Number(u.exp_date) || 0, active: Number(u.active_cons) || 0, max: Number(u.max_connections) || 0 };
  });
}
// ---- Schermenteller ----
// Per account: wie kijkt er (eigen streams die we zelf bijhouden + wat de aanbieder telt aan anderen).
// Zuinig met vragen aan de aanbieder (elke vraag telt mee voor een blokkade):
//  - primair account: eens per minuut, en ~5 s na een eigen start/stop een keer extra (hooguit elke 15 s);
//  - tweede account: elke 3 minuten, of elke 2 minuten als het primaire vol zit of er laatst iemand anders op keek.
const connSeen = { dirty: 0 };
const othersSeen = new Map(); // account → sinds welke meting de aanbieder er iemand anders op telt
function connDirty() { connSeen.dirty = Date.now(); }
async function connDetail() {
  const order = accOrder(); if (!order.length) return { active: -1, max: 0 };
  const now = Date.now(), info = a => accInfos.get(accId(a));
  const p0 = order[0], i0 = info(p0);
  const settled = connSeen.dirty && now - connSeen.dirty >= 5000 && (!i0 || i0.t < connSeen.dirty + 4000);
  const u0 = await accInfo(p0, settled ? 15000 : 60000);
  if (!u0 || !accValid(u0)) return { active: -1, max: 0 };
  const view = (a, u) => {
    const prov = u ? Number(u.active_cons) || 0 : null, max = Number(u?.max_connections) || knownMax(a);
    const own = ownOpen(a), lin = ownLingerShow(a), t = info(a)?.t || 0;
    // Iemand anders pas tonen als de aanbieder hem twee keer na elkaar telt (minstens 20 s ertussen): de aanbieder
    // telt een eigen verbinding soms even dubbel (net gestart, doorgespoeld, nieuw film-adres)
    const raw = prov == null ? 0 : Math.max(0, prov - own - lin), kk = accId(a), seen = othersSeen.get(kk);
    if (!raw) othersSeen.delete(kk); else if (!seen) othersSeen.set(kk, { t0: t });
    // Speelt dit apparaat zelf niets af (en net ook niet), dan kan er niets dubbel geteld zijn: meteen tonen
    const others = raw && (own + lin === 0 || (seen && t - seen.t0 >= 20000)) ? raw : 0;
    return { k: order.indexOf(a), name: a.name || a.username, max, own, others, linger: ownLingerUntil(a), known: prov != null, age: t ? Math.round((now - t) / 1000) : null };
  };
  const list = [view(p0, u0)];
  const primaryFull = list[0].own + list[0].others >= list[0].max;
  for (const a of order.slice(1)) {
    const last = info(a)?.last;
    if (last && !accValid(last)) continue;
    const prev = last ? Math.max(0, (Number(last.active_cons) || 0) - ownOpen(a) - ownLingerShow(a)) : 0;
    // Primair vol of laatst iemand anders op dit account: elke 2 min kijken; anders elke 3 min (zuinig, maar nooit blind)
    const u = await accInfo(a, primaryFull || prev > 0 ? 120000 : 180000);
    list.push(view(a, u));
  }
  const active = list.reduce((n, x) => n + Math.min(x.max, x.own + x.others), 0), max = list.reduce((n, x) => n + x.max, 0);
  return { active, max, accounts: order.length, list };
}
async function connTotals() { return connDetail(); }
async function addAccount(b) {
  const c = { server: String(b.server || '').trim() || catalogAcc().server, username: String(b.username || '').trim(), password: String(b.password || '').trim() };
  const name = String(b.name || '').trim().slice(0, 30);
  if (name) c.name = name;
  if (!/^https?:\/\//.test(c.server)) c.server = 'http://' + c.server;
  if (!c.username || !c.password) throw accErr(400, 'Vul een gebruikersnaam en wachtwoord in');
  if (accList().some(a => a.username === c.username && hostOf(a.server) === hostOf(c.server))) throw accErr(400, 'Dit account staat er al in');
  let info;
  // (Bij een verkeerde inlog geeft deze aanbieder soms gewoon geen antwoord)
  try { info = await (await fetch(apiURL({}, c), { signal: AbortSignal.timeout(15000) })).json(); } catch { throw accErr(502, 'Geen antwoord van de server. Klopt de gebruikersnaam en het wachtwoord?'); }
  if (Number(info?.user_info?.auth) !== 1) throw accErr(401, 'Gebruikersnaam of wachtwoord klopt niet');
  // Zelfde aanbieder? Dan zijn de zenders en films hetzelfde genummerd (anders kan wisselen niet)
  const cats = async a => { try { const j = await (await fetch(apiURL({ action: 'get_live_categories' }, a), { signal: AbortSignal.timeout(20000) })).json(); return new Set((Array.isArray(j) ? j : []).map(x => String(x.category_id))); } catch { return new Set(); } };
  const [x, y] = await Promise.all([cats(catalogAcc()), cats(c)]);
  if (x.size > 5 && y.size > 5) {
    let same = 0; for (const id of y) if (x.has(id)) same++;
    if (same / Math.min(x.size, y.size) < 0.6) throw accErr(400, 'Dit account is van een andere aanbieder. Twee accounts werken alleen samen als ze van dezelfde aanbieder zijn.');
  }
  cfg.accounts = [...accList(), c];
  accInfos.set(accId(c), { t: Date.now(), p: Promise.resolve(info.user_info), last: info.user_info });
  saveCfg(); refreshCatalog().catch(() => {});
  return { ok: true };
}
function setPrimary(i) {
  if (!(i >= 0 && i < accList().length)) throw accErr(400, 'Onbekend account');
  cfg.accounts = accList(); cfg.primary = i; accSticky.clear();
  saveCfg(); refreshCatalog().catch(() => {});
  return { ok: true };
}
// Eigen naam voor een account (bijv. "Account van Henri"), alleen voor jezelf in de app
function renameAccount(i, name) {
  const l = accList();
  if (!(i >= 0 && i < l.length)) throw accErr(400, 'Onbekend account');
  cfg.accounts = l.map((a, j) => j === i ? { ...a, name: String(name || '').trim().slice(0, 30) } : a);
  saveCfg();
  return { ok: true };
}
function removeAccount(i) {
  const l = accList();
  if (!(i >= 0 && i < l.length)) throw accErr(400, 'Onbekend account');
  if (l.length < 2) throw accErr(400, 'Je laatste account kun je niet weghalen (gebruik Uitloggen)');
  const p = primaryIdx();
  cfg.accounts = l.filter((_, j) => j !== i);
  cfg.primary = i === p ? 0 : p > i ? p - 1 : p;
  // Het account waarmee je ooit inlogde weg? Dan wordt het volgende de basis
  if (!cfg.accounts.some(a => a.username === cfg.username && hostOf(a.server) === hostOf(cfg.server))) Object.assign(cfg, { server: cfg.accounts[0].server, username: cfg.accounts[0].username, password: cfg.accounts[0].password });
  accSticky.clear(); saveCfg(); refreshCatalog().catch(() => {});
  return { ok: true };
}

loadLearned();

// ---------- Bladeren op land en soort (Zoeken) ----------
// Soort per titel via JustWatch (welke films/series in Nederland docu, actie, kids... zijn, bij álle aanbieders),
// gekoppeld aan de eigen lijst op naam (+ jaartal). Aangevuld met categorieën waarvan de naam het al zegt.
// Nederland zonder soort = Nederlandstalig: "NL gesproken", NPO/NLZIET/VTM, en Nederlandse/Belgische producties.
const JW_GENRES = { docu: ['doc'], kids: ['ani', 'fml'], actie: ['act'], komedie: ['cmy'], horror: ['hrr'], thriller: ['trl'], drama: ['drm'], romantiek: ['rma'], misdaad: ['crm'], oorlog: ['war'], anime: ['ani'], sport: ['spt'], muziek: ['msc'] };
const CAT_GENRES = {
  // "DISCOVERY +" is een streamingdienst (vooral reality), geen docu-categorie
  docu: /DOCU|DOKU|DOCUMENT|BELGESEL|BIOPIC|DISCOVERY(?!\s*\+)|HISTORY/, kids: /KIDS|KINDER|COCUK|ÇOCUK|CARTOON|DECA|ANIMATION|FAMIL/,
  actie: /ACTION|AKTION|ABENTEUER|ADVENTURE/, komedie: /COMED|KOMEDIE|HUMOUR/, horror: /HORR/, thriller: /THRILLER|KRIMI|CRIME|GANGSTER/,
  drama: /DRAMA/, romantiek: /ROMAN|ROMATIK|WITHLOVE|HALLMARK/, anime: /ANIME|MANGA|JAPANIME/, sport: /SPORT|UFC|FIGHT|\bF1\b|PPV|ESPN/,
  muziek: /CONCERT|MUSIC|SPECTACLE/, kerst: /KERST|X ?MAS|NOËL|NOEL|SINTERKLAAS/, oorlog: /KRIEG|WAR\b|RATNI/,
};
// Genre dat de aanbieder zelf bij een serie zet (voor nieuwe titels die JustWatch nog niet kent)
const PROV_GENRES = { docu: /DOCU/i, kids: /ANIMA|FAMIL|KIDS|KINDER/i, actie: /ACTION|ACTIE|AVONTUUR|ADVENTURE/i, komedie: /COM[EÉ]D|KOMEDIE/i, horror: /HORROR/i, thriller: /THRILLER/i, drama: /DRAMA/i, misdaad: /CRIME|MISDAAD|MYSTER/i, romantiek: /ROMAN/i, oorlog: /\bWAR\b|OORLOG/i };
// Docu volgens de beschrijving: hele woorden ("documentairefotograaf" in een fotowedstrijd telt niet)
const DOCU_PLOT = /\b(documentaires?|\w+documentaire(?:s|serie|series|reeks|reeksen|film|films)?|documentaire-?(?:serie|series|reeks|reeksen|programma|maker|makers|maakster|film|films)|docu|docu-?(?:serie|series|reeks|reeksen|film)|getuigenissen|archiefbeelden|documentary|documentaries|docuseries|reportage-?(?:serie|series|reeks)|onderzoeksserie)\b/i;
// Docu volgens de naam: NPO Doc, 2Doc, True Crime ...
const DOCU_NAME = /^(npo ?\d? ?doc|2doc|vpro ?doc|human ?doc|bnnvara ?doc|kro-?ncrv ?doc|eo ?doc)\b|\btrue crime\b/i;
// Reality of fictie, geen docu ("realitysterren" in een docu over OnlyFans mag wel; "In de Gloria" is een fictief reportagemagazine)
const REALITY_PLOT = /\b(reality-?(?:reeks|serie|show|programma|soap)|docusoap|fictief|fictieve|komisch\w*|parodie|satire|satirisch\w*|datingprogramma|datingshow|spelprogramma|kookprogramma|talentenjacht|zoekt (een|de) (vrouw|man|partner|liefde)|strijd met elkaar|met elkaar de strijd|gaan de strijd aan)\b/i;
// Kids zonder kinder-categorie (series): [KIDS] in de naam, NPO Zapp/Zappelin, Sinterklaas, of de beschrijving zegt het
// (geen los "Kids": "New Kids Turbo"; geen losse "basisschool"/"middelbare school": "De Luizenmoeder", "Oogappels")
const KIDS_NAME = /\[(KIDS|KINDEREN|KINDER|JUNIOR)\]|\bZAPP|\bZAPPELIN|SINTERKLAAS|\bBRUGKLAS/i;
const KIDS_PLOT = /\b(allerkleinsten|kleuters?|peuters?|kinderserie|jeugdserie|tienerserie|kinderprogramma|jeugdprogramma|internaat|sinterklaas|pieten|brugklas(sers)?|eerste jaar van de middelbare school)\b/i;
const NL_DUB = /NL GESPROKEN|\bNL DUB|\bNL AUDIO|DUTCH AUDIO/i;
const NL_SPOKEN = /NL GESPROKEN|\bNL DUB|VLAAMS|\bNL AUDIO|DUTCH AUDIO/i, NL_SPOKEN_CAT = /GESPROKEN|NPO|VTM|STREAMZ|BELGIUM/i;
// Omroep-categorieën (NPO, VTM...) zenden ook buitenlandse series uit: met een ander land in de titel telt het niet als Nederlands
const NL_BROADCAST_CAT = /NPO|VTM|STREAMZ|BELGIUM/i, FOREIGN_TITLE = /\b(UK|USA|US|British|Australi\w*)\b/i;
// Categorieën van Nederlandse makers (Videoland, NPO/NLZIET, VTM/Streamz)
const DUTCH_CAT = /VIDEOLAND|NLZIET|NPO|VTM|STREAMZ/i;
// Beschrijving die zegt dat het Nederlands/Vlaams is (voor nieuwe titels die JustWatch nog niet kent, bijv. een Videoland Original)
const NL_PLOT = /\b(nederland\w*|vlaanderen|vlaams\w*|belgi(e|ë|sch|sche)(?![a-z])|videoland original|npo|nos|bnnvara|avrotros|kro-ncrv|kro|ncrv|vpro|ntr|omroep(en)?(?![a-z])|rtl ?(4|5|7|8|z|xl|nieuws)|sbs ?6|net ?5|vtm|vrt|streamz)(?![a-z0-9])/i;
// Een Nederlandse plaats in de beschrijving zegt minder ("Amsterdam Narcos" is Brits): telt alleen bij Videoland/NPO/VTM
const NL_PLACE = /\b(amsterdam\w*|rotterdam\w*|utrecht\w*|den haag|haagse|brabant\w*|limburg\w*|friesland|groning\w*|antwerp\w*|brussel(se)?|gent)(?![a-z0-9])/i;
// Nederland/België in de naam ("True Crime Belgium: ...")
const NL_IN_NAME = /\b(nederland|holland|belgi(e|ë|um)|vlaanderen|amsterdam|rotterdam|antwerpen)\b/i;
// Beschrijving over iets buitenlands (Deense serie, Amerikaanse animatieserie...): zonder ander Nederlands bewijs niet Nederlands
const FOREIGN_PLOT = /\b(amerika\w*|brits\w*|engeland|deens\w*|denemarken|kopenhagen|noors\w*|noorwegen|zweeds\w*|zweden|ijslands\w*|australi\w*|canade\w*|ierse|schotse|koreaans\w*|japans\w*|colombia\w*|mexica\w*|brazilia\w*|spaanse|italiaanse|franstalig\w*|engelstalig\w*)\b/i;
// Letters die in het Nederlands niet voorkomen ("Pørni", "Danefæ")
const FOREIGN_CHARS = /[øæåðþßñãõğışłřčě]/i;
// Engelse woordjes in de titel ("Into the Wild: Colombia", "Alles Over The Simpsons"). Alleen samen met een buitenlands
// onderwerp: Nederlandse programma's heten ook vaak Engels ("Top 2000: The Untold Stories", "The Passion")
const EN_TITLE = /\b(the|and|with|into|from|you|your|like|ours|my)\b/i;
// Buitenlands volgens de titel: ander land erachter (hoofdletters: "Everyone But Us" is geen "US"), letters die het Nederlands
// niet heeft, of een buitenlandse oorspronkelijke titel tussen haakjes ("Danefæ (The Excavation)", "Families Like Ours (Familier
// som vores)"). Niet: "(TV Series 1985-1986)", "(met Olav Mol en Jack Plooij)", "Máxima (Maxima)"
const FOREIGN_PAREN = s => { const n = String(s || ''); const main = fold(n.replace(/\([^)]*\)/g, ' ')).replace(/[^a-z0-9]+/g, ''); return [...n.matchAll(/\(([^)]*[A-Za-zÀ-ÿ][^)]*)\)/g)].some(([, p]) => {
  if (/^\s*(NL|BE|VL|TV ?Series\b.*|Mini-?series\b.*|\d.*)\s*$/i.test(p) || NL_TITLE.test(p) || /\b(met|en|van|op|voor)\b/i.test(p)) return false;
  const f = fold(p).replace(/[^a-z0-9]+/g, ''); return !(f && (main.includes(f) || f.includes(main))); }); };
// Buitenlandse versie van een Nederlands programma ("Boer Zoekt Vrouw USA")
const VERSION_FOREIGN = n => FOREIGN_CHARS.test(n) || /\b(UK|USA|US)\b/.test(n) || /\b(british|australi\w*)\b/i.test(n);
const titleForeignN = n => FOREIGN_CHARS.test(n) || /\b(UK|USA|US)\b/.test(n) || /\b(british|australi\w*)\b/i.test(n) || FOREIGN_PAREN(n);
// Nederlandse titel (bij Videoland/NLZIET, of als JustWatch niet bereikbaar is); niet als er een buitenlandse versie of
// Engelse oorspronkelijke titel bij staat ("De Verraders UK", "Zo Wordt Het Gemaakt (Inside the Factory)")
const NOT_NL_TITLE = /\b(UK|USA|US|Australi\w*|Amerika\w*)\b|\([^)]*[a-z][^)]*\)/i;
const NL_TITLE = /^(de|het|een) |\b(het|een|niet|naar|mijn|jouw|zonder|tussen|nooit|geen|onze|ons|wij|jij|ik|zijn|alles|weten|wat|waar|hoe|van de|en de|op de|in de|met de|voor de|uit de|aan de|bij de)\b/i;
// JustWatch: Nederlands genoeg? Alleen Nederland/België als productieland, of een Nederlands klinkende oorspronkelijke titel.
// Een kleine Nederlandse/Belgische coproductie ("Flow", "Kursk", "Elle", "Io capitano") telt niet.
// Nederlands klinkende titel: ruim (Nederland coproduceert) of streng (met Engelstalige landen, of alleen België)
const DUTCH_LOOK = /ij|oe|aa|uu|ee|oo|ui|sch|\b(de|het|een|van|op|bij|met|niet|naar|geen|wat|hoe|ik|wij|zij|mijn|onze|ons|uit|voor)\b/i;
const DUTCH_LOOK_STRICT = /ij|oe|aa|uu|^(de|het|een) |\b(de|het|een|van|niet|naar|geen|mijn|onze|bij)\b/i;
const FRENCH_LOOK = /\b(la|le|les|du|des|une|un|sans|comment|je|suis|et|est|au|aux|pas|el|los|las|del|il|di|della|y)\b|[èêàçùñ]/i;
const EN_LANDS = ['US', 'GB', 'IE', 'AU', 'CA', 'NZ'];
// Landen waarmee een Nederlandse film vaak samen gemaakt wordt zonder dat hij anderstalig wordt (Kapsalon Romy DE+NL, Bon Bini TH+NL)
const NL_PARTNERS = ['NL', 'BE', 'LU', 'DE', 'FR', 'AN', 'CW', 'AW', 'SR', 'ID', 'TH', 'CU', 'IN', 'MT'];
const nlStrongJ = j => {
  if (!j.pc) return true; // oude lijst zonder productielanden
  const pc = j.pc, nl = pc.includes('NL'), be = pc.includes('BE');
  if (!nl && !be) return false;
  const o = j.o || j.n, fr = FRENCH_LOOK.test(o);
  if (pc.every(c => c === 'NL' || c === 'BE')) return nl || !fr;
  if (nl && pc.length <= 3 && pc.every(c => NL_PARTNERS.includes(c)) && !fr) return true;
  if (nl && NL_PLACE.test(o + ' ' + j.n)) return true; // "Modern Love Amsterdam"
  return !fr && (nl && !pc.some(c => EN_LANDS.includes(c)) ? DUTCH_LOOK : DUTCH_LOOK_STRICT).test(o);
};
// JustWatch-titel ↔ eigen titel: zelfde naam (titel of originele titel) en, als allebei een jaartal hebben, hooguit 1 jaar
// verschil. strict (Nederland): zonder jaartal alleen een duidelijke naam (2+ woorden), "Nina" of "Home" is te algemeen.
// Series: de aanbieder zet vaak het jaar van het nieuwste seizoen ("Keuringsdienst van Waarde (2024)", JustWatch 2003):
// een lange naam die maar één keer bij JustWatch staat mag dan een ander jaar hebben.
// Geeft de JustWatch-titel terug (of null). ok = alleen JustWatch-titels die daaraan voldoen
const jwKey = n => popKey(String(n || '').replace(/&/g, ' and ').replace(/[æÆ]/g, 'ae').replace(/[œŒ]/g, 'oe').replace(/ß/g, 'ss').replace(/[øØ]/g, 'o')).replace(/\ben\b/g, 'and');
const itemYear = x => nameYear(x.n) || Number(String(x.y || '').slice(0, 4)) || 0;
function jwMatcher(jw, t, strict, ok) {
  const want = new Map();
  for (const j of jw) if (j.t === t) for (const n of new Set([j.n, j.o])) { const k = n && jwKey(n); if (!k) continue; const l = want.get(k); if (l) l.push(j); else want.set(k, [j]); }
  return x => {
    let k = jwKey(x.n), l = want.get(k);
    // "Families Like Ours (Familier som vores)": ook zonder en met alleen wat tussen haakjes staat
    if (!l && /\([^)]*[a-z][^)]*\)/i.test(x.n)) for (const alt of [x.n.replace(/\([^)]*[a-z][^)]*\)/gi, ' '), ...[...x.n.matchAll(/\(([^)]*[a-z][^)]*)\)/gi)].map(m => m[1])]) { const ka = jwKey(alt); if (ka && want.has(ka)) { k = ka; l = want.get(ka); break; } }
    if (!l) return null;
    const ys = [nameYear(x.n), Number(String(x.y || '').slice(0, 4)) || 0].filter(Boolean);
    const longUnique = t === 'series' && l.length === 1 && k.includes(' ') && k.length >= 12;
    return l.find(j => (!ok || ok(j)) && (ys.length && j.y ? ys.some(y => Math.abs(y - j.y) <= 1) || longUnique : !strict || (k.includes(' ') && k.length >= 8))) || null;
  };
}
// Landen in de keuzelijst (Zoeken): Nederland, België en westerse landen. Arabisch, Turks, Indiaas enz. niet apart
// (wat daarvan populair is staat toch in de Nederlandse/Engelse lijsten)
const BROWSE_LANDS = ['NL', 'BE', 'EN', 'DE', 'FR', 'ES', 'IT', 'PT', 'PL', 'GR', 'DK', 'NO', 'SW', 'SE', 'SCAN', 'BR'];
const browseLandOf = code => ['ALL', 'US', 'UK', 'GB', 'EN'].includes(code) ? 'EN' : code;
const JW_LIST = `query L($f: TitleFilter, $a: String) { popularTitles(country: NL, first: 100, after: $a, sortBy: POPULAR, filter: $f) {
  pageInfo { endCursor hasNextPage } edges { node { objectType content(country: NL, language: "nl") { title originalTitle originalReleaseYear productionCountries genres { shortName } } } } } }`;
// Diep zoeken (1 dag bewaard): Nederlandse producties helemaal, soorten de populairste ~3000-4000.
// De complete Nederlandse lijst (zonder soort) onder een nieuwe naam: die moet de productielanden hebben
function jwList(filter, pages = filter.productionCountries || filter.genres?.includes('doc') ? 40 : 30) {
  return cached('jw:' + JSON.stringify(filter) + (filter.productionCountries && !filter.genres ? '#pc' : ''), async () => {
    const out = []; let a = null;
    for (let i = 0; i < pages; i++) {
      const r = await fetch('https://apis.justwatch.com/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ query: JW_LIST, variables: { f: filter, a } }) });
      if (!r.ok) throw new Error('JustWatch ' + r.status);
      const p = (await r.json()).data?.popularTitles; if (!p) break;
      for (const e of p.edges || []) { const c = e.node?.content || {}; out.push({ t: e.node.objectType === 'SHOW' ? 'series' : 'vod', n: c.title || '', o: c.originalTitle || '', y: c.originalReleaseYear || 0, g: (c.genres || []).map(x => x.shortName), pc: c.productionCountries || [] }); }
      if (!p.pageInfo?.hasNextPage) break;
      a = p.pageInfo.endCursor;
    }
    if (!out.length) throw new Error('JustWatch leeg');
    return out;
  }, true);
}
// Docu bij JustWatch met ook "drama": alleen als het verder geen speelfilm-soort heeft ("Het verhaal van Nederland",
// "Misha and the Wolves"), of de beschrijving zegt dat het een documentaire is
const DOC_DRM_OK = ['doc', 'drm', 'hst', 'war', 'spt', 'eur'];
async function browse(land, genre) {
  land = String(land || 'NL').toUpperCase(); genre = String(genre || '');
  const out = { live: [], series: [], vod: [] };
  const jwg = JW_GENRES[genre], catRe = CAT_GENRES[genre];
  // Per soort (film/serie): lukt JustWatch niet (geen antwoord), dan ok[t] = false en kiezen we zonder JustWatch
  const jwOne = f => jwList(f).catch(e => /leeg/.test(String(e?.message)) ? [] : null);
  const both = async f => { const [m, s] = await Promise.all([jwOne({ ...f, objectTypes: ['MOVIE'] }), jwOne({ ...f, objectTypes: ['SHOW'] })]); return Object.assign([...(m || []), ...(s || [])], { ok: { vod: !!m, series: !!s } }); };
  // Nederland = Nederlandse en Vlaamse producties (met soort: alleen die soort). Ander land: wereldwijd populair van die soort.
  const NL = land === 'NL', where = NL ? { productionCountries: ['NL', 'BE'] } : {};
  // Nederland met soort: ook alle Nederlandse/Belgische producties (zelfde lijst als Nederland zonder soort, 1 dag bewaard),
  // om te weten of een titel die de aanbieder als die soort aanmerkt Nederlands is
  let [jw, jwNL] = await Promise.all([jwg ? both({ genres: jwg, ...where }) : NL ? both(where) : null, NL && jwg ? both(where) : null]);
  if (!jwg) jwNL = jw;
  const jwOk = jw?.ok || {};
  // Buitenland: kids = tekenfilm én familie (JustWatch zet ook sitcoms bij familie)
  if (genre === 'kids' && jw) jw = jw.filter(x => (x.g.includes('fml') || (NL && x.g.includes('ani'))) && !x.g.some(g => ['cmy', 'rly', 'crm', 'hrr', 'trl'].includes(g)) || (x.g.includes('ani') && x.g.includes('fml')));
  // Echte documentaires, geen speelfilm (JustWatch zet die soms ook bij docu). Buitenland strenger (daar veel reality).
  // Nederland: drama mag (docudrama), dat wordt per titel bekeken (DOC_DRM_OK / beschrijving)
  const notDoc = NL ? ['fnt', 'scf', 'act', 'hrr', 'cmy', 'trl'] : ['rly', 'drm', 'cmy', 'rma', 'fnt', 'scf', 'act', 'hrr', 'trl'];
  if (genre === 'docu' && jw) jw = jw.filter(x => !x.g.some(g => notDoc.includes(g)));
  for (const t of ['live', 'series', 'vod']) {
    const cats = (await categories(t).catch(() => [])).filter(c => browseLandOf(c.code) === land);
    const catById = new Map(cats.map(c => [c.id, c]));
    const catFits = x => !!catRe && catRe.test((catById.get(x.c)?.name || '').toUpperCase());
    if (t === 'live') {
      // Zenders alleen bij Alles of als de categorie het zegt (Kids, Sport...); docu = documentaires, geen zenders
      if (genre && (!catRe || genre === 'docu' || genre === 'drama')) continue;
      const all = await list('live').catch(() => []);
      const entries = all.filter(x => catById.has(x.c) && (!genre || catFits(x))).map(x => ({ x, cat: catById.get(x.c) }));
      out.live = mergeChannels(entries).map(m => ({ ...m.item, v: viewTrend('live:' + m.item.id) })).sort((a, b) => b.v - a.v).slice(0, 1500);
      continue;
    }
    // Nederland: de Nederlandse lijst (die staat al klaar). Ander land: de categorieën van dat land (soort eerst, hooguit 5)
    let pool;
    if (land === 'NL') pool = (await list(t).catch(() => [])).filter(x => catById.has(x.c));
    else {
      const ids = cats.slice().sort((a, b) => (catRe && catRe.test(b.name.toUpperCase()) ? 1 : 0) - (catRe && catRe.test(a.name.toUpperCase()) ? 1 : 0)).map(c => c.id);
      const ps = ids.map(id => (typeof fetchList === 'function' ? fetchList(t, id) : list(t, id)).catch(() => []));
      const all = await Promise.race([Promise.all(ps), new Promise(r => setTimeout(() => r(null), 8000))]);
      if (all) pool = all.flat();
      else { out.more = true; pool = (await Promise.all(ps.map(p => Promise.race([p, Promise.resolve(null)])))).filter(Boolean).flat(); }
    }
    let pick;
    const jwHere = jw && jwOk[t];
    if (NL) {
      // Nederland: alleen wat écht Nederlands/Vlaams is. Volgens JustWatch (Nederlandse/Belgische productie, op naam + jaartal,
      // geen kleine coproductie), of volgens de aanbieder: Nederlands gesproken (naam/categorie) of een beschrijving die het zegt
      // ("Videoland Original", "Nederlandse", NPO...). Buitenlandse titels in Nederlandse categorieën (Netflix, NPO...) dus niet.
      const catName = x => catById.get(x.c)?.name || '';
      const isJw = jwHere ? jwMatcher(jw, t, true) : null;
      // Vervolg op een Nederlandse film telt ook als Engelstalige coproductie ("Flodder in Amerika!" bij "Flodder", "100% Coco New York")
      const jwNLok = jwNL && jwNL.ok?.[t];
      const strongKeys = new Set();
      if (jwNLok) for (const j of jwNL) if (j.t === t && j.pc && nlStrongJ(j)) for (const n of [j.n, j.o]) { const k = n && jwKey(n); if (k && k.length >= 5) strongKeys.add(k); }
      const sequelOf = j => j.pc?.includes('NL') && [j.n, j.o].some(n => { const w = jwKey(n).split(' '); for (let i = 1; i < w.length; i++) if (strongKeys.has(w.slice(0, i).join(' '))) return true; return false; });
      const nlProd = jwNLok ? jwMatcher(jwNL, t, true, j => nlStrongJ(j) || sequelOf(j)) : isJw || (() => null);
      // Elke Nederlandse/Belgische (co)productie, voor titels bij Videoland/NPO/VTM of NL gesproken ("Do Not Hesitate")
const mainKey = n => popKey(String(n).replace(/\([^)]*[a-z][^)]*\)/gi, ' '));
      const dutchCatKeys = new Set(pool.filter(x => DUTCH_CAT.test(catName(x))).map(x => mainKey(x.n)));
      const nlAny = jwNLok ? jwMatcher(jwNL, t, true, j => !j.pc || j.pc.includes('NL') || (j.pc.includes('BE') && j.pc.every(c => ['BE', 'LU'].includes(c)) && !FRENCH_LOOK.test(j.o || j.n))) : () => null;
      // Buitenlands volgens de titel: oorspronkelijke titel tussen haakjes, ander land, letters die het Nederlands niet heeft
      const titleForeign = x => titleForeignN(x.n);
      // Zwak bewijs (categorie, Nederlandse titel, plaatsnaam) telt niet bij een buitenlands onderwerp ("Deense serie") zonder
      // Nederlandse titel, of samen met Engelse woordjes in de titel
      const weakOk = x => {
        if (titleForeign(x)) return false;
        const fp = !!x.p && FOREIGN_PLOT.test(x.p) && !NL_PLOT.test(x.p);
        return !(fp && (!NL_TITLE.test(x.n) || EN_TITLE.test(x.n)));
      };
      // JustWatch (Nederlandse/Belgische productie, geen kleine coproductie) is genoeg, ook met haakjes in de naam
      const dutch = x => NL_SPOKEN.test(x.n) || /GESPROKEN/i.test(catName(x)) || (!!nlProd(x) && !VERSION_FOREIGN(x.n))
        || (!titleForeign(x) && !!x.p && NL_PLOT.test(x.p))
        // Nederlandse coproductie waarvan dezelfde titel ook bij Videoland/NPO/VTM staat ("De bezette stad (Occupied City)")
        || (!VERSION_FOREIGN(x.n) && !!nlAny(x) && dutchCatKeys.has(mainKey(x.n)))
        || (weakOk(x) && (NL_BROADCAST_CAT.test(catName(x))
          // Nederlandse titel bij Videoland/NLZIET/NPO (die vertalen buitenlandse titels niet, Netflix en Disney+ wel);
          // een Nederlandse plaats in de beschrijving bij die makers of bij een Nederlandse titel
          || (DUTCH_CAT.test(catName(x)) && (NL_TITLE.test(x.n) || NL_IN_NAME.test(x.n) || !!nlAny(x)))
          // Nederlandse plaats in de beschrijving: bij Videoland/NPO, een Nederlandse titel, of als de plaats niet in de
          // (buitenlandse) titel staat ("Professor T.": Universiteit Antwerpen; niet "Amsterdam Narcos")
          || (!!x.p && NL_PLACE.test(x.p) && (DUTCH_CAT.test(catName(x)) || NL_TITLE.test(x.n) || !NL_PLACE.test(x.n)))));
      // Soort volgens de aanbieder: categorie, genre bij de serie, de naam of de beschrijving
      const pg = PROV_GENRES[genre];
      const notReality = x => !(x.p && REALITY_PLOT.test(x.p));
      const fits = genre === 'docu' ? x => (catFits(x) || (!!x.g && pg.test(x.g)) || DOCU_NAME.test(x.n) || DOCU_PLOT.test(x.p || '')) && notReality(x)
        : genre === 'kids' ? x => catFits(x) || (!!x.g && pg.test(x.g)) || KIDS_NAME.test(x.n) || (t === 'series' && NL_DUB.test(x.n))
          || (!!x.p && KIDS_PLOT.test(x.p) && !DOCU_PLOT.test(x.p) && notReality(x))
        : x => catFits(x) || (!!x.g && !!pg && pg.test(x.g));
      // Docu volgens JustWatch: geen reality volgens de beschrijving, docudrama alleen als het echt docu is
      const jwFits = genre !== 'docu' ? x => !!isJw(x) : x => {
        const j = isJw(x); if (!j) return false;
        if (j.g.includes('rly') && !notReality(x)) return false;
        return !j.g.includes('drm') || j.g.every(g => DOC_DRM_OK.includes(g)) || DOCU_PLOT.test(x.p || '');
      };
      if (isJw && jwg) pick = pool.filter(x => (jwFits(x) || fits(x)) && dutch(x));
      // Alles, of soort zonder JustWatch-soort (Kerst...): JustWatch (alle Nederlandse producties) zegt alleen of het Nederlands is
      else if (isJw) pick = pool.filter(x => (!genre || fits(x)) && dutch(x));
      // JustWatch niet bereikbaar: op categorie, naam en beschrijving (en een Nederlandse titel)
      else pick = pool.filter(x => (!genre || fits(x)) && (dutch(x) || (NL_TITLE.test(x.n) && weakOk(x))));
      // Docu: ook afleveringen/spin-offs van een Nederlandse docu die er al in staat ("Het verhaal van Nederland: ...",
      // "Ewout in de verslavingskliniek" bij "Ewout: ...")
      if (genre === 'docu' && t === 'series') {
        const pre = n => popKey(String(n).split(/:| - | – /)[0]);
        const bases = new Set(), franchise = new Set();
        for (const x of pick) {
          const p = pre(x.n), full = popKey(x.n);
          if (/:| - | – /.test(x.n) && p.length >= 4) { bases.add(p); franchise.add(p); }
          if (full.includes(' ')) bases.add(full);
        }
        const have = new Set(pick), fr = [...franchise];
        const spin = x => { const p = pre(x.n), k = popKey(x.n); return (p !== k && bases.has(p)) || fr.some(b => k.startsWith(b + ' ')); };
        // Geen shows/concerten van dezelfde artiest ("Jochem Myjer: ..."): niet in een concertcategorie en niet bij JustWatch als iets anders
        const jwAny = jwNL && jwNL.ok?.[t] ? jwMatcher(jwNL, t, true) : () => null;
        const notOther = x => { const j = jwAny(x); return !(j && !j.g.includes('doc')) && !CAT_GENRES.muziek.test(catName(x).toUpperCase()); };
        pick = pick.concat(pool.filter(x => !have.has(x) && spin(x) && notReality(x) && notOther(x) && dutch(x)));
      }
    } else if (genre) {
      // Ander land: JustWatch (wereldwijd populair van die soort) + categorieën die het zeggen
      const isJw = jwHere ? jwMatcher(jw, t, false) : () => false;
      pick = pool.filter(x => isJw(x) || catFits(x));
      // Nieuw en (nog) niet bij JustWatch: wat de aanbieder zelf als die soort aanmerkt
      const pg = PROV_GENRES[genre];
      if (pg && t === 'series') pick = pick.concat(pool.filter(x => (x.g ? pg.test(x.g) : genre === 'docu' && DOCU_PLOT.test(x.p || '')) && !isJw(x) && !catFits(x)));
    } else pick = pool;
    // Zelfde titel in meerdere versies: één (de beste). Series met een ander jaartal/landje erachter ook samen
    const nlSet = await nlCatSet(t), groups = new Map();
    for (const x of pick) { const k = titleKey(x.n); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
    looseMerge(groups, (into, from) => into.push(...from));
    out[t] = byPop(t, [...groups.values()].map(v => bestVersion(nicerFirst(v), nlSet))).slice(0, 3000);
  }
  return out;
}


// ===================== Alleen in de app =====================

// Base64 → tekst (EPG-titels)
function decodeB64(s) { try { return new TextDecoder().decode(Uint8Array.from(atob(s || ''), c => c.charCodeAt(0))); } catch { return ''; } }

// Netflix Top 10 Nederland: GitHub zet dit elke dag klaar in de repo (data/netflix-nl.json)
async function loadNetflixNL() {
  const saved = readJSON(NF_FILE, null);
  if (saved) useNetflix(saved);
  if ((saved && Date.now() - (saved.fetched || 0) < 12 * 3600e3) || !window.TV_REPO) return;
  try {
    const r = await realFetch(`https://raw.githubusercontent.com/${window.TV_REPO}/main/data/netflix-nl.json?t=${Date.now()}`);
    if (!r.ok) return;
    const d = await r.json();
    d.fetched = Date.now();
    writeJSON(NF_FILE, d); useNetflix(d);
  } catch {}
}

// Lijsten op de telefoon: per Nederlandse categorie ophalen (klein en snel), de complete
// film- en serielijst pas als je zoekt of "Alle films" opent (die is groot).
const ACTION = { live: 'get_live_streams', vod: 'get_vod_streams', series: 'get_series' };
function fetchList(type, cat) {
  return cached(`l6:${type}:${cat || 'all'}`, async () => {
    const raw = await api({ action: ACTION[type], category_id: cat || '' });
    return (Array.isArray(raw) ? raw : []).filter(x => !Number(x.is_adult)).map(x => slim(type, x));
  }, true, LIST_TTL);
}
const stable = new Map();
function concatStable(key, parts) {
  const c = stable.get(key);
  if (c && c.parts.length === parts.length && c.parts.every((p, i) => p === parts[i])) return c.arr;
  const arr = [].concat(...parts);
  stable.set(key, { parts, arr });
  return arr;
}
const fullReady = {}, fullLoading = {}, fullIndexed = {};
// De complete lijst (~130.000 films) in stukjes omzetten (zelfde sleutel als fetchList(type)), zodat het scherm
// tussendoor blijft bewegen. Daarna de zoekindex op de achtergrond; pas als die klaar is zoekt Zoeken in de hele lijst.
function loadFull(type) {
  return fullLoading[type] ||= cached(`l6:${type}:all`, async () => {
    const raw = await api({ action: ACTION[type], category_id: '' });
    const src = Array.isArray(raw) ? raw : [], out = [];
    for (let i = 0; i < src.length; i++) {
      if (i % 4000 === 3999) await pause();
      if (!Number(src[i].is_adult)) out.push(slim(type, src[i]));
    }
    return out;
  }, true, LIST_TTL).then(l => {
    fullReady[type] = l;
    searchIndex(type, l).then(() => { fullIndexed[type] = l; searchCache.clear(); }, () => {});
    return l;
  }).catch(e => { delete fullLoading[type]; throw e; });
}
// Zoeken: de complete lijst zodra de index daarvan klaar is, tot dan de Nederlandse (die is er al: geen wachten)
async function searchList(type) {
  if (type === 'live') return list('live');
  return fullIndexed[type] || nlItems(type);
}
// Niet wachten tot alle ~40 categorieën binnen zijn (bij de eerste start duurde dat minuten, want de aanbieder mag
// maar rustig gevraagd worden): wat er al is meteen tonen, de rest komt op de achtergrond binnen.
const nlGot = { vod: new Map(), series: new Map() }, nlAll = {};
// Eigen rij voor categorielijsten: hooguit 2 tegelijk onderweg, en het scherm dat je nu opent gaat voor
const catQ = []; let catBusy = 0;
function pumpCat() {
  while (catBusy < 2 && catQ.length) {
    const j = catQ.shift(); catBusy++;
    fetchList(j.type, j.id).then(j.res, () => j.res([])).finally(() => { catBusy--; pumpCat(); });
  }
}
function queueCat(type, id) {
  if (cache.has(`l6:${type}:${id}`)) return fetchList(type, id).catch(() => []);
  const had = catQ.find(j => j.type === type && j.id === id);
  if (had) return had.p;
  const j = { type, id }; j.p = new Promise(res => { j.res = res; }); catQ.push(j); pumpCat(); return j.p;
}
const preferCats = type => { const mine = catQ.filter(j => j.type === type), rest = catQ.filter(j => j.type !== type); catQ.length = 0; catQ.push(...mine, ...rest); };
async function nlItems(type) {
  // Kinder-categorieën als laatste ophalen (die rijen staan onderaan; de rest zie je eerst)
  const cats = (await categories(type)).filter(c => c.code === 'NL').map((c, i) => [KIDS_CAT.test(plain(c.name).toUpperCase()) ? 1 : 0, i, c]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(e => e[2]);
  const got = nlGot[type];
  const ps = cats.map(c => queueCat(type, c.id).then(l => { got.set(c.id, l); return l; }));
  preferCats(type);
  // Melden dat alles binnen is: alleen als er eerst iets ontbrak (één keer), anders zou de app blijven herladen
  const missing = got.size < cats.length;
  const all = nlAll[type] ||= Promise.all(ps).then(() => { if (missing) window.dispatchEvent(new Event('tv:lists')); });
  const t0 = Date.now();
  // Is er al iets? Dan meteen dat tonen. Anders wachten op de eerste twee categorieën (hooguit 6 s)
  while (got.size < Math.min(2, cats.length) && Date.now() - t0 < 6000) await Promise.race([all, new Promise(r => setTimeout(r, 120))]);
  if (got.size >= cats.length) delete nlAll[type];
  return concatStable('nl:' + type, cats.map(c => got.get(c.id)).filter(Boolean));
}
async function list(type, cat) {
  if (type === 'live') return fetchList('live', cat);
  if (cat) {
    const parts = await Promise.all(String(cat).split(',').map(id => fetchList(type, id)));
    return catList(type, concatStable(`c:${type}:${cat}`, parts), String(cat));
  }
  return fullReady[type] || nlItems(type);
}

// Alleen de gevraagde categorieën ophalen (bijv. de kinder-categorieën), niet alles
// (niet wachten op wat nog niet binnen is: dan eerst zonder, bij de volgende keer met)
async function listCats(type, ids) {
  await nlItems(type);
  const got = nlGot[type] || new Map();
  return concatStable(`cats:${type}:${[...ids].join(',')}`, [...ids].map(id => got.get(id)).filter(Boolean));
}

// Profielen, lijstjes en verder kijken: op de telefoon zelf
const COLORS = ['#ff375f', '#0a84ff', '#30d158', '#ff9f0a', '#bf5af2', '#64d2ff', '#ffd60a', '#ac8e68'];
const profiles = () => readJSON('profiles', []);
const profData = id => readJSON('prof:' + id, { favs: [], history: [] });
// ---- Weggehaalde films/series uit Verder kijken en Mijn lijst halen (zelfde regels als op de pc) ----
// Alleen als het ZEKER weg is: niet in de complete, verse lijst (minder dan 6 uur oud, groot genoeg) EN de aanbieder
// zegt zelf bij dat nummer dat er niets is. Op de telefoon alleen als de complete lijst toch al geladen is (zoeken,
// Alle films): nooit extra 30 MB downloaden alleen hiervoor. Eén keer per dag.
let gone = new Set(readJSON('weg', []));
const notGone = l => (Array.isArray(l) ? l : []).filter(x => !gone.has(x.k || (x.type + ':' + x.id)));
async function checkGone() {
  if (!cfg || braked()) return false;
  const sets = {};
  for (const type of ['vod', 'series']) {
    const h = cache.get('l6:' + type + ':all'), l = fullReady[type];
    if (!h || !Array.isArray(l) || Date.now() - h.t > 6 * 3600e3 || l.length < (type === 'vod' ? 5000 : 1000)) continue;
    sets[type] = new Set(l.map(x => String(x.id)));
  }
  if (!Object.keys(sets).length) return false;
  const cand = new Map();
  for (const p of profiles()) { const d = profData(p.id); for (const x of [...(d.history || []), ...(d.favs || [])]) {
    const k = x.k || (x.type + ':' + x.id);
    if ((x.type === 'vod' || x.type === 'series') && sets[x.type] && !sets[x.type].has(String(x.id)) && !gone.has(k)) cand.set(k, x);
  } }
  let n = 0;
  for (const [k, x] of [...cand].slice(0, 10)) {
    try {
      const j = x.type === 'vod' ? await api({ action: 'get_vod_info', vod_id: x.id, _bg: 1 }) : await api({ action: 'get_series_info', series_id: x.id, _bg: 1 });
      const empty = x.type === 'vod' ? !j?.movie_data?.stream_id : !Object.keys(j?.episodes || {}).length && (!j?.info || Array.isArray(j.info) || !j.info.name);
      if (empty) { gone.add(k); n++; }
    } catch {}
  }
  if (n) {
    writeJSON('weg', [...gone]);
    for (const p of profiles()) { const d = profData(p.id); d.history = notGone(d.history); d.favs = notGone(d.favs); writeJSON('prof:' + p.id, d); }
  }
  return true;
}
function dailyGone() {
  if (Date.now() - (readJSON('weg-controle', 0) || 0) < 24 * 3600e3) return;
  checkGone().then(ok => { if (ok) writeJSON('weg-controle', Date.now()); }).catch(() => {});
}
setTimeout(() => { dailyGone(); setInterval(dailyGone, 3600e3); }, 3 * 60e3);
const newId = () => [...crypto.getRandomValues(new Uint8Array(5))].map(b => b.toString(16).padStart(2, '0')).join('');

const searchCache = new Map();
// Alles alvast klaarzetten na het openen, zodat wisselen naar Films/Series/Zoeken meteen gaat
function warmUp() {
  if (!cfg) return;
  refreshCatalog().catch(() => {});
  loadNetflixNL();
  // Elke stap pas als je even niet tikt of scrolt: zo reageert de app altijd meteen op je vinger
  // (dit rekenwerk deelt de telefoon met het scherm). Trage telefoons wachten wat langer.
  const slow = (() => { try { return JSON.parse(localStorage.getItem('perf')) === 'slow'; } catch { return false; } })();
  const quiet = () => new Promise(res => {
    const check = () => performance.now() - (window.__lastInput || 0) > (slow ? 2000 : 1200) ? setTimeout(res, slow ? 150 : 50) : setTimeout(check, 400);
    check();
  });
  categories('live').then(() => list('live')).then(() => liveHome())
    .then(quiet).then(() => route('/api/rows?type=vod', {}))
    .then(quiet).then(() => route('/api/rows?type=series', {}))
    .then(async () => { for (const t of ['live', 'vod', 'series']) { await quiet(); await searchIndex(t, await searchList(t)); } })
    .catch(() => {});
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function route(url, init) {
  const u = new URL(url, 'http://app');
  const p = u.pathname, q = Object.fromEntries(u.searchParams);
  const method = (init.method || 'GET').toUpperCase();
  const body = () => { try { return JSON.parse(init.body || '{}'); } catch { return {}; } };
  const hdr = init.headers || {};
  const profileId = hdr['X-Profile'] || hdr['x-profile'] || (hdr.get && hdr.get('X-Profile'));
  let m;

  if (p === '/api/session') {
    if (!cfg) return { loggedIn: false, app: true };
    if (!account) { try { account = await (await realFetch(apiURL({}), { signal: AbortSignal.timeout(15000) })).json(); } catch {} }
    return { loggedIn: true, app: true, server: cfg.server, username: catalogAcc().username, user: account?.user_info || null, ffmpeg: false, lan: null, accounts: accList().length };
  }
  // Meter in Instellingen: kan de app bij de aanbieder? Bij twijfel hooguit eens per minuut kort kloppen (zonder inlog)
  if (p === '/api/health') {
    if (cfg && !braked() && healthView().state !== 'ok' && Date.now() - (route.probeAt || 0) > 60000) {
      route.probeAt = Date.now();
      let ok = false;
      // Een weigering (403/429/5xx) is geen "verbonden"
      try { const r = await realFetch(accBase(catalogAcc()) + '/', { method: 'HEAD', signal: AbortSignal.timeout(5000) }); ok = r.status === 401 || !isReject(r.status); } catch {}
      noteHealth(ok);
    }
    return healthView();
  }
  // Accounts (zelfde als op de pc): bekijken, toevoegen, primair maken, weghalen
  if (p === '/api/accounts' && cfg) {
    if (method === 'POST') { const r = await addAccount(body()); account = null; return r; }
    return accountsView();
  }
  if ((m = p.match(/^\/api\/accounts\/(\d+)(\/primary|\/name)?$/)) && cfg) {
    const i = Number(m[1]);
    if (m[2] === '/name' && method === 'POST') return renameAccount(i, body().name);
    if (m[2] === '/primary' && method === 'POST') { const r = setPrimary(i); account = null; return r; }
    if (!m[2] && method === 'DELETE') { const r = removeAccount(i); account = null; return r; }
  }
  if (p === '/api/login' && method === 'POST') {
    const b = body();
    const c = { server: String(b.server || '').trim(), username: String(b.username || '').trim(), password: String(b.password || '').trim() };
    if (!/^https?:\/\//.test(c.server)) c.server = 'http://' + c.server;
    let info;
    try { info = await (await realFetch(apiURL({}, c), { signal: AbortSignal.timeout(15000) })).json(); }
    catch (e) { throw new HttpError(502, 'Server niet bereikbaar (' + (e && e.message || e) + ')'); }
    if (Number(info?.user_info?.auth) !== 1) throw new HttpError(401, 'Gebruikersnaam of wachtwoord klopt niet');
    cfg = c; account = info; cache.clear(); accSticky.clear(); catalogPick = null; writeJSON('config', cfg);
    warmUp();
    return { ok: true };
  }
  if (p === '/api/logout' && method === 'POST') { cfg = null; account = null; cache.clear(); localStorage.removeItem('tv:config'); idb.clear(); return { ok: true }; }

  if (p === '/api/profiles') {
    if (method === 'POST') {
      const name = String(body().name || '').trim().slice(0, 20);
      if (!name) throw new HttpError(400, 'Vul een naam in');
      const all = profiles();
      const prof = { id: newId(), name, color: COLORS[all.length % COLORS.length] };
      writeJSON('profiles', [...all, prof]);
      return prof;
    }
    return profiles();
  }
  if ((m = p.match(/^\/api\/profiles\/(\w+)$/)) && method === 'DELETE') {
    writeJSON('profiles', profiles().filter(x => x.id !== m[1]));
    localStorage.removeItem('tv:prof:' + m[1]);
    return { ok: true };
  }
  if (p === '/api/gone') return [...gone];
  if ((m = p.match(/^\/api\/me\/(favs|history)$/))) {
    if (!profileId || !profiles().some(x => x.id === profileId)) throw new HttpError(400, 'Geen profiel');
    const d = profData(profileId);
    if (method === 'PUT') { const b = body(); d[m[1]] = notGone(b).slice(0, 500); writeJSON('prof:' + profileId, d); return { ok: true }; }
    return notGone(d[m[1]]);
  }

  if (!cfg) throw new HttpError(401, 'Niet ingelogd');

  // "Alles opnieuw laden": alles vergeten en vers ophalen bij de aanbieder
  if (p === '/api/refresh' && method === 'POST') {
    // Alleen de lijsten en de gids opnieuw; info/posters blijven (alles opnieuw = honderden vragen = blokkade)
    const LIST = /(^||)(cat:|l6:|epg:)/;
    // Bewaarde lijsten NIET weggooien (gaf op de pc een lege app toen de aanbieder niet antwoordde, 2026-12-05):
    // alleen als verouderd markeren, dan worden ze op een rustig moment opnieuw gehaald.
    if (braked()) return { ok: false, error: 'Even pauze bij de aanbieder, probeer het later' };
    for (const [k, h] of cache) if (LIST.test(k)) { h.t = 0; h.queued = false; h.busy = false; }
    stable.clear(); searchCache.clear();
    await route('/api/home?type=live', {});
    warmUp();
    return { ok: true };
  }

  if (p === '/api/home' && q.type === 'live') return liveHome();
  if (p === '/api/country') return liveCountry(q.code);
  if (p === '/api/categories') return rowCategories(q.type);
  if (p === '/api/list') { const l = await list(q.type, q.cat); return q.type === 'live' ? l.map(({ raw, ...x }) => x) : l; }
  if (p === '/api/rows') {
    const type = q.type === 'series' ? 'series' : 'vod';
    const [cats, all] = await Promise.all([rowCategories(type), list(type)]);
    const nl = cats.filter(c => c.code === 'NL');
    const lists = await Promise.all(nl.map(c => catList(type, all, c.id)));
    return memo(all, `rows:${nf.v}:${viewsVersion}`, () =>
      nl.map((c, i) => ({ id: c.id, name: c.name, total: lists[i].length, items: lists[i].slice(0, 24) })).filter(r => r.total));
  }
  if (p === '/api/all') {
    const type = q.type === 'series' ? 'series' : 'vod';
    await loadFull(type);
    const pool = await allPool(type);
    const off = Math.max(0, Number(q.offset) || 0), lim = Math.min(300, Number(q.limit) || 120);
    return { total: pool.length, items: pool.slice(off, off + lim) };
  }
  if (p === '/api/seriesyears') return seriesYears(String(q.ids || '').split(',').filter(x => /^\d+$/.test(x)), artNames(q.names));
  if (p === '/api/art') return artFor(q.type === 'series' ? 'series' : 'vod', String(q.ids || '').split(',').filter(x => /^\d+$/.test(x)), artNames(q.names));
  if (p === '/api/latest') {
    const pool = await nlPool('vod');
    return memo(pool, 'latest', () => pool.filter(x => x.i && !KIDS_ROW.test(x.n.toUpperCase()) && !isKid('vod', x)).sort((a, b) => b.a - a.a).slice(0, 40));
  }
  if (p === '/api/browse') return browse(q.land, q.genre);
  if (p === '/api/search' || p === '/api/suggest') {
    // Zoeken in alle zenders en álle films/series. De complete lijst (één verzoek per soort, 1 dag bewaard) komt bij
    // de eerste zoekopdracht op de achtergrond binnen; tot die er is zoeken we in de Nederlandse lijst.
    for (const t of ['vod', 'series']) if (!fullReady[t] && !fullLoading[t] && !braked()) loadFull(t).then(() => searchCache.clear(), () => {});
    const sort = p === '/api/search' ? (q.sort || 'match') : 'match';
    const key = sort + '|' + snorm(q.q || ''); // zelfde zoekvorm = zelfde antwoord ('spider-man' = 'spider man')
    if (!searchCache.has(key)) { searchCache.set(key, search(q.q, sort)); if (searchCache.size > 40) searchCache.delete(searchCache.keys().next().value); }
    const r = await searchCache.get(key);
    if (p === '/api/search') return r;
    const seen = new Set(), out = [];
    for (const x of [...r.live, ...r.vod, ...r.series].sort((a, b) => b.score - a.score || b.nl - a.nl)) {
      const k = fold(x.n); if (seen.has(k)) continue; seen.add(k); out.push(x.n); if (out.length >= 8) break;
    }
    return out;
  }
  // Andere versies van een film/serie (Nederlandse én internationale lijsten), voor als de gekozen versie kapot is
  if (p === '/api/alternatives') {
    const type = q.type === 'series' ? 'series' : 'vod';
    const key = titleKey(q.name || '');
    const cats = await categories(type);
    const parts = await Promise.all(cats.filter(c => c.code === 'NL' || c.code === 'ALL').map(c => fetchList(type, c.id).catch(() => [])));
    const nlSet = await nlCatSet(type);
    return [].concat(...parts)
      .filter(x => titleKey(x.n) === key && String(x.id) !== String(q.id))
      .sort((a, b) => versionScore(b, nlSet) - versionScore(a, nlSet))
      .slice(0, 6).map(x => ({ id: x.id, e: x.e, hq: x.hq }));
  }
  if (p === '/api/versions') {
    const type = q.type === 'series' ? 'series' : 'vod';
    const cats = await categories(type);
    const parts = await Promise.all(cats.filter(c => c.code === 'NL' || c.code === 'ALL').map(c => fetchList(type, c.id).catch(() => [])));
    return versionsOf(type, q.id, q.name, [].concat(...parts));
  }
  if (p === '/api/view' && method === 'POST') { const b = body(); if (/^(live|vod|series):\d+$/.test(b.k)) addView(b.k, b.item); return { ok: true }; }
  if (p === '/api/codec') return { codec: '' };
  if (p === '/api/top') return top10(['live', 'vod', 'series'].includes(q.type) ? q.type : 'live');
  if (p === '/api/archive/channels') return archiveChannels();
  if (p === '/api/archive/day') return archiveDay(q.id, q.date);
  // pre=1: alvast (vinger op een kaart, banner): achtergrondwerk. Zonder pre: echt geopend, dan gaat hij voor
  // (ook als hij al als achtergrondwerk in de rij stond, bijv. voor een jaartal of poster).
  if (p === '/api/vodinfo' || p === '/api/seriesinfo') {
    const vod = p === '/api/vodinfo', k = (vod ? 'vi:' : 'si:') + q.id;
    const pr = cached(k, () => api({ action: vod ? 'get_vod_info' : 'get_series_info', [vod ? 'vod_id' : 'series_id']: q.id, _bg: q.pre || q.soft ? true : 'now', _tag: k }), true, vod ? 7 * 864e5 : 864e5); // soft (banner) = achtergrondwerk
    if (!q.pre && !q.soft) { promoteApi(k); return vod ? pr : freshSeries(k, q.id, pr); }
    if (q.soft) { pr.catch(() => {}); return (await Promise.race([pr.catch(() => null), new Promise(r => setTimeout(() => r(null), 4000))])) || { pending: 1 }; }
    pr.catch(() => {});
    return (await Promise.race([pr.catch(() => null), new Promise(r => setTimeout(() => r(null), 30))])) || { pending: 1 };
  }
  if (p === '/api/sport') return sportToday();
  if (p === '/api/conns') return connTotals().catch(() => ({ active: -1, max: 0 }));
  if (p === '/api/learned') return learnView();
  if (p === '/api/segments') return episodeSegments(q.name || '', q.year, q.tmdb, q.s, q.e).catch(() => ({}));
  if (p === '/api/subs') return subtitleList(q.type === 'series' ? 'series' : 'movie', q.name || '', q.year, q.tmdb, q.s, q.e).catch(() => []);
  if (p === '/api/epgnow') return epgNow(String(q.ids || '').split(',').filter(x => /^\d+$/.test(x)));
  if (p === '/api/extra') return titleExtra(q.type === 'series' ? 'series' : 'vod', q.name || '').catch(() => ({ imdb: 0, similar: [] }));
  if (p === '/api/epg') {
    const pe = cached('epg:' + q.id, () => api({ action: 'get_short_epg', stream_id: q.id, limit: 3, _bg: 'now', _tag: 'epg:' + q.id }), false, 5 * 60e3);
    promoteApi('epg:' + q.id); pe.catch(() => {});
    const j = (await Promise.race([pe.catch(() => null), new Promise(r => setTimeout(() => r(null), 5000))])) || {};
    return (j.epg_listings || []).map(e => ({ t: decodeB64(e.title), d: decodeB64(e.description), s: Number(e.start_timestamp), e: Number(e.stop_timestamp) }));
  }
  throw new HttpError(404, 'Onbekend: ' + p);
}

// De app vraagt /api/... zoals bij de pc; hier wordt dat in de app zelf beantwoord
window.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!url.startsWith('/api/')) return realFetch(input, init);
  try {
    const data = await route(url, init);
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: e.message }), { status: e.status || 502, headers: { 'Content-Type': 'application/json' } });
  }
};

// Voor de speler: rechtstreekse adressen bij de aanbieder.
// pick("live/123.ts") kiest het account (primair, of het andere als daar al iemand kijkt); failed(url) = dit account
// gaf geen beeld (vol): de volgende keer meteen het andere.
const urlAcc = new Map();
const urlAt = new Map(); // wanneer dit adres gekozen werd
// Elke verbinding van de speler wordt bijgehouden (zoals op de pc): nooit meer schermen per account openen dan mag.
// Deze aanbieder blokkeert je internetadres als er veel "vol"-weigeringen binnenkomen.
const urlHold = new Map();
async function pickURL(p, vod, avoid) {
  if (braked()) return null; // noodrem: even niets naar de aanbieder
  // Een telefoon speelt één ding tegelijk: wat hiervoor speelde is nu echt gestopt. Meteen vrijgeven (telt daarna als
  // "net gestopt" en mag vervangen worden), anders zei hij bij snel een andere film kiezen "alle schermen bezet"
  for (const u of [...urlHold.keys()]) releaseURL(u, 0);
  for (const [k, h] of relLater) { relLater.delete(k); h(); }
  const r = await streamURL(p, { sticky: vod ? STICKY_VOD : STICKY_LIVE, avoid });
  if (r.full) return null; // alles bezet: niet proberen
  if (r.fresh) try { await connGate(); } catch { return null; }
  urlAcc.set(r.url, r.acc); urlAt.set(r.url, Date.now());
  if (!urlHold.has(r.url)) urlHold.set(r.url, holdConn(r.acc, 0, lingerFor(p)));
  return r.url;
}
const relLater = new Map(); // gestopt, maar nog even als bezet geteld
function releaseURL(url, ms) {
  const h = urlHold.get(url); if (!h) return; urlHold.delete(url);
  if (ms === 0) return h();
  const k = {}; relLater.set(k, h); setTimeout(() => { if (relLater.delete(k)) h(); }, ms == null ? 1000 : ms);
}
// Telefoon: strengere grenzen dan de pc (een verse telefoon zonder lessen vroeg vroeger 24 vragen in 17 s)
function phoneLimits(T) {
  T.apiGap = Math.max(T.apiGap, 1500); T.nowGap = 400;
  T.perMin = Math.min(T.perMin, 16); T.bgPerMin = Math.min(T.bgPerMin, 8); T.per10 = 5;
}
loadLearned();
window.TVBackend = {
  direct: () => cfg ? { base: accBase(catalogAcc()), creds: accCreds(catalogAcc()) } : null,
  pick: (p, vod) => pickURL(p, vod),
  // Speler gestopt: dit scherm komt vrij zodra de aanbieder het loslaat (live ~4 s, film ~5 min)
  // now = meteen vrij (zappen: de nieuwe zender mag direct op hetzelfde account)
  release: (url, vod) => releaseURL(url, vod === 'now' ? 0 : vod ? T.holdFilm : T.holdLive),
  // Kreeg dit adres geen beeld? Als het account vol zat: één keer het andere account, alleen als dat vrij is
  // Alleen een echt vol/weigerend account telt voor de noodrem: een versie die niet bestaat (404/time-out) niet,
  // anders zetten 3 dode filmversies de rem er minutenlang op. (Geen antwoord/weigering telt accInfo zelf al.)
  failed: async (url, p, vod) => {
    const a = urlAcc.get(url), at = urlAt.get(url) || 0; releaseURL(url, vod ? T.holdFilm : T.holdLive);
    if (braked() || !a) return null;
    // Al recent (na het kiezen van dit adres) gevraagd? Dan dat antwoord gebruiken, geen extra vraag aan de aanbieder
    const two = accList().length >= 2;
    const u = await accInfo(a, Math.max(Date.now() - at, two ? 0 : 30000));
    const full = !!u && (Number(u.active_cons) || 0) >= (Number(u.max_connections) || 1);
    if (full) noteReject('telefoon: account vol');
    if (braked() || !two) return null;
    if (u && accValid(u) && !full) return null;
    markBusy(a);
    const next = await pickURL(p, vod, a);
    return next && next !== url ? next : null;
  },
  // Viel een lopende stream weg? Deze aanbieder gooit de oudste kijker eruit als iemand anders (bijv. UHF) op
  // hetzelfde account gaat kijken. Dan niet terugpakken (dan gooien jullie elkaar om de beurt eruit = blokkade),
  // maar verder op het andere account. Geeft: nieuw adres, 'full' (alles bezet), 'brake' (noodrem: even pauze)
  // of null (niet weggegooid).
  moved: async (url, p, vod) => {
    const a = urlAcc.get(url); releaseURL(url, 0);
    if (!a) return null;
    if (braked()) return 'brake';
    // Je eigen weggevallen zender telt bij de aanbieder nog ~4 s mee: eerst even wachten, anders lijkt het account vol
    if (!vod) await new Promise(r => setTimeout(r, 5000));
    const u = await accInfo(a, 0);
    if (!(u && (Number(u.active_cons) || 0) >= (Number(u.max_connections) || 1))) return null;
    // Maar één account: er is geen ander account om naar uit te wijken (dan gewoon opnieuw verbinden)
    if (accList().length < 2) return null;
    plog('kick'); markBusy(a);
    return (await pickURL(p, vod, a)) || (braked() ? 'brake' : 'full');
  },
  accounts: () => accList().length,
  paused: () => braked() ? brake.until : 0, // noodrem actief: tot wanneer (ms)
};
warmUp();
})();
