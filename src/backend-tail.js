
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
