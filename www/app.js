'use strict';
// ================= Basis =================
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const main = $('#main');
const video = $('#video');
const playerEl = $('#player');
const UA = navigator.userAgent;
const IS_IOS = /iPhone|iPad|iPod/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1);
const APPLE_NATIVE = (IS_IOS || (/Safari/.test(UA) && !/Chrome|Chromium|Edg|Android|Firefox/.test(UA))) && !!video.canPlayType('application/vnd.apple.mpegurl');

const S = { tab: 'live', session: null, favs: [], hist: [], pages: {}, lists: new Map(), cats: {}, profile: null, profiles: [] };
const items = new Map();

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// Valt de verbinding met de pc even weg (pc herstart, wifi hapert)? Dan stil opnieuw proberen
// in plaats van "Load failed" te tonen; na een paar pogingen een rustige melding bovenaan.
async function api(url, opts = {}) {
  const get = !opts.method || opts.method === 'GET';
  for (let attempt = 0; ; attempt++) {
    let r;
    try { r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...(S.profile ? { 'X-Profile': S.profile.id } : {}) } }); }
    catch (e) {
      if (!get || attempt >= 6) { offline(true); throw new Error('Geen verbinding met de pc'); }
      if (attempt >= 1) offline(true);
      await new Promise(res => setTimeout(res, Math.min(4000, 500 * 2 ** attempt)));
      continue;
    }
    offline(false);
    if (r.status === 401) { showLogin(); throw new Error('Niet ingelogd'); }
    if (r.status >= 500 && get && attempt < 3) { await new Promise(res => setTimeout(res, 800)); continue; }
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'Fout ' + r.status);
    return j;
  }
}
let offlineShown = false;
function offline(on) {
  if (on === offlineShown) return;
  offlineShown = on;
  let bar = $('#offline');
  if (!bar) { bar = document.createElement('div'); bar.id = 'offline'; bar.className = 'offline'; bar.textContent = S.session?.app ? 'Geen verbinding, opnieuw proberen…' : 'Verbinding met je pc herstellen…'; document.body.appendChild(bar); }
  bar.classList.toggle('on', on);
}
const put = (url, body) => api(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  const host = document.fullscreenElement || document.body; if (t.parentNode !== host) host.appendChild(t); // ook zichtbaar bij volledig scherm
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 2200);
}

// Speler-bibliotheken pas laden als ze nodig zijn (de app start daardoor sneller)
const loadScript = src => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
let enginesP = null;
const engines = () => enginesP ||= Promise.all([
  loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.6.13/dist/hls.min.js'),
  loadScript('https://cdn.jsdelivr.net/npm/mpegts.js@1.8.2/dist/mpegts.min.js'),
]).catch(e => { enginesP = null; throw e; });

// ================= Namen netjes maken =================
const SMALLCAPS = { 'ᴀ': 'A', 'ʙ': 'B', 'ᴄ': 'C', 'ᴅ': 'D', 'ᴇ': 'E', 'ꜰ': 'F', 'ɢ': 'G', 'ʜ': 'H', 'ɪ': 'I', 'ᴊ': 'J', 'ᴋ': 'K', 'ʟ': 'L', 'ᴍ': 'M', 'ɴ': 'N', 'ᴏ': 'O', 'ᴘ': 'P', 'ʀ': 'R', 'ꜱ': 'S', 'ᴛ': 'T', 'ᴜ': 'U', 'ᴠ': 'V', 'ᴡ': 'W', 'ʏ': 'Y', 'ᴢ': 'Z' };
const SUP = /[ᴬ-ᵪᶛ-ᶿʰ-˿⁰-₟]/g;
const KEEP = new Set(['NL', 'BE', 'DE', 'UK', 'US', 'TV', 'NPO', 'RTL', 'SBS', 'ESPN', 'DAZN', 'HBO', 'UFC', 'MMA', 'PPV', 'F1', 'IMDB', 'BBC', 'ITV', 'VTMGO', 'NOS', 'TLC', 'MTV', 'TMF', 'AT5', 'BVN', 'XL', 'ZDF', 'ARD', 'WDR', 'NDR', 'SWR', 'BR', 'ORF', 'CNN', 'NBC', 'ABC', 'CW', 'FX', 'MAX', 'NLZIET', 'TV+', 'NPO+']);
// Versiering (✦●✦●, ★, emoji's) weg, titel blijven staan
const DECOR = /[←-⇿⌀-⏿─-➿⤀-⥿⬀-⯿〰〽️‍⃣]|\p{Extended_Pictographic}/gu;
const stripDecor = s => String(s || '').replace(/([A-Za-z])⚽️?(?=[A-Za-z])/g, '$1O').replace(DECOR, ' ').replace(/\s{2,}/g, ' ').trim();
const fixCaps = s => stripDecor(s).replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ]/g, c => SMALLCAPS[c]);
// 16K/8K/4K/UHD/VIP-versiering weglaten: dat is reclame, geen echte kwaliteit
function tidyCat(s) {
  s = fixCaps(fixCaps(String(s || '')).replace(SUP, '').normalize('NFKC'));
  s = s.replace(/\b(16K|8K|4K|UHD|FHD|VIP|HQ|RAW|QHD)\b|\(TEST\)/gi, '').replace(/\s+/g, ' ').trim();
  return s.split(/(\s+)/).map(w => {
    const u = w.toUpperCase();
    if (KEEP.has(u.replace(/[^A-Z0-9+]/g, ''))) return u;
    if (/^[A-ZÀ-Ý&'+.-]{3,}$/.test(w)) return w[0] + w.slice(1).toLowerCase();
    return w;
  }).join('').replace(/^[\s|&-]+|[\s|&-]+$/g, '') || 'Overig';
}
const nameYearOf = n => (String(n || '').match(/\((19\d\d|20\d\d)\)/) || [])[1] || '';
const tidyName = s => fixCaps(String(s || '')).replace(SUP, '').replace(/^\s*\[[^\]]{1,24}\]\s*/, '').replace(/^\s*(16K|8K|4K|UHD|FHD|HD|SD)\s*[|:-]\s*/i, '').replace(/\s+/g, ' ').trim();
const initials = n => esc(tidyName(n).replace(/[^\p{L}\p{N} ]/gu, '').split(' ').filter(Boolean).slice(0, 2).map(w => w.slice(0, w.length < 4 ? 4 : 1)).join(' ').slice(0, 8) || '•');
// Series: het jaartal van het laatste seizoen in plaats van het startjaar ("Manifest (2018 - 2023)" wordt "Manifest (2023)").
// Meteen: het nieuwste jaar uit de naam. Zodra een serie in beeld komt haalt de app (op de achtergrond) het jaar
// van de nieuwste aflevering op en past het aan; dat wordt onthouden.
const YEAR_RE = /\s*\(\s*(19|20)\d\d\s*(-\s*((19|20)\d\d)?\s*)?\)\s*$/;
const lastSeason = {};
try { Object.assign(lastSeason, JSON.parse(localStorage.getItem('lastSeason2')) || {}); } catch {}
const yearFromName = n => Math.max(0, ...[...String(n || '').matchAll(/\b(19\d\d|20\d\d)\b/g)].map(m => +m[1]).filter(y => y <= new Date().getFullYear() + 1));
const seriesName = x => { const n = tidyName(x.n).replace(YEAR_RE, ''); const y = lastSeason[x.id] || yearFromName(x.n) || +x.y || 0; return y ? `${n} (${y})` : n; };
function rememberYears(m) {
  for (const [id, y] of Object.entries(m)) if (y) lastSeason[id] = y;
  try { localStorage.setItem('lastSeason2', JSON.stringify(lastSeason)); } catch {}
}
const yearQueue = new Set();
let yearTimer, yearBusy = false;
const yearIO = new IntersectionObserver(es => es.forEach(e => {
  if (!e.isIntersecting) return;
  yearIO.unobserve(e.target);
  const id = e.target.dataset.sy;
  if (id && !lastSeason[id]) { yearQueue.add(id); clearTimeout(yearTimer); yearTimer = setTimeout(flushYears, 400); }
}), { rootMargin: '200px 300px' });
const yearRetry = new Set();
async function flushYears() {
  if (yearBusy || !yearQueue.size) return;
  yearBusy = true;
  const ids = [...yearQueue].slice(0, 8); ids.forEach(id => yearQueue.delete(id));
  const names = Object.fromEntries(ids.map(id => [id, $(`[data-sy="${CSS.escape(id)}"]`)?.textContent || '']));
  try {
    const m = await api(`/api/seriesyears?ids=${ids.join(',')}&names=${encodeURIComponent(JSON.stringify(names))}`);
    rememberYears(m);
    for (const id of ids) if (!(id in m) && !yearRetry.has(id) && yearRetry.add(id)) setTimeout(() => { if (document.querySelector(`[data-sy="${CSS.escape(id)}"]`)) { yearQueue.add(id); flushYears(); } }, 20000);
    for (const [id, y] of Object.entries(m)) if (y) $$(`[data-sy="${CSS.escape(id)}"]`).forEach(el => { el.textContent = el.textContent.replace(YEAR_RE, '') + ` (${y})`; el.removeAttribute('data-sy'); });
  } catch {}
  yearBusy = false;
  if (yearQueue.size) setTimeout(flushYears, 600); // rustig aan: niet alles tegelijk (zwakke telefoon, aanbieder)
}
// Speelduur netjes: "1 u 54 min" (de aanbieder geeft soms "01:54:00", soms alleen minuten "114")
// Soms klopt "duration_secs" niet (bijv. 91 terwijl de film 01:31:00 duurt): dan telt de langste van de twee,
// en een "lengte in seconden" van minder dan 10 minuten bij een film is eigenlijk in minuten.
function durSecs(i) {
  const secs = Number(i?.duration_secs) || 0;
  const d = String(i?.duration || '').trim();
  let s = 0;
  if (/^\d+:\d+(:\d+)?$/.test(d)) s = d.split(':').reduce((a, v) => a * 60 + Number(v), 0) * (d.split(':').length === 2 ? 60 : 1);
  else if (/^\d+$/.test(d)) s = Number(d) * 60;
  if (s > 5 * 3600 && d.split(':').length === 2) s /= 60; // "45:00" = minuten:seconden, geen 45 uur
  s = Math.max(s, secs);
  if (s > 0 && s < 600 && secs >= 15) s = secs * 60;
  return s;
}
function fmtDuration(i) {
  const s = durSecs(i);
  if (s < 60) return '';
  const h = Math.floor(s / 3600), m = Math.round(s % 3600 / 60);
  return h ? `${h} u ${m} min` : `${m} min`;
}
const fmtTime = s => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };

const COUNTRIES = {
  BE: 'België', DE: 'Duitsland', UK: 'Verenigd Koninkrijk', GB: 'Verenigd Koninkrijk', EN: 'Engels', US: 'Verenigde Staten', FR: 'Frankrijk', TR: 'Turkije',
  AR: 'Arabisch', ES: 'Spanje', IT: 'Italië', PT: 'Portugal', PL: 'Polen', AL: 'Albanië', AT: 'Oostenrijk', CH: 'Zwitserland', SE: 'Zweden', NO: 'Noorwegen',
  DK: 'Denemarken', FI: 'Finland', RO: 'Roemenië', BG: 'Bulgarije', GR: 'Griekenland', CY: 'Cyprus', RU: 'Rusland', UA: 'Oekraïne', IN: 'India', PK: 'Pakistan',
  MA: 'Marokko', EX: 'Ex-Joegoslavië', EXYU: 'Ex-Joegoslavië', HU: 'Hongarije', CZ: 'Tsjechië', SK: 'Slowakije', IR: 'Iran', KU: 'Koerdisch', AF: 'Afrika',
  CA: 'Canada', LAT: 'Latijns-Amerika', BR: 'Brazilië', MX: 'Mexico', AU: 'Australië', SR: 'Suriname', CW: 'Curaçao', LU: 'Luxemburg', MK: 'Noord-Macedonië',
  ALL: 'Internationaal', MULTI: 'Multi', OVERIG: 'Overig',
};
const countryName = c => COUNTRIES[c] || c;

// ================= Profielen =================
const profileKey = k => `${k}:${S.profile?.id}`;
function avatarHTML(p, size = '') {
  return `<span class="avatar ${size}" style="--c:${esc(p.color)}">${esc((p.name || '?').trim()[0]?.toUpperCase() || '?')}</span>`;
}
async function showWho(manage = false) {
  hideAll(); hideSplash();
  $('#who').hidden = false;
  S.profiles = await api('/api/profiles').catch(() => []);
  $('#who h1').textContent = manage ? 'Profielen beheren' : 'Wie kijkt er?';
  $('#whoList').innerHTML = S.profiles.map(p => `<div class="who-item"><button class="who-btn" data-pid="${esc(p.id)}">${avatarHTML(p, 'xl')}${manage ? '<span class="who-del">−</span>' : ''}</button><span>${esc(p.name)}</span></div>`).join('') +
    `<div class="who-item"><button class="who-btn" id="whoAdd"><span class="avatar xl add">+</span></button><span>Nieuw profiel</span></div>`;
  $('#whoEdit').textContent = manage ? 'Klaar' : 'Profielen beheren';
  $('#whoEdit').hidden = !S.profiles.length;
  $('#whoEdit').onclick = () => showWho(!manage);
  $$('#whoList [data-pid]').forEach(b => b.onclick = async () => {
    const p = S.profiles.find(x => x.id === b.dataset.pid);
    if (manage) {
      if (!confirm(`Profiel "${p.name}" verwijderen? Zijn of haar lijst gaat dan weg.`)) return;
      await api('/api/profiles/' + p.id, { method: 'DELETE' }); return showWho(true);
    }
    choose(p);
  });
  $('#whoAdd').onclick = () => {
    $('#whoList').innerHTML = `<form class="who-new" id="whoForm"><span class="avatar xl add">+</span><input name="name" placeholder="Naam" maxlength="20" required autocomplete="off"><button class="btn primary wide">Profiel maken</button><button type="button" class="link" id="whoCancel">Annuleren</button></form>`;
    $('#whoForm input').focus();
    $('#whoCancel').onclick = () => showWho();
    $('#whoForm').onsubmit = async e => {
      e.preventDefault();
      const p = await api('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: e.target.name.value }) });
      choose(p);
    };
  };
}
async function choose(p) {
  S.profile = p; store.set('profile', p.id);
  S.hist = store.get(profileKey('history'), []);
  S.favs = store.get(profileKey('favs'), []);
  $('#who').hidden = true;
  for (const el of Object.values(S.pages)) el.remove();
  S.pages = {};
  startApp();
  const [f, h, weg] = await Promise.all([api('/api/me/favs').catch(() => null), api('/api/me/history').catch(() => null), api('/api/gone').catch(() => [])]);
  // Titels die de aanbieder zeker heeft weggehaald (pc controleert dat): ook uit wat op dit apparaat bewaard staat
  if (Array.isArray(weg) && weg.length) { const w = new Set(weg); S.hist = S.hist.filter(x => !w.has(x.k)); S.favs = S.favs.filter(x => !w.has(x.k)); }
  // Samenvoegen in plaats van overschrijven: per titel telt de nieuwste plek (pc of telefoon), zo gaat er nooit iets verloren
  const merged = h ? mergeHist(S.hist, h) : null;
  const changed = (f && JSON.stringify(f) !== JSON.stringify(S.favs)) || (merged && JSON.stringify(merged) !== JSON.stringify(S.hist));
  if (f) { S.favs = f; store.set(profileKey('favs'), f); }
  if (merged) { S.hist = merged; store.set(profileKey('history'), merged); if (JSON.stringify(merged) !== JSON.stringify(h)) put('/api/me/history', merged); }
  if (changed && S.pages[S.tab]) { S.pages[S.tab].remove(); delete S.pages[S.tab]; setTab(S.tab); }
}

// ================= Mijn lijst & verder kijken (per profiel, gedeeld tussen pc en telefoon) =================
const favKey = (type, id) => `${type}:${id}`;
const isFav = k => S.favs.some(f => f.k === k);
function toggleFav(k) {
  const it = items.get(k); if (!it) return;
  if (isFav(k)) { S.favs = S.favs.filter(f => f.k !== k); toast('Verwijderd uit Mijn lijst'); }
  else { S.favs.unshift({ k, type: it.type, id: it.id, n: it.n, i: it.i, c: it.c, e: it.e, b: it.b, p: it.p, alt: it.alt }); toast('Opgeslagen in Mijn lijst'); }
  $$(`[data-fav="${CSS.escape(k)}"]`).forEach(el => el.classList.toggle('on', isFav(k)));
  if (P.favKey === k) $('#pFav').classList.toggle('on', isFav(k));
  store.set(profileKey('favs'), S.favs);
  put('/api/me/favs', S.favs);
  if (S.tab === 'mine') renderMine();
}
// Weggehaalde titels blijven als 'gone' bewaard (met tijd), zodat een ander apparaat ze niet terugzet
const hist = () => S.hist.filter(x => !x.gone);
function removeHist(k) {
  const x = S.hist.find(h => h.k === k); if (!x) return;
  S.hist = capHist([{ k, type: x.type, id: x.id, gone: 1, t: Date.now() }, ...S.hist.filter(h => h.k !== k)]);
  store.set(profileKey('history'), S.hist);
  flushHist();
  $$(`.card[data-rm="${CSS.escape(k)}"]`).forEach(c => c.remove());
  $$('.shelf').forEach(s => { if (s._list) s._list = s._list.filter(x => favKey(s._type, x.id) !== k); if (s._list && !s._list.length && !s.querySelector('.card')) s.closest('.row')?.remove(); });
  if (S.tab === 'mine') renderMine();
  toast('Verwijderd uit Verder kijken');
}
let histTimer;
function mergeHist(a, b) {
  const m = new Map();
  for (const x of [...(a || []), ...(b || [])]) { const o = m.get(x.k); if (!o || (x.t || 0) > (o.t || 0)) m.set(x.k, x); }
  return capHist([...m.values()].sort((x, y) => (y.t || 0) - (x.t || 0)));
}
// Zenders tellen apart mee: vroeger duwde zappen langs veel zenders je films en series uit "verder kijken"
const capHist = list => { let live = 0, rest = 0, gone = 0; return list.filter(x => x.gone ? ++gone <= 200 : x.type === 'live' ? ++live <= 30 : ++rest <= 150); };
// Zelfde titel, andere versie/bron (ander nummer bij de aanbieder): toch weten waar je was
const histName = n => tidyName(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function findHist(type, it) {
  const k = favKey(type, it.id), n = histName(it.n);
  return hist().find(x => x.k === k) || (n ? hist().find(x => x.type === type && (x.pos || x.ep) && histName(x.n) === n) : null);
}
// Per aflevering onthouden waar je was (niet alleen de laatste aflevering)
const epPos = (h, id) => { const p = h?.eps?.[id]; if (p) return { pos: p[0], dur: p[1] }; return h?.ep && String(h.ep.id) === String(id) ? { pos: h.pos || 0, dur: h.dur || 0 } : null; };
function saveHist(entry) {
  const prev = S.hist.find(x => x.k === entry.k && !x.gone);
  if (entry.type === 'series') {
    const eps = { ...(prev?.eps || {}) };
    if (entry.ep && entry.pos != null) { delete eps[entry.ep.id]; eps[entry.ep.id] = [Math.round(entry.pos), Math.round(entry.dur || 0)]; }
    const keys = Object.keys(eps); for (const x of keys.slice(0, Math.max(0, keys.length - 300))) delete eps[x];
    entry = { ...entry, eps };
    if (!entry.ep && prev?.ep) entry = { ...entry, ep: prev.ep, pos: prev.pos, dur: prev.dur };
  }
  S.hist = capHist([{ ...entry, t: Date.now() }, ...S.hist.filter(x => x.k !== entry.k)]);
  store.set(profileKey('history'), S.hist);
  clearTimeout(histTimer); histTimer = setTimeout(flushHist, 3000);
}
// Meteen opslaan (ook als het venster/de app wordt gesloten): keepalive laat het verzoek afmaken
function flushHist() {
  clearTimeout(histTimer);
  if (!S.profile) return;
  fetch('/api/me/history', { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Profile': S.profile.id }, body: JSON.stringify(S.hist) }).catch(() => {});
}
addEventListener('pagehide', () => { saveProgress(); flushHist(); if (connPlaying && !P.casting) stopStreams(); });
// Terug in de app na een tijdje (of elk halfuur open): kijken of er nieuwe films/series zijn
let lastFresh = Date.now();
// Telefoon: bij de eerste start komen de film-/seriecategorieën rustig binnen; als alles er is de rijen bijwerken
window.addEventListener('tv:lists', () => { for (const t of ['vod', 'series']) S.pages?.[t]?._refresh?.(); });
const freshen = () => { if (Date.now() - lastFresh < 20 * 60e3) return; lastFresh = Date.now(); for (const el of Object.values(S.pages)) el._refresh?.(); checkNews(); };
document.addEventListener('visibilitychange', () => { if (document.hidden) { saveProgress(); flushHist(); } else freshen(); });
setInterval(() => { if (!document.hidden && playerEl.hidden) freshen(); }, 5 * 60e3);

// ================= Lijsten laden =================
async function getCats(type) {
  if (!S.cats[type]) S.cats[type] = api('/api/categories?type=' + type).catch(e => { delete S.cats[type]; throw e; });
  return S.cats[type];
}
async function getList(type, cat) {
  const k = type + ':' + cat;
  if (!S.lists.has(k)) S.lists.set(k, api(`/api/list?type=${type}&cat=${encodeURIComponent(cat)}`).catch(e => { S.lists.delete(k); throw e; }));
  return S.lists.get(k);
}
// Eerst direct uit het geheugen van het apparaat tonen, daarna stil verversen
async function cachedApi(url, onFresh) {
  const key = 'c:' + url, old = store.get(key, null);
  const fresh = api(url).then(v => { store.set(key, v); if (old && onFresh && JSON.stringify(v) !== JSON.stringify(old)) onFresh(v); return v; });
  if (old) { fresh.catch(() => {}); return old; }
  return fresh;
}

// ================= Kaarten =================
// Beschrijving ingeklapt onder een balk: elke film/serie ziet er hetzelfde uit; tik op de balk om de tekst te lezen
const plotBar = (label, text, credits = '') => `<div class="plot-box"><button class="plot-bar" data-plotbar><span>${esc(label)}</span><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button><div class="plot-more">${text ? `<p class="plot">${esc(text)}</p>` : '<p class="plot muted">Geen beschrijving beschikbaar.</p>'}${credits ? `<div class="credits">${credits}</div>` : ''}</div></div>`;
const X_ICON = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
const HEART = '<svg viewBox="0 0 24 24"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/></svg>';
const PLAY_ICON = '<svg viewBox="0 0 24 24"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>';
// Dikke pijlpunt (zonder staafje) achter "Bekijk meer", even hoog als de tekst
const SEE_ICON = '<svg viewBox="0 0 12 20" class="see-ico" aria-hidden="true"><path d="M0 0h4.6l7.4 10-7.4 10H0l7.4-10z" fill="currentColor"/></svg>';
const CHEVRON = '<svg viewBox="0 0 24 24" class="chev"><path d="M9 5l7 7-7 7"/></svg>';
// Nette plek voor titels zonder plaatje (kleur afgeleid van de titel) terwijl we er een zoeken
function placeholder(n) {
  let h = 0; for (const ch of String(n)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `<span class="ph" style="--h:${h % 360}"><span>${esc(tidyName(n).replace(/\s*\((19|20)\d\d\)\s*$/, ''))}</span></span>`;
}
// TMDB-posters in het formaat dat een kaart nodig heeft (342 px breed) i.p.v. 600-2000 px:
// veel minder data en geheugen, vooral merkbaar op een iPhone
const TMDB = /^https?:\/\/(?:www\.themoviedb\.org|image\.tmdb\.org)\/t\/p\/[^/]+\//;
const sized = (url, w = 'w342') => TMDB.test(url || '') ? url.replace(TMDB, `https://image.tmdb.org/t/p/${w}/`) : url;
function cardHTML(type, x, opt = {}) {
  const k = favKey(type, x.id);
  // Lege plaatjes van de aanbieder (bijv. leeg.png) tellen niet als logo: dan de letters van de zender
  const img = (x.i && !/\/(leeg|empty|blank|no[-_]?(logo|image))\.(png|jpe?g|gif|webp)$/i.test(x.i) ? x.i : '') || artCache.get(k) || '';
  items.set(k, { ...x, i: img, type });
  const live = type === 'live';
  if (!img && !live) needArt(type, x.id);
  const prog = opt.progress ? `<div class="progress"><i style="width:${Math.min(100, opt.progress * 100).toFixed(1)}%"></i></div>` : '';
  return `<button class="card ${live ? 'live' : 'poster'}" data-k="${esc(k)}"${opt.rm ? ` data-rm="${esc(k)}"` : ''}>
    <div class="art">${img ? `<img decoding="async" referrerpolicy="no-referrer" alt="${esc(x.n)}" data-src="${esc(live ? img : sized(img))}">` : live ? `<span class="initials">${initials(x.n)}</span>` : placeholder(x.n)}
      <span class="fav-badge ${isFav(k) ? 'on' : ''}" data-fav="${esc(k)}">${HEART}</span>${prog}</div>
    <div class="name"${type === 'series' && !lastSeason[x.id] ? ` data-sy="${esc(x.id)}"` : ''}>${esc(type === 'series' ? seriesName(x) : tidyName(x.n))}</div>${opt.sub ?`<div class="sub">${esc(opt.sub)}</div>` : ''}${live && !opt.sub ? '<div class="now-t">&nbsp;</div>' : ''}
  </button>`;
}

// ================= Nu op tv: onder elke zender wat er nu is, met een balkje hoe ver het programma is =================
// Alleen voor zenders die in beeld komen, in groepjes opgevraagd; elke minuut bijgewerkt.
const nowCache = new Map(), nowQueue = new Set(), nowSeen = new Set();
let nowTimer;
const hhmmOf = s => new Date(s * 1000).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
function drawNow(card) {
  const id = card.dataset.k.split(':')[1], d = nowCache.get(id)?.d;
  const line = $('.now-t', card); if (!line) return;
  if (!d) return;
  line.textContent = d.t;
  line.title = `${hhmmOf(d.s)} – ${hhmmOf(d.e)}${d.n ? ' · Hierna: ' + d.n : ''}`;
  const art = $('.art', card); let bar = $('.now-bar', art);
  if (!bar) { art.insertAdjacentHTML('beforeend', '<div class="now-bar"><i></i></div>'); bar = $('.now-bar', art); }
  bar.firstChild.style.width = Math.max(2, Math.min(100, (Date.now() / 1000 - d.s) / (d.e - d.s) * 100)).toFixed(1) + '%';
}
function needNow(card) {
  const id = card.dataset.k.split(':')[1], c = nowCache.get(id);
  if (c && (c.d ? c.d.e * 1000 > Date.now() : Date.now() - c.at < 10 * 60e3)) return drawNow(card);
  nowQueue.add(id);
  clearTimeout(nowTimer); nowTimer = setTimeout(flushNow, 150);
}
async function flushNow() {
  const ids = [...nowQueue].slice(0, 40); ids.forEach(id => nowQueue.delete(id));
  if (!ids.length) return;
  try {
    const r = await api('/api/epgnow?ids=' + ids.join(','));
    for (const id of ids) if (id in r || !r._late) nowCache.set(id, { d: r[id] || null, at: Date.now() });
    for (const card of nowSeen) if (ids.includes(card.dataset.k.split(':')[1])) drawNow(card);
  } catch {}
  if (nowQueue.size) flushNow();
}
const nowIO = new IntersectionObserver(es => es.forEach(e => {
  if (e.isIntersecting) { nowSeen.add(e.target); needNow(e.target); } else nowSeen.delete(e.target);
}), { rootMargin: '200px 400px' });
setInterval(() => { if (document.hidden) return; for (const c of nowSeen) c.isConnected ? needNow(c) : nowSeen.delete(c); }, 60000);
// Afbeeldingen zacht laten infaden; kapotte logo's vervangen door initialen
// Zenderlogo's die zelf al een vlak met achtergrond zijn (zoals bij deze aanbieder, ~16:10) vullen het hele vakje;
// losse logo's (transparant, heel breed of vierkant) blijven netjes passend in het midden
document.addEventListener('load', e => {
  const t = e.target; if (t.tagName !== 'IMG') return;
  if (t.closest('.card.live')) { const r = t.naturalWidth / (t.naturalHeight || 1); t.classList.toggle('fill', r > 1.3 && r < 2.1); }
  t.classList.add('ld');
}, true);
// Eigen "lui laden" van plaatjes: pas laden als een kaart bijna in beeld komt. Werkt ook in de
// zijwaartse rijen op de iPhone (daar laat het ingebouwde loading="lazy" plaatjes soms helemaal weg).
const imgIO = new IntersectionObserver(es => es.forEach(e => {
  if (!e.isIntersecting) return;
  const im = e.target; imgIO.unobserve(im);
  if (im.dataset.src) { im.src = im.dataset.src; im.removeAttribute('data-src'); }
}), { rootMargin: matchMedia('(pointer: coarse)').matches ? '350px 450px' : '700px 900px' }); // telefoon: minder tegelijk = geen haperingen
new MutationObserver(ms => {
  for (const m of ms) for (const n of m.addedNodes) {
    if (n.nodeType !== 1) continue;
    if (n.matches('img[data-src]')) imgIO.observe(n);
    else n.querySelectorAll('img[data-src]').forEach(i => imgIO.observe(i));
    if (n.matches('.card.live[data-k]')) nowIO.observe(n);
    else n.querySelectorAll('.card.live[data-k]').forEach(c => nowIO.observe(c));
    if (n.matches('[data-sy]')) yearIO.observe(n);
    else n.querySelectorAll('[data-sy]').forEach(el => yearIO.observe(el));
  }
}).observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener('error', e => {
  const img = e.target;
  if (img.tagName !== 'IMG' || !img.closest('.art')) return;
  const card = img.closest('.card[data-k]');
  const [type, id] = (card?.dataset.k || '').split(':');
  badArt.add(img.getAttribute('src'));
  if (card && type !== 'live') { img.outerHTML = placeholder(img.alt); needArt(type, id); return; }
  const s = document.createElement('span'); s.className = 'initials'; s.innerHTML = initials(img.alt); img.replaceWith(s);
}, true);

// Ontbrekende of kapotte plaatjes: in groepjes opvragen bij de server (uit de detailinfo van de aanbieder)
const artCache = new Map(), artTried = new Set(), badArt = new Set(), artQueue = new Map(), artRetry = new Set();
let artTimer;
function needArt(type, id) {
  const k = favKey(type, id);
  // Al eens een goed plaatje gevonden (bijv. rij opnieuw getekend)? Meteen weer gebruiken
  if (artCache.get(k)) return void setTimeout(() => applyArt(type, id, artCache.get(k)), 0);
  if (artTried.has(k)) return;
  artTried.add(k);
  if (!artQueue.has(type)) artQueue.set(type, []);
  artQueue.get(type).push(id);
  clearTimeout(artTimer); artTimer = setTimeout(flushArt, 120);
}
function flushArt() {
  for (const [type, ids] of artQueue) {
    artQueue.delete(type);
    for (let i = 0; i < ids.length; i += 24) {
      const part = ids.slice(i, i + 24);
      const names = Object.fromEntries(part.map(id => [id, items.get(favKey(type, id))?.n || $(`.card[data-k="${CSS.escape(favKey(type, id))}"] .name`)?.textContent || '']));
      api(`/api/art?type=${type}&ids=${part.join(',')}&names=${encodeURIComponent(JSON.stringify(names))}`).then(m => {
        for (const [id, url] of Object.entries(m)) if (url && !badArt.has(url)) applyArt(type, id, url);
        // Nog niet binnen (server haalt het op de achtergrond op): over 20 s nog eens vragen
        for (const id of part) if (!(id in m) && !artRetry.has(favKey(type, id))) { artRetry.add(favKey(type, id)); setTimeout(() => { artTried.delete(favKey(type, id)); needArt(type, id); }, 30000); }
      }).catch(() => {});
    }
  }
}
function applyArt(type, id, url) {
  const k = favKey(type, id);
  artCache.set(k, url);
  const it = items.get(k); if (it) it.i = url;
  $$(`.card[data-k="${CSS.escape(k)}"] .ph`).forEach(ph => {
    const img = new Image(); img.referrerPolicy = 'no-referrer'; img.decoding = 'async'; img.alt = it?.n || '';
    img.onload = () => { img.classList.add('ld'); ph.replaceWith(img); };
    img.src = sized(url);
  });
}

// Detailinfo alvast ophalen zodra je over een titel gaat of erop tikt: openen voelt direct
const infoCache = new Map();
// pre = alvast (muis erover, banner): telt bij de aanbieder als achtergrondwerk. Echt openen terwijl "alvast" nog
// wacht: nog een keer vragen zonder pre, dan zet de server hem vooraan.
// Hooguit zo lang wachten op info (anders blijft een detailscherm eindeloos laden); daarna tonen wat er is
const timed = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('traag')), ms))]);
function getInfo(type, id, pre = false) {
  const k = type + ':' + id, url = `/api/${type === 'vod' ? 'vodinfo' : 'seriesinfo'}?id=${id}`;
  const e = infoCache.get(k);
  if (e && !(e.pre && !e.done && !pre) && !(type === 'series' && !pre && e.done && Date.now() - e.t > 30 * 60e3)) return e.p;
  const p = api(url + (pre === 'soft' ? '&soft=1' : pre ? '&pre=1' : '')).then(v => { if (v && v.pending) { if (infoCache.get(k)?.p === p) infoCache.delete(k); } return v; })
    .catch(err => { if (infoCache.get(k)?.p === p) infoCache.delete(k); throw err; });
  const n = { p, pre, done: false, t: Date.now() };
  p.then(() => { n.done = true; }, () => {});
  infoCache.set(k, n);
  return p;
}
let hoverTimer;
const prefetchFrom = e => {
  const card = e.target.closest?.('.card[data-k]'); if (!card) return;
  const [type, id] = card.dataset.k.split(':');
  if (type === 'live') return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => getInfo(type, id, true).catch(() => {}), e.type === 'touchstart' ? 0 : 120);
};
document.addEventListener('pointerover', prefetchFrom, { passive: true });
document.addEventListener('touchstart', prefetchFrom, { passive: true });

// Telefoon-app: de app meet hoe snel dit toestel is (zie measurePerf) en laadt daarnaar:
// trage telefoon = kleinere happen en minder vooruit laden. De pc-app laadt altijd op volle snelheid.
const IS_APP = !!(window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform());
// Telefoon-app: niet kunnen in- of uitzoomen (ook niet met dubbeltikken)
if (IS_APP) {
  document.querySelector('meta[name=viewport]')?.setAttribute('content', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover');
  document.documentElement.style.touchAction = 'manipulation';
  document.documentElement.classList.add('is-app'); // o.a. geen aantallen achter de kopjes
  document.addEventListener('gesturestart', e => e.preventDefault(), { passive: false });
}
const PERF = IS_APP ? (store.get('perf') || 'normal') : 'fast';
const TUNE = { slow: { chunk: 8, rows: '700px 0px', search: [4, 6] }, normal: { chunk: 12, rows: '1200px 0px', search: [6, 9] }, fast: { chunk: 30, rows: '1600px 0px', search: [8, 12] } }[PERF];
const CHUNK = matchMedia('(hover: none) and (pointer: coarse)').matches ? Math.min(TUNE.chunk, 12) : TUNE.chunk;
function measurePerf() {
  if (!IS_APP) return;
  // Een paar seconden na het openen: hoe vloeiend lopen de beelden? (iPhone 11 en ouder komen meestal op "normal" of "slow")
  setTimeout(() => {
    let frames = 0, worst = 0, last = performance.now();
    const t0 = last;
    const tick = now => {
      worst = Math.max(worst, now - last); last = now; frames++;
      if (now - t0 < 1500) return requestAnimationFrame(tick);
      const fps = frames * 1000 / (now - t0);
      const p = fps < 40 || worst > 120 ? 'slow' : fps > 57 && worst < 40 ? 'fast' : 'normal';
      store.set('perf', p);
    };
    requestAnimationFrame(tick);
  }, 6000);
}
function fillShelf(shelf, type, list, opt = {}) { // list/opt worden bijgewerkt als de hele rij binnenkomt
  shelf.innerHTML = '';
  shelf._list = list; shelf._type = type;
  let n = 0;
  const more = () => {
    const html = list.slice(n, n + CHUNK).map((x, i) => cardHTML(type, x, opt.progressOf ? { progress: opt.progressOf(x), rm: opt.rm } : opt)).join('');
    n += CHUNK;
    shelf.querySelector('.sentinel')?.remove();
    shelf.insertAdjacentHTML('beforeend', html);
    // Voorproefje op? Dan pas de rest van de rij ophalen als je echt naar rechts scrolt
    if (n >= list.length && opt.loadAll && list.length < (opt.total || 0)) {
      const s = document.createElement('div'); s.className = 'sentinel';
      shelf.appendChild(s);
      const io = new IntersectionObserver(async es => {
        if (!es[0].isIntersecting) return;
        io.disconnect();
        try { list = await opt.loadAll(); shelf._list = list; opt = { ...opt, loadAll: null }; more(); } catch { s.remove(); }
      }, { root: shelf, rootMargin: '0px 1200px 0px 0px' });
      io.observe(s);
      return;
    }
    if (n < list.length) {
      const s = document.createElement('div'); s.className = 'sentinel';
      shelf.appendChild(s);
      const io = new IntersectionObserver(es => { if (es[0].isIntersecting) { io.disconnect(); more(); } }, { root: shelf, rootMargin: '0px 900px 0px 0px' });
      io.observe(s);
    }
  };
  more();
}

function rowEl(title, { count, onAll } = {}) {
  const el = document.createElement('section');
  el.className = 'row';
  // Kopje links, rechts een nette knop "Alles" (zoals Netflix/Apple TV) in plaats van een pijltje vlak achter de tekst
  el.innerHTML = `<div class="row-head"><div class="row-title"><h3>${esc(title)}</h3></div>${count ? `<span class="count">${count}</span>` : ''}<button class="see-all">Bekijk meer${SEE_ICON}</button></div>
    <div class="row-wrap"><button class="row-arrow l" aria-label="Terug"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button><div class="shelf" data-ctx></div><button class="row-arrow r" aria-label="Verder"><svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button></div>`;
  const shelf = $('.shelf', el);
  $('.row-arrow.l', el).onclick = () => shelf.scrollBy({ left: -shelf.clientWidth * .85, behavior: 'smooth' });
  $('.row-arrow.r', el).onclick = () => shelf.scrollBy({ left: shelf.clientWidth * .85, behavior: 'smooth' });
  // Elke rij heeft "Bekijk meer": rijen zonder eigen overzicht tonen hun eigen kaarten in een volledig overzicht
  const all = onAll || (() => {
    const cards = $$('.card[data-k]', shelf);
    const type = shelf._type || (cards[0]?.dataset.k || 'vod:').split(':')[0];
    const list = shelf._list || cards.map(c => items.get(c.dataset.k)).filter(Boolean);
    if (list.length) openGridItems(title, type, list);
  });
  $('.see-all', el).onclick = all; $('.row-title', el).onclick = all; $('.row-title', el).classList.add('click');
  return el;
}
const skeletons = (type, n = 8) => Array.from({ length: n }, () => `<div class="card skeleton ${type === 'live' ? 'live' : 'poster'}"><div class="art"></div><div class="name">&nbsp;</div></div>`).join('');
function itemsRow(type, title, list, opt = {}) {
  const el = rowEl(title, { count: opt.count ? list.length : null, onAll: list.length > 6 ? () => openGridItems(title, type, list) : null });
  fillShelf($('.shelf', el), type, list, opt);
  return el;
}

// Rijen pas laden als ze bijna in beeld zijn
const rowIO = new IntersectionObserver(es => es.forEach(e => {
  if (e.isIntersecting) { rowIO.unobserve(e.target); e.target._load?.(); }
}), { rootMargin: TUNE.rows });

function lazyCategoryRow(type, cat) {
  const title = tidyCat(cat.name);
  const el = rowEl(title, { onAll: () => openGrid(type, cat) });
  const shelf = $('.shelf', el);
  shelf.innerHTML = skeletons(type);
  let tries = 0;
  // Lukt het even niet? Stil opnieuw proberen; je ziet gewoon de laadkaarten tot het er is
  el._load = async () => {
    try {
      const list = await getList(type, cat.id);
      if (!list.length) { el.remove(); return; }
      fillShelf(shelf, type, list);
    } catch {
      // Niet eindeloos blijven vragen (dat kan een blokkade bij de aanbieder veroorzaken): na 5 pogingen stoppen, tik = opnieuw
      if (tries >= 5) {
        shelf.innerHTML = '<div class="empty row-retry"><p>Laden lukt nu niet. Tik om opnieuw te proberen.</p></div>';
        shelf.firstChild.onclick = () => { tries = 0; shelf.innerHTML = skeletons(type); el._load(); };
        return;
      }
      setTimeout(() => { if (el.isConnected) el._load(); }, Math.min(15000, 2000 * 2 ** tries++));
    }
  };
  rowIO.observe(el);
  return el;
}

// ================= Achtergronden: alleen echte liggende foto's =================
// Een staande poster of een kapotte link als achtergrond ziet er fout uit; dan liever niks.
const bgCheck = new Map();
function isLandscape(url, minW = 500) {
  if (!url) return Promise.resolve(false);
  const key = url + '|' + minW;
  if (!bgCheck.has(key)) bgCheck.set(key, new Promise(res => {
    const im = new Image(); im.referrerPolicy = 'no-referrer';
    const t = setTimeout(() => res(false), 6000);
    // TMDB: met een klein versie controleren (zelfde verhouding, fractie van de data)
    const small = TMDB.test(url);
    im.onload = () => { clearTimeout(t); res((small || im.naturalWidth >= minW) && im.naturalWidth / im.naturalHeight >= 1.3); };
    im.onerror = () => { clearTimeout(t); res(false); };
    im.src = small ? sized(url, 'w300') : url;
  }));
  return bgCheck.get(key);
}
// Grote achtergrond in een formaat dat bij het scherm past
const bgSized = url => sized(url, innerWidth <= 800 ? 'w780' : 'w1280');
async function firstLandscape(urls, minW) {
  for (const u of urls.filter(Boolean)) if (await isLandscape(u, minW)) return u;
  return null;
}
// Hoort de info van de aanbieder echt bij deze titel? Soms koppelen ze een andere film
// (bijv. "Junk (2026)" met de foto en tekst van "Junk (2024)"). Dan tonen we die info niet.
function metaMatches(itemName, info) {
  const yearOf = s => +(String(s || '').match(/\((\d{4})\)/) || [])[1] || 0;
  const want = yearOf(itemName);
  const got = +String(info.releasedate || info.releaseDate || info.release_date || '').slice(0, 4) || yearOf(info.name);
  if (want && got && Math.abs(want - got) > 1) return false;
  const words = s => new Set(tidyName(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\(\d{4}\)/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 1));
  const a = words(itemName), b = words(info.name || info.title || '');
  if (!a.size || !b.size) return true;
  const shared = [...a].filter(w => b.has(w)).length;
  return shared / Math.min(a.size, b.size) >= .5;
}
// Liefst een liggende achtergrondfoto; anders het originele plaatje (poster) netjes in beeld,
// met een vervaagde versie ervan als achtergrond. Nooit een leeg zwart vlak als er een plaatje is.
async function heroArt(el, urls, poster, minW) {
  const u = await firstLandscape([].concat(urls || []), minW);
  if (!el.isConnected) return;
  if (u) { el.style.backgroundImage = `url("${bgSized(u)}")`; el.classList.add('has-bg'); return; }
  if (!poster) return;
  el.classList.add('has-bg', 'poster');
  el.insertAdjacentHTML('afterbegin', `<div class="poster-fill" style="background-image:url('${esc(sized(poster, 'w154'))}')"></div><img class="poster-img" src="${esc(sized(poster, 'w500'))}" alt="" referrerpolicy="no-referrer">`);
  $('.poster-img', el).onerror = () => { el.classList.remove('poster', 'has-bg'); $('.poster-fill', el)?.remove(); $('.poster-img', el)?.remove(); };
}
const STAR = '<svg class="star" viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" fill="currentColor" stroke="none"/></svg>';
const metaHTML = list => list.filter(Boolean).map(x => typeof x === 'object' ? `<span class="rating">${STAR}${esc(x.star)}</span>` : `<span>${esc(x)}</span>`).join('<span class="dot">·</span>');

// ================= Hero-carrousel (zoals de Apple TV-app) =================
function heroCarousel(hero, slides) {
  if (!slides.length) { hero.classList.add('flat'); return; }
  const ambient = $('.ambient', hero.parentElement);
  const glow = s => { const u = s.bg || s.poster; if (ambient) ambient.style.backgroundImage = u ? `url("${u}")` : 'none'; hero._glow = u; if (!hero.closest('[hidden]')) setGlow(u); };
  hero.innerHTML = slides.map((s, i) => `<div class="hero-slide ${i ? '' : 'on'} ${s.poster ? 'poster' : ''} ${s.logo ? 'logo-slide' : ''}">
      ${s.poster
        ? `<div class="hero-bg poster-fill" style="background-image:url('${esc(sized(s.poster, 'w154'))}')"></div><img class="hero-poster" src="${esc(sized(s.poster, 'w500'))}" alt="" referrerpolicy="no-referrer" loading="lazy">`
        : s.logo
        ? `<div class="hero-bg poster-fill logo-fill" style="background-image:url('${esc(s.bg)}')"></div><img class="hero-logo" src="${esc(s.bg)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.remove()">`
        : `<div class="hero-bg" style="background-image:url('${esc(bgSized(s.bg))}')"></div>`}
      <div class="hero-text"><div class="hero-kicker">${s.kicker}</div><h1>${esc(s.title)}</h1><p>${esc(s.text || '')}</p><div class="hero-actions">${s.actions}</div></div>
    </div>`).join('') + (slides.length > 1 ? `<div class="hero-dots">${slides.map((_, i) => `<button class="${i ? '' : 'on'}" data-i="${i}" aria-label="Dia ${i + 1}"></button>`).join('')}</div>` : '');
  let cur = 0, timer;
  const els = $$('.hero-slide', hero), dots = $$('.hero-dots button', hero);
  const show = i => {
    cur = (i + slides.length) % slides.length;
    els.forEach((e, j) => e.classList.toggle('on', j === cur));
    dots.forEach((e, j) => e.classList.toggle('on', j === cur));
    glow(slides[cur]);
    slides[cur].onShow?.(els[cur]);
  };
  const auto = () => { clearInterval(timer); if (slides.length > 1) timer = setInterval(() => {
    // Niet wisselen tijdens het scrollen of als de banner uit beeld is: dat gaf haperingen op de iPhone
    if (document.hidden || !hero.isConnected || hero.closest('[hidden]') || performance.now() - lastScroll < 1500 || hero.getBoundingClientRect().bottom < 0) return;
    show(cur + 1);
  }, 7000); };
  dots.forEach(d => d.onclick = () => { show(+d.dataset.i); auto(); });
  let x0 = null;
  hero.addEventListener('pointerdown', e => { x0 = e.clientX; });
  hero.addEventListener('pointerup', e => { if (x0 != null && Math.abs(e.clientX - x0) > 50) { show(cur + (e.clientX < x0 ? 1 : -1)); auto(); } x0 = null; });
  hero.onmouseenter = () => clearInterval(timer);
  hero.onmouseleave = auto;
  glow(slides[0]);
  slides[0].onShow?.(els[0]);
  auto();
}
const nowPlaying = (id, el, channel) => api('/api/epg?id=' + id).then(e => {
  const i = e.findIndex(x => x.s * 1000 <= Date.now() && x.e * 1000 > Date.now()), now = e[i];
  if (!now) return;
  const next = e.slice(i + 1).find(x => x.t && x.t !== now.t);
  $('.hero-kicker', el).innerHTML = `<span class="live-pill">LIVE</span>${esc(channel || '')}`;
  $('h1', el).textContent = now.t;
  $('p', el).textContent = now.d || '';
  const pct = Math.max(2, Math.min(100, (Date.now() / 1000 - now.s) / (now.e - now.s) * 100));
  $('.hero-when', el)?.remove();
  $('p', el).insertAdjacentHTML('beforebegin', `<div class="hero-when"><span>${hhmmOf(now.s)} – ${hhmmOf(now.e)}</span><div class="hero-prog"><i style="width:${pct.toFixed(1)}%"></i></div>${next ? `<span class="muted">Hierna: ${esc(next.t)}</span>` : ''}</div>`);
}).catch(() => {});

// ================= Pagina's =================
const RENDER = { live: renderLive, vod: renderBrowse, series: renderBrowse, archive: renderArchive, mine: renderMine, search: renderSearch };
// Een pagina aanmaken en opbouwen (zichtbaar of alvast verborgen op de achtergrond)
function buildPage(tab, visible) {
  S.pages[tab]?.remove();
  const el = document.createElement('div'); el.className = 'page'; el.hidden = !visible; main.appendChild(el); S.pages[tab] = el;
  // Eerst het tabblad meteen laten zien (met laadplaatjes), dan pas opbouwen: één tik is genoeg
  if (tab === 'vod' || tab === 'series') el.innerHTML = `<header class="hero flat"></header><div class="row"><div class="row-wrap"><div class="shelf">${skeletons(tab, 6)}</div></div></div>`;
  const render = () => Promise.resolve(RENDER[tab](tab)).finally(() => visible && document.dispatchEvent(new Event('tv-ready')));
  if (visible && TOUCH && tab !== 'search') requestAnimationFrame(() => setTimeout(() => { if (el.isConnected) render(); }, 0)); else render();
  return el;
}
function setTab(tab) {
  S.tab = tab;
  $$('.nav-pill button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  closeGrid(true);
  for (const [k, el] of Object.entries(S.pages)) el.hidden = k !== tab;
  S.pages[tab]?._showPending?.();
  { const h = S.pages[tab]?.querySelector('.hero'); setGlow(h?._glow || ''); }
  if (!S.pages[tab] || tab === 'mine') buildPage(tab, true);
  // Elk tabblad begint weer "schoon": bovenaan, en alle rijen weer aan het begin
  window.scrollTo(0, 0);
  for (const s of S.pages[tab].querySelectorAll('.shelf')) if (s.scrollLeft) s.scrollLeft = 0;
  store.set('tab', tab);
  prepareTabs();
}
// Films en Series alvast op de achtergrond klaarzetten (als je even niets doet), zodat wisselen meteen gaat.
// Trage telefoon: niet, om haperingen te voorkomen.
let prepTimer;
function prepareTabs() {
  if (PERF === 'slow') return;
  clearTimeout(prepTimer);
  prepTimer = setTimeout(function step() {
    if (performance.now() - (window.__lastInput || 0) < 2500 || !playerEl.hidden) { prepTimer = setTimeout(step, 2000); return; }
    const next = ['vod', 'series'].find(t => !S.pages[t]);
    if (!next) return;
    buildPage(next, false);
    prepTimer = setTimeout(step, IS_APP ? 6000 : 3000);
  }, IS_APP ? 8000 : 4000);
}

function topRows(type, box) {
  const h = hist().filter(x => x.type === type);
  // Telefoon-app: bij Live TV geen "Recent bekeken" (wel bij films en series: "Verder kijken")
  if (h.length && !(IS_APP && type === 'live')) box.appendChild(itemsRow(type, type === 'live' ? 'Recent bekeken' : 'Verder kijken', h, { progressOf: x => x.dur ? x.pos / x.dur : 0, rm: true }));
  const f = S.favs.filter(x => x.type === type);
  if (f.length) box.appendChild(itemsRow(type, 'Mijn lijst', f));
  box.appendChild(topTen(type));
}

// Top 10 meest bekeken op dit moment (zoals in de Apple TV-app, met grote cijfers)
function topTen(type) {
  const el = rowEl(type === 'live' ? 'Top 10 zenders nu' : type === 'vod' ? 'Top 10 films · meest bekeken' : 'Top 10 series · meest bekeken');
  el.classList.add('top10');
  const shelf = $('.shelf', el);
  shelf.innerHTML = skeletons(type, 6);
  cachedApi('/api/top?type=' + type, l => draw(l)).then(l => draw(l)).catch(() => el.remove());
  function draw(list) {
    if (!list.length) return el.remove();
    shelf._list = list; shelf._type = type;
    // Nummer op de cover (linksonder), kaarten op dezelfde lijn als de rijen erboven en eronder
    shelf.innerHTML = list.map((x, n) => cardHTML(type, x).replace('<div class="art">', `<div class="art"><span class="rank-badge">${n + 1}</span>`)).join('');
  }
  return el;
}

// Pagina kon niet laden (pc onbereikbaar): rustig wachten en vanzelf opnieuw opbouwen zodra het weer kan
function retryPage(page, tab) {
  page.innerHTML = S.session?.app
    ? `<div class="empty top-pad"><div class="p-spinner-static"></div><h3>Laden…</h3><p>De aanbieder reageert traag of je internet hapert. Het gaat vanzelf verder.</p></div>`
    : `<div class="empty top-pad"><div class="p-spinner-static"></div><h3>Verbinden met je pc…</h3><p>Staat de pc aan en zit je op dezelfde wifi? Het gaat vanzelf verder.</p></div>`;
  const tryAgain = async () => {
    try { await fetch('/api/session', { cache: 'no-store' }); } catch { return setTimeout(tryAgain, 3000); }
    if (!page.isConnected) return;
    delete S.cats[tab]; S.lists.clear();
    page.remove(); delete S.pages[tab];
    if (S.tab === tab) setTab(tab);
  };
  setTimeout(tryAgain, 2000);
}

// ---- Live TV: Nederland in kopjes, daarna andere landen ----
async function renderLive() {
  const page = S.pages.live;
  page.innerHTML = `<div class="ambient"></div><header class="hero"></header><div class="rows-top"></div><div class="rows-nl"></div><div class="rows-other"></div>`;
  let home;
  try { home = await cachedApi('/api/home?type=live'); } catch (e) { return retryPage(page, 'live'); }
  const popular = home.nl[0]?.items || [];
  const sport = home.nl.find(r => /ESPN/.test(r.title))?.items || [];
  const pick = [...popular.slice(0, 5), ...sport.filter(x => /^ESPN 1$|^Ziggo Sport$/i.test(tidyName(x.n)))];
  $('.hero', page).classList.add('live-hero');
  heroCarousel($('.hero', page), pick.map(it => {
    const k = favKey('live', it.id); items.set(k, { ...it, type: 'live' });
    return {
      bg: it.i, logo: true, kicker: 'Live', title: tidyName(it.n), text: '',
      actions: `<button class="btn primary" data-play="${esc(k)}">${PLAY_ICON}Kijk live</button><button class="btn glass round-btn ${isFav(k) ? 'on' : ''}" data-fav="${esc(k)}" title="Mijn lijst">${HEART}</button>${IS_APP ? '<button class="btn glass sport-hero" data-sport><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5l4 2.9-1.5 4.7h-5L8 10.4z"/></svg>Sport vandaag</button>' : ''}`,
      onShow: el => nowPlaying(it.id, el, tidyName(it.n)),
    };
  }));
  topRows('live', $('.rows-top', page));

  const nlBox = $('.rows-nl', page);
  nlBox.innerHTML = `<h2 class="section-title"><span class="nl-flag"></span>Nederland<button class="sport-pill" id="sportBtn"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5l4 2.9-1.5 4.7h-5L8 10.4z"/></svg>Sport vandaag</button></h2>`;
  $('#sportBtn', nlBox).onclick = openSportToday;
  // Telefoon: geen kop "Nederland" (rustiger); Sport vandaag zit in de banner
  if (IS_APP) nlBox.innerHTML = '';
  for (const r of home.nl) nlBox.appendChild(itemsRow('live', r.title, r.items, { count: true }));

  const other = $('.rows-other', page);
  if (!home.countries.length) return;
  other.innerHTML = `<h2 class="section-title">Andere landen</h2>
    <div class="chips-bar"><div class="chips">${home.countries.map(c => `<button class="chip" data-code="${esc(c.code)}">${esc(countryName(c.code))}</button>`).join('')}</div></div>
    <div class="country-rows"></div>`;
  const box = $('.country-rows', other);
  const pickCountry = async code => {
    store.set('country:live', code);
    $$('.chip', other).forEach(b => b.classList.toggle('active', b.dataset.code === code));
    box.innerHTML = `<section class="row"><div class="shelf">${skeletons('live')}</div></section>`;
    const rows = await cachedApi('/api/country?code=' + encodeURIComponent(code)).catch(() => []);
    if (store.get('country:live') !== code) return;
    box.innerHTML = '';
    rows.forEach(r => box.appendChild(itemsRow('live', tidyCat(r.title), r.items, { count: true })));
  };
  $$('.chip', other).forEach(b => b.onclick = () => pickCountry(b.dataset.code));
  const saved = store.get('country:live', null);
  const codes = home.countries.map(c => c.code);
  pickCountry(codes.includes(saved) ? saved : codes.includes('BE') ? 'BE' : codes[0]);
}

// ---- Films en series ----
async function renderBrowse(type) {
  const page = S.pages[type];
  page.innerHTML = `<div class="ambient"></div><header class="hero"></header><div class="rows-top"></div><div class="rows-nl"></div><div class="rows-other"></div>`;
  let cats;
  try { cats = await getCats(type); } catch (e) { return retryPage(page, type); }
  const nl = cats.filter(c => c.code === 'NL');
  const groups = new Map();
  cats.filter(c => c.code !== 'NL' && c.code !== 'OVERIG').concat(cats.filter(c => c.code === 'OVERIG'))
    .forEach(c => { if (!groups.has(c.code)) groups.set(c.code, []); groups.get(c.code).push(c); });

  renderBrowseHero(type, $('.hero', page), nl);
  const top = $('.rows-top', page);
  topRows(type, top);
  if (type === 'vod') {
    const el = rowEl('Nieuw toegevoegd'); $('.shelf', el).innerHTML = skeletons(type); top.appendChild(el);
    cachedApi('/api/latest', l => fillShelf($('.shelf', el), 'vod', l)).then(l => fillShelf($('.shelf', el), 'vod', l)).catch(() => el.remove());
  }
  const nlBox = $('.rows-nl', page);
  if (nl.length) {
    nlBox.innerHTML = `<h2 class="section-title"><span class="nl-flag"></span>Nederland</h2>`;
    // Alle rijen in één keer (meteen uit het geheugen van het apparaat, daarna stil ververst):
    // snel scrollen toont direct kaarten, de rest van een rij komt pas als je naar rechts scrolt
    const holder = document.createElement('div');
    nlBox.appendChild(holder);
    const drawRows = rows => {
      holder.innerHTML = '';
      for (const r of rows) {
        const cat = { id: r.id, name: r.name };
        const el = rowEl(tidyCat(r.name), { onAll: () => openGrid(type, cat) });
        fillShelf($('.shelf', el), type, r.items, { total: r.total, loadAll: () => getList(type, r.id) });
        holder.appendChild(el);
      }
      addRecommendations(type, holder);
    };
    // Nieuwe films/series: eerst meteen de bewaarde rijen, daarna stil de verse lijst; die wordt getoond
    // zodra dat niet stoort (je zit bovenaan of op een ander tabblad). Ook later opnieuw, als de app lang openstaat.
    const onFresh = rows => {
      if (S.tab === type && scrollY > 400) { page._pending = rows; return; }
      drawRows(rows);
    };
    page._refresh = () => cachedApi(`/api/rows?type=${type}`, onFresh).catch(() => {});
    page._showPending = () => { if (page._pending) { drawRows(page._pending); page._pending = null; } };
    try { drawRows(await cachedApi(`/api/rows?type=${type}`, onFresh)); }
    catch { nl.forEach(c => holder.appendChild(lazyCategoryRow(type, c))); }
    // Alles op één plek: elke film/serie die er is (Nederlands eerst, populairste eerst)
    const label = type === 'vod' ? 'films' : 'series';
    nlBox.insertAdjacentHTML('beforeend', `<div class="all-wrap"><button class="all-btn"><span><b>Alle ${label}</b><small>Nederlands eerst, populairste bovenaan</small></span>${CHEVRON}</button></div>`);
    $('.all-btn', nlBox).onclick = () => openGridPaged(`Alle ${label}`, type);
    // Het aantal titels is bijzaak: uit het geheugen, en pas na een paar seconden opnieuw tellen (veel rekenwerk op de telefoon)
    const showTotal = r => { $('.all-btn small', nlBox).textContent = `${r.total.toLocaleString('nl-NL')} titels · Nederlands eerst, populairste bovenaan`; };
    const savedTotal = store.get('c:/api/all?type=' + type, null);
    if (savedTotal) showTotal(savedTotal);
    // Telefoon: niet tellen (daarvoor moest de complete lijst van ~50 MB binnenkomen); pas als je Alle films opent
    if (!IS_APP) api(`/api/all?type=${type}&limit=1`).then(r => { store.set('c:/api/all?type=' + type, { total: r.total }); showTotal(r); }).catch(() => {});
  }
  const other = $('.rows-other', page);
  if (!groups.size) return;
  other.innerHTML = `<h2 class="section-title">Andere landen</h2>
    <div class="chips-bar"><div class="chips">${[...groups.keys()].map(code => `<button class="chip" data-code="${esc(code)}">${esc(countryName(code))}</button>`).join('')}</div></div>
    <div class="country-rows"></div>`;
  const box = $('.country-rows', other);
  const pick = code => {
    store.set('country:' + type, code);
    $$('.chip', other).forEach(b => b.classList.toggle('active', b.dataset.code === code));
    box.innerHTML = '';
    (groups.get(code) || []).forEach(c => box.appendChild(lazyCategoryRow(type, c)));
  };
  $$('.chip', other).forEach(b => b.onclick = () => pick(b.dataset.code));
  const saved = store.get('country:' + type, null);
  pick(groups.has(saved) ? saved : groups.has('BE') ? 'BE' : groups.keys().next().value);
}

// Welke titels in de grote banner komen (liefst met een liggende foto, anders met hun eigen poster).
// Kost tien info-verzoeken en foto-controles, dus de uitkomst wordt een paar uur bewaard.
async function heroPicks(type, nl) {
  if (type === 'vod') {
    const l = await cachedApi('/api/latest');
    const pool = [...l.filter(x => x.r >= 6), ...l].filter((x, i, a) => a.indexOf(x) === i).slice(0, 10);
    const infos = await Promise.all(pool.map(x => getInfo('vod', x.id, 'soft').catch(() => ({}))));
    // Nog niet alles binnen? Dan deze keuze niet 6 uur bewaren (volgende keer opnieuw)
    if (infos.some(f => f && f.pending)) heroPicks.partial = true;
    const bgs = await Promise.all(infos.map((f, n) => f.info && metaMatches(pool[n].n, f.info) ? firstLandscape(f.info.backdrop_path || [], 900) : null));
    const all = pool.map((it, n) => ({ it, text: (infos[n].info && metaMatches(it.n, infos[n].info) && (infos[n].info.plot || infos[n].info.description)) || '', bg: bgs[n] }));
    return [...all.filter(s => s.bg), ...all.filter(s => !s.bg && s.it.i)].slice(0, 5);
  }
  const l = (await getList('series', nl[0].id)).filter(x => x.b || x.i).slice(0, 10);
  const bgs = await Promise.all(l.map(x => firstLandscape([x.b], 900)));
  const all = l.map((it, n) => ({ it, text: it.p || '', bg: bgs[n] }));
  return [...all.filter(s => s.bg), ...all.filter(s => !s.bg && s.it.i)].slice(0, 5);
}
async function renderBrowseHero(type, hero, nl) {
  try {
    const key = 'hero:' + type, saved = store.get(key, null);
    let picks = saved?.picks;
    const stale = !saved || Date.now() - saved.t > 6 * 3600e3;
    if (!picks?.length) picks = await heroPicks(type, nl);
    // Nog niet alle info binnen? Toch bewaren (anders is de banner bij elke start leeg), maar na 10 minuten opnieuw kiezen
    if (stale) (picks === saved?.picks ? heroPicks(type, nl) : Promise.resolve(picks)).then(p => { if (p.length) store.set(key, { t: heroPicks.partial ? Date.now() - 6 * 3600e3 + 10 * 60e3 : Date.now(), picks: p }); heroPicks.partial = false; }).catch(() => {});
    const slides = picks.map(({ it, text, bg }) => {
      const k = favKey(type, it.id); items.set(k, { ...it, type });
      return {
        bg, poster: bg ? null : it.i, kicker: type === 'vod' ? 'Nieuw · film' : 'Serie', title: tidyName(it.n), text,
        actions: `<button class="btn primary" data-open="${esc(k)}">${PLAY_ICON}Bekijk</button><button class="btn glass round-btn ${isFav(k) ? 'on' : ''}" data-fav="${esc(k)}" title="Mijn lijst">${HEART}</button>`,
      };
    });
    heroCarousel(hero, slides);
  } catch { hero.classList.add('flat'); }
}

// Mijn lijst: twee tabbladen, "Opgeslagen" (hartjes) en "Recent bekeken" (met hoe ver je was)
function renderMine() {
  const page = S.pages.mine;
  const view = store.get('mine-view', 'saved');
  page.innerHTML = `<div class="grid-page top-pad"><h2 class="page-title">Mijn lijst</h2>
    <div class="seg mine-seg"><button data-view="saved" class="${view === 'saved' ? 'active' : ''}">Opgeslagen</button><button data-view="recent" class="${view === 'recent' ? 'active' : ''}">Recent bekeken</button></div>
    <div class="mine-body"></div></div>`;
  $$('.mine-seg button', page).forEach(b => b.onclick = () => { store.set('mine-view', b.dataset.view); renderMine(); });
  const body = $('.mine-body', page);
  const list = view === 'saved' ? S.favs : hist();
  if (!list.length) {
    body.innerHTML = view === 'saved'
      ? `<div class="empty"><div class="empty-icon">${HEART}</div><h3>Nog niets opgeslagen</h3><p>Tik op het hartje bij een zender, film of serie (of houd een kaart ingedrukt).</p></div>`
      : `<div class="empty"><h3>Nog niets bekeken</h3><p>Wat je kijkt, verschijnt hier, met hoe ver je was.</p></div>`;
    return;
  }
  // Per soort alleen de eerste paar (net als bij Zoeken); de rest achter "Alles laten zien", zo blijft de lijst kort
  const opt = x => view === 'recent' ? { rm: true, ...(x.dur ? { progress: x.pos / x.dur } : {}), sub: x.ep ? `S${x.ep.season} A${x.ep.num}` : '' } : (x.ep ? { sub: `S${x.ep.season} A${x.ep.num}` } : {});
  for (const [t, label] of [['live', 'Zenders'], ['vod', 'Films'], ['series', 'Series']]) {
    const l = list.filter(f => f.type === t);
    if (!l.length) continue;
    const max = TUNE.search[t === 'live' ? 0 : 1] * (TOUCH ? 1 : 2);
    body.insertAdjacentHTML('beforeend', `<div class="row-head mine-head"><div class="row-title"><h3>${label}</h3></div>${l.length > max ? `<button class="see-all" data-all="${t}">Bekijk meer${SEE_ICON}</button>` : ''}</div><div class="grid ${t === 'live' ? 'live' : 'posters'}" data-ctx>${l.slice(0, max).map(x => cardHTML(t, x, opt(x))).join('')}</div>`);
    const g = $$('.grid[data-ctx]', body).pop(); g._list = l; g._type = t;
    const all = $(`[data-all="${t}"]`, body);
    if (all) all.onclick = () => {
      g.innerHTML = l.map(x => cardHTML(t, x, opt(x))).join('');
      all.remove();
    };
  }
}

// ---- Terugkijken: kies een dag, per zender alles wat er die dag was ----
const pad2 = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const hhmm = s => new Date(s * 1000).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
async function renderArchive() {
  const page = S.pages.archive;
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() - i);
    return { date: ymd(d), back: i, label: i === 0 ? 'Vandaag' : i === 1 ? 'Gisteren' : d.toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' }) };
  });
  page.innerHTML = `<div class="top-pad"><h2 class="page-title">Terugkijken</h2><p class="page-lead">Kies een dag en kijk terug wat er op tv was.</p>
    <div class="chips-bar"><div class="chips">${days.map(d => `<button class="chip" data-date="${d.date}">${esc(d.label)}</button>`).join('')}</div></div>
    <div class="arch-rows"></div></div>`;
  const box = $('.arch-rows', page);
  let channels;
  try { channels = await cachedApi('/api/archive/channels'); } catch { box.innerHTML = '<div class="empty"><p>Kon de zenders niet laden.</p></div>'; return; }
  const pick = date => {
    const day = days.find(d => d.date === date) || days[0];
    store.set('arch-day', day.back);
    $$('.chip', page).forEach(b => b.classList.toggle('active', b.dataset.date === day.date));
    box.innerHTML = '';
    for (const ch of channels.filter(c => c.days > day.back)) {
      const el = rowEl(tidyName(ch.n));
      $('.row-title', el).insertAdjacentHTML('afterbegin', ch.i ? `<span class="ch-logo"><img src="${esc(ch.i)}" alt="" referrerpolicy="no-referrer" loading="lazy"></span>` : '');
      const shelf = $('.shelf', el);
      shelf.innerHTML = Array.from({ length: 6 }, () => '<div class="prog skeleton"></div>').join('');
      el._load = async () => {
        let progs = [];
        try { progs = await api(`/api/archive/day?id=${ch.id}&date=${day.date}`); } catch {}
        if (!progs.length) { shelf.innerHTML = '<div class="muted pad">Geen uitzendingen gevonden voor deze dag.</div>'; return; }
        shelf.innerHTML = progs.map((p, i) => {
          const live = p.e * 1000 > Date.now();
          return `<button class="prog ${live ? 'now' : ''}" data-i="${i}">
            ${ch.i ? `<img class="prog-logo" src="${esc(ch.i)}" alt="" referrerpolicy="no-referrer" loading="lazy">` : ''}
            <div class="prog-time">${hhmm(p.s)}<span> · ${Math.round((p.e - p.s) / 60)} min</span>${live ? '<span class="live-pill">NU</span>' : ''}</div>
            <div class="prog-title">${esc(p.t)}</div>${p.d ? `<div class="prog-desc">${esc(p.d)}</div>` : ''}</button>`;
        }).join('');
        shelf.onclick = e => { const b = e.target.closest('.prog[data-i]'); if (b) playArchive(ch, progs[+b.dataset.i], day.label); };
        // Naar de avond scrollen (of het nieuwste programma vandaag)
        const target = day.back === 0 ? progs.length - 1 : Math.max(0, progs.findIndex(p => new Date(p.s * 1000).getHours() >= 20));
        shelf.scrollLeft = Math.max(0, (shelf.children[target]?.offsetLeft || 0) - shelf.clientWidth / 3);
      };
      rowIO.observe(el);
      box.appendChild(el);
    }
  };
  $$('.chip', page).forEach(b => b.onclick = () => pick(b.dataset.date));
  pick((days[store.get('arch-day', 0)] || days[0]).date);
}
// ---- Sport vandaag: alle wedstrijden/races/gevechten van vandaag, op tijd; tik = die zender live ----
async function openSportToday() {
  showSheet(`<div class="sheet-hero chan-hero"><div><h2>Sport vandaag</h2><div class="meta">Live op de Nederlandse sportzenders</div></div></div><div class="sheet-body"><div class="sport-list"><p class="muted">Programmagids laden…</p></div></div>`);
  let list = [];
  try { list = await api('/api/sport'); } catch {}
  const box = $('#sheetCard .sport-list'); if (!box) return;
  if (!list.length) { box.innerHTML = '<p class="muted">Geen sport gevonden in de programmagids van vandaag.</p>'; return; }
  const now = Date.now() / 1000;
  const row = (x, i) => `<button class="sport-item ${x.s <= now ? 'now' : ''}" data-si="${i}">
      <span class="sport-time">${x.s <= now ? '<i class="live-pill">LIVE</i>' : hhmm(x.s)}<small>${hhmm(x.e)}</small></span>
      <span class="sport-main"><b>${esc(x.t)}</b><small>${esc(tidyName(x.ch.n))}</small></span>
      ${x.ch.i ? `<span class="sport-logo"><img src="${esc(x.ch.i)}" alt="" referrerpolicy="no-referrer" loading="lazy"></span>` : ''}</button>`;
  const live = list.filter(x => x.s <= now), later = list.filter(x => x.s > now);
  box.innerHTML = (live.length ? `<h3 class="arch-head">Nu bezig</h3>${live.map(x => row(x, list.indexOf(x))).join('')}` : '') +
    (later.length ? `<h3 class="arch-head">Straks</h3>${later.map(x => row(x, list.indexOf(x))).join('')}` : '');
  $$('.sport-item', box).forEach(b => b.onclick = () => {
    const x = list[+b.dataset.si]; dropSheet();
    const it = { ...x.ch, type: 'live' }; items.set(favKey('live', it.id), it);
    playLive(it, [it]);
  });
}

// ---- Zender aangetikt: kan hij terugkijken? Dan eerst kiezen: live, of terugkijken (dag → programma, of een eigen tijd) ----
let archChans = null;
const chanNorm = n => tidyName(n).toUpperCase().replace(/\b(HD|FHD|UHD|4K|SD|NL|ODIDO|RAW)\b/g, '').replace(/[^A-Z0-9]/g, '');
async function archiveChannelFor(it) {
  if (!archChans) archChans = cachedApi('/api/archive/channels').catch(() => { archChans = null; return []; });
  const list = await archChans;
  const ids = new Set([it.id, ...(it.alt || [])].map(String));
  return list.find(c => ids.has(String(c.id))) || list.find(c => chanNorm(c.n) === chanNorm(it.n)) || null;
}
function dropSheet() { hideSheet(); const i = layers.indexOf(hideSheet); if (i >= 0) layers.splice(i, 1); }
// Henri: een zender aantikken = meteen live kijken. Terugkijken alleen via het kopje "Terugkijken".
function openChannel(it, ctx) { return playLive(it, ctx); }
async function openChannelArchive(it, ctx) {
  const ch = await archiveChannelFor(it).catch(() => null);
  if (!ch) return playLive(it, ctx);
  const k = favKey('live', it.id);
  const days = Array.from({ length: Math.max(1, Math.min(7, ch.days || 1)) }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() - i);
    return { date: ymd(d), back: i, label: i === 0 ? 'Vandaag' : i === 1 ? 'Gisteren' : d.toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' }) };
  });
  showSheet(`<div class="sheet-hero chan-hero"><div>${it.i ? `<span class="chan-logo-big"><img src="${esc(it.i)}" alt="" referrerpolicy="no-referrer"></span>` : ''}<h2>${esc(tidyName(it.n))}</h2><div class="meta" id="chNow"></div></div></div>
    <div class="sheet-body">
      <div class="hero-actions"><button class="btn primary" id="chLive">${PLAY_ICON}Kijk live</button><button class="btn glass ${isFav(k) ? 'on' : ''}" data-fav="${esc(k)}">${HEART}Mijn lijst</button></div>
      <h3 class="arch-head">Terugkijken</h3>
      <div class="seasons">${days.map(d => `<button class="chip" data-day="${d.back}">${esc(d.label)}</button>`).join('')}</div>
      <div class="arch-time"><span>Of kies zelf een tijd</span><input type="time" id="chTime" value="20:00" step="300"><button class="btn glass" id="chTimeGo">${PLAY_ICON}Kijk vanaf deze tijd</button></div>
      <div class="arch-list"><p class="muted">Laden…</p></div>
    </div>`);
  $('#chLive').onclick = () => { dropSheet(); playLive(it, ctx); };
  api('/api/epg?id=' + it.id).then(e => {
    const now = e.find(x => x.s * 1000 <= Date.now() && x.e * 1000 > Date.now());
    if (now && $('#chNow')) $('#chNow').textContent = `Nu: ${now.t} · ${hhmm(now.s)}–${hhmm(now.e)}`;
  }).catch(() => {});
  let day = days[0], progs = [];
  // Tijdzone van de aanbieder: afgeleid uit de programmagids (start-tekst vs. echte tijd)
  let tzShift = 0;
  const showDay = async back => {
    day = days[back] || days[0];
    $$('#sheetCard [data-day]').forEach(b => b.classList.toggle('active', +b.dataset.day === day.back));
    const box = $('#sheetCard .arch-list'); if (!box) return;
    box.innerHTML = '<p class="muted">Laden…</p>';
    try { progs = await api(`/api/archive/day?id=${ch.id}&date=${day.date}`); } catch { progs = []; }
    if (day !== days[back]) return;
    const ref = progs.find(p => p.at);
    if (ref) tzShift = Date.parse(ref.at.replace(' ', 'T') + ':00Z') - ref.s * 1000;
    const past = progs.filter(p => p.s * 1000 < Date.now());
    box.innerHTML = past.length ? past.map(p => {
      const live = p.e * 1000 > Date.now();
      return `<button class="arch-prog ${live ? 'now' : ''}" data-s="${p.s}"><b>${hhmm(p.s)}</b><span>${esc(p.t)}${live ? ' <i class="live-pill">NU</i>' : ''}</span><small>${Math.round((p.e - p.s) / 60)} min</small></button>`;
    }).join('') : '<p class="muted">Geen uitzendingen gevonden voor deze dag.</p>';
    $$('.arch-prog', box).forEach(b => b.onclick = () => { const p = progs.find(x => String(x.s) === b.dataset.s); dropSheet(); playArchive(ch, p, day.label); });
    // Meteen naar de avond (of het nieuwste programma vandaag)
    const target = $$('.arch-prog', box).find(b => new Date(+b.dataset.s * 1000).getHours() >= 20) || $$('.arch-prog', box).pop();
    if (day.back > 0 && target) target.scrollIntoView({ block: 'nearest' });
  };
  $$('#sheetCard [data-day]').forEach(b => b.onclick = () => showDay(+b.dataset.day));
  $('#chTimeGo').onclick = () => {
    const [hh, mm] = ($('#chTime').value || '20:00').split(':').map(Number);
    const d = new Date(day.date + 'T00:00:00'); d.setHours(hh, mm, 0, 0);
    if (d.getTime() > Date.now() - 60000) return toast('Die tijd is nog niet geweest');
    if (Date.now() - d.getTime() > (ch.days || 1) * 864e5) return toast('Zo ver terug kan deze zender niet');
    const srv = new Date(d.getTime() + tzShift);
    const at = `${srv.getUTCFullYear()}-${pad2(srv.getUTCMonth() + 1)}-${pad2(srv.getUTCDate())} ${pad2(srv.getUTCHours())}:${pad2(srv.getUTCMinutes())}`;
    const s = Math.floor(d.getTime() / 1000), e = Math.min(Math.floor(Date.now() / 1000), s + 4 * 3600);
    const prog = progs.find(p => p.s <= s && p.e > s);
    dropSheet();
    playArchive(ch, { at: tzShift || progs.length ? at : `${day.date} ${pad2(hh)}:${pad2(mm)}`, s, e, t: prog ? prog.t : tidyName(it.n) }, `${day.label}`);
  };
  showDay(0);
}
function playArchive(ch, p, dayLabel) {
  const at = p.at.replace(' ', ':').replace(/:(\d\d)$/, '-$1');
  const dur = Math.max(1, Math.ceil((p.e - p.s) / 60)) + 2;
  // Pc: via de pc (Dolby-geluid van o.a. NPO wordt AAC, anders geen geluid in Chrome)
  const url = S.session?.ffmpeg ? `/play/fmp4a/${ch.id}/${at}/${dur}/index.m3u8${APPLE_NATIVE ? '' : '?w=1'}` : `/play/archive/${ch.id}/${at}/${dur}.m3u8`;
  playVod({ kind: 'archive', url, start: 0, duration: 0, title: p.t, sub: `${tidyName(ch.n)} · ${dayLabel} ${hhmm(p.s)}`, favKey: null, hist: null });
}

// ---- Zoeken ----
const NL_SUGGEST = ['NPO 1', 'RTL 4', 'SBS 6', 'ESPN 1', 'Ziggo Sport', 'Eredivisie', 'Champions League', 'Formule 1', 'Viaplay', 'DAZN', 'NOS Journaal', 'Videoland', 'Netflix', 'Disney+', 'Kinderfilms', 'Nederlands gesproken'];
const SORTS = [['match', 'Beste match'], ['new', 'Nieuwste'], ['popular', 'Meest bekeken']];
// ---- Zoeken: bladeren op land en soort (uit de categorieën van de aanbieder; rijen laden pas als ze in beeld komen) ----
const BROWSE_GENRES = [
  ['docu', 'Docu', /DOCU|DOKU|DOCUMENT|BELGESEL|BIOPIC|DISCOVERY|HISTORY/],
  ['kids', 'Kids', /KIDS|KINDER|COCUK|ÇOCUK|CARTOON|DECA|ANIMATION|FAMIL/],
  ['actie', 'Actie', /ACTION|AKTION|ABENTEUER|ADVENTURE|MARVEL/],
  ['komedie', 'Komedie', /COMED|KOMEDIE|HUMOUR/],
  ['horror', 'Horror', /HORR/],
  ['thriller', 'Thriller', /THRILLER|KRIMI|CRIME|GANGSTER/],
  ['romantiek', 'Romantiek', /ROMAN|ROMATIK|WITHLOVE|HALLMARK|LIFETIME/],
  ['anime', 'Anime', /ANIME|MANGA|JAPANIME/],
  ['sport', 'Sport', /SPORT|UFC|FIGHT|\bF1\b|PPV|ESPN/],
  ['muziek', 'Muziek', /CONCERT|MUSIC|SPECTACLE/],
  ['feest', 'Kerst', /KERST|X ?MAS|NOËL|NOEL|SINTERKLAAS/],
];
const BROWSE_EN = ['ALL', 'US', 'UK', 'GB', 'EN'];
const browseLand = code => BROWSE_EN.includes(code) ? 'EN' : code;
const browseLandName = c => c === 'EN' ? 'Engels' : c === 'NL' ? 'Nederland' : countryName(c);
const BROWSE_ORDER = ['NL', 'BE', 'EN', 'DE', 'FR', 'ES', 'IT', 'PT'];
// Alleen westerse landen in de keuzelijst (Arabisch, Turks, Indiaas enz. niet: wat daarvan populair is staat in NL/Engels)
const BROWSE_LANDS = new Set(['NL', 'BE', 'EN', 'DE', 'FR', 'ES', 'IT', 'PT', 'PL', 'GR', 'DK', 'NO', 'SW', 'SE', 'SCAN', 'BR']);
async function renderBrowsePanel(box) {
  // Land + soort, resultaten net als bij zoeken: per groep de beste paar, de rest achter "Alles laten zien".
  // Eerst zenders, dan series, dan films; een groep zonder resultaat komt er niet bij.
  const st = { land: 'NL', genre: '', ...store.get('browse', {}) };
  const GENRES = [['', 'Alles'], ['docu', 'Docu'], ['kids', 'Kids'], ['actie', 'Actie'], ['komedie', 'Komedie'], ['thriller', 'Thriller'], ['drama', 'Drama'], ['misdaad', 'Misdaad'],
    ['horror', 'Horror'], ['romantiek', 'Romantiek'], ['oorlog', 'Oorlog'], ['anime', 'Anime'], ['sport', 'Sport'], ['muziek', 'Muziek'], ['kerst', 'Kerst']];
  box.innerHTML = `<div class="browse">
    <div class="browse-sect"><h4>Land</h4><div class="browse-chips" data-lands></div></div>
    <div class="browse-sect"><h4>Soort</h4><div class="browse-chips" data-genres></div></div></div><div class="browse-rows"></div>`;
  const rows = $('.browse-rows', box);
  let seq = 0;
  const chips = async () => {
    const all = await Promise.all(['live', 'series', 'vod'].map(t => getCats(t).catch(() => [])));
    const lands = [...new Set(all.flat().map(c => browseLand(c.code)).filter(c => BROWSE_LANDS.has(c)))]
      .sort((a, b) => ((BROWSE_ORDER.indexOf(a) + 1) || 99) - ((BROWSE_ORDER.indexOf(b) + 1) || 99) || browseLandName(a).localeCompare(browseLandName(b)));
    if (lands.length && !lands.includes(st.land)) st.land = lands[0];
    $('[data-lands]', box).innerHTML = lands.map(l => `<button class="chip ${l === st.land ? 'active' : ''}" data-bl="${esc(l)}">${esc(browseLandName(l))}</button>`).join('');
    $('[data-genres]', box).innerHTML = GENRES.map(([k, l]) => `<button class="chip ${k === st.genre ? 'active' : ''}" data-bg="${k}">${l}</button>`).join('');
    const act = $('[data-lands] .active', box);
    if (act) act.parentElement.scrollLeft = act.offsetLeft - 20;
  };
  const draw = async quiet => {
    store.set('browse', { land: st.land, genre: st.genre });
    $$('[data-bl]', box).forEach(b => b.classList.toggle('active', b.dataset.bl === st.land));
    $$('[data-bg]', box).forEach(b => b.classList.toggle('active', b.dataset.bg === st.genre));
    const my = ++seq;
    if (!quiet) rows.innerHTML = '<div class="empty"><p>Laden…</p></div>';
    let r;
    try { r = await api(`/api/browse?land=${encodeURIComponent(st.land)}&genre=${encodeURIComponent(st.genre)}`); } catch { if (my === seq) rows.innerHTML = '<div class="empty"><p>Even geen verbinding.</p></div>'; return; }
    if (my !== seq || !box.isConnected) return;
    const label = browseLandName(st.land) + (st.genre ? ' · ' + GENRES.find(g => g[0] === st.genre)[1] : '');
    if (!resultsInto(rows, r, label)) rows.innerHTML = r.more ? '<div class="empty"><p>Laden… de eerste keer duurt dit even.</p></div>' : `<div class="empty"><h3>Niets gevonden</h3><p>Probeer een ander land of een andere soort.</p></div>`;
    // Nog niet alle lijsten van dit land binnen: rustig verder laden en dan bijwerken
    if (r.more) setTimeout(() => { if (my === seq && box.isConnected && !rows.closest('[hidden]')) draw(true); }, 15000);
  };
  box.onclick = e => {
    const l = e.target.closest('[data-bl]'), gg = e.target.closest('[data-bg]');
    if (l) st.land = l.dataset.bl; else if (gg) st.genre = gg.dataset.bg; else return;
    draw();
  };
  await chips();
  draw();
}
// Resultaten (zoeken én bladeren): zenders, series, films; per soort de beste paar, de rest achter "Alles laten zien"
function resultsInto(out, r, label) {
  const parts = [['live', 'Zenders'], ['series', 'Series'], ['vod', 'Films']].filter(([t]) => r[t]?.length);
  if (!parts.length) return false;
  const max = t => TUNE.search[t === 'live' ? 0 : 1] * (TOUCH ? 1 : 2);
  out.innerHTML = parts.map(([t, l]) => `<h3 class="section-sub">${l} <span class="count">${r[t].length}</span></h3><div class="grid ${t === 'live' ? 'live' : 'posters'}" data-ctx data-type="${t}">${r[t].slice(0, max(t)).map(x => cardHTML(t, x)).join('')}</div>` +
    (r[t].length > max(t) ? `<button class="show-all" data-all="${t}"><span>Alles laten zien</span><small>${r[t].length} ${l.toLowerCase()}</small>${CHEVRON}</button>` : '')).join('');
  $$('.grid[data-ctx]', out).forEach(g => { g._list = r[g.dataset.type]; g._type = g.dataset.type; });
  $$('[data-all]', out).forEach(b => b.onclick = () => { const t = b.dataset.all; openGridItems(`${parts.find(p => p[0] === t)[1]} · ${label}`, t, r[t]); });
  return true;
}

function renderSearch() {
  const page = S.pages.search;
  page.innerHTML = `<div class="grid-page top-pad"><h2 class="page-title">Zoeken</h2>
    <div class="search-box"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg><input type="search" placeholder="Zenders, films, series…" autocomplete="off" enterkeyhint="search"></div>
    <div class="seg search-sort" hidden>${SORTS.map(([k, l]) => `<button data-sort="${k}">${l}</button>`).join('')}</div>
    <div class="suggest"></div><div class="results"></div></div>`;
  const input = $('input', page), out = $('.results', page), sug = $('.suggest', page);
  let sort = store.get('sort', 'match');
  const markSort = () => $$('.seg button', page).forEach(b => b.classList.toggle('active', b.dataset.sort === sort));
  markSort();
  const chips = (title, list) => list.length ? `<div class="sug-group"><h4>${title}</h4><div class="sug-chips">${list.map(s => `<button class="chip" data-q="${esc(s)}">${esc(s)}</button>`).join('')}</div></div>` : '';
  const idle = () => {
    // Rustig en overzichtelijk: een paar suggesties en je laatste paar titels, elk op één regel
    // Geen losse namen meer: bladeren op land en soort
    $('.search-sort', page).hidden = true;
    out.innerHTML = '';
    if (!sug.querySelector('.browse')) renderBrowsePanel(sug);
  };
  sug.onclick = e => { const c = e.target.closest('[data-q]'); if (c) { input.value = c.dataset.q; run(true); } };
  $$('.seg button', page).forEach(b => b.onclick = () => { sort = b.dataset.sort; store.set('sort', sort); markSort(); run(true); });
  let timer, sugTimer, seq = 0, sugSeq = 0;
  const suggest = q => {
    clearTimeout(sugTimer);
    sugTimer = setTimeout(async () => {
      const my = ++sugSeq;
      const names = await api('/api/suggest?q=' + encodeURIComponent(q)).catch(() => []);
      if (my !== sugSeq || input.value.trim() !== q) return;
      sug.innerHTML = names.length ? `<div class="sug-chips">${names.filter(n => n.toLowerCase() !== q.toLowerCase()).map(n => `<button class="chip ghost" data-q="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : '';
    }, 140);
  };
  const run = now => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) return idle();
    if (sug.firstChild) sug.textContent = '';
    $('.search-sort', page).hidden = false;
    timer = setTimeout(async () => {
      const my = ++seq;
      if (!out.children.length) out.innerHTML = '<div class="empty"><p>Zoeken…</p></div>';
      try {
        const r = await api(`/api/search?q=${encodeURIComponent(q)}&sort=${sort}`);
        if (my !== seq) return;
        const parts = [['live', 'Zenders'], ['series', 'Series'], ['vod', 'Films']].filter(([t]) => r[t]?.length);
        // Volgen: melding (belletje) zodra er iets met deze naam bij komt, bijv. een wedstrijd die nog niet beschikbaar is
        const followBtn = q.length >= 3 ? `<button class="follow-btn" data-follow="${esc(q)}"><svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>Laat het me weten als er iets nieuws met "${esc(q)}" verschijnt</button>` : '';
        if (!parts.length) { out.innerHTML = `<div class="empty"><h3>Niets gevonden</h3><p>Probeer een andere zoekterm.</p>${followBtn}</div>`; $('[data-follow]', out)?.addEventListener('click', e => followTerm(e.currentTarget.dataset.follow)); return; }
        // Per soort alleen de beste paar; de rest achter "Alles laten zien" (zo hoef je bij een film niet langs 100 zenders)
        const max = t => TUNE.search[t === 'live' ? 0 : 1] * (TOUCH ? 1 : 2);
        out.innerHTML = parts.map(([t, label]) => `<h3 class="section-sub">${label} <span class="count">${r[t].length}</span></h3><div class="grid ${t === 'live' ? 'live' : 'posters'}" data-ctx data-type="${t}">${r[t].slice(0, max(t)).map(x => cardHTML(t, x)).join('')}</div>` +
          (r[t].length > max(t) ? `<button class="show-all" data-all="${t}"><span>Alles laten zien</span><small>${r[t].length} ${label.toLowerCase()}</small>${CHEVRON}</button>` : '')).join('');
        $$('.grid[data-ctx]', out).forEach(g => { g._list = r[g.dataset.type]; g._type = g.dataset.type; });
        $$('[data-all]', out).forEach(b => b.onclick = () => { const t = b.dataset.all; openGridItems(`${parts.find(p => p[0] === t)[1]} · ${q}`, t, r[t]); });
        if (followBtn) { out.insertAdjacentHTML('beforeend', followBtn); $('[data-follow]', out).onclick = e => followTerm(e.currentTarget.dataset.follow); }
      } catch { out.innerHTML = '<div class="empty"><p>Zoeken mislukt.</p></div>'; }
    }, now ? 0 : 280);
  };
  input.oninput = () => run(false);
  input.onkeydown = e => { if (e.key === 'Enter') { input.blur(); run(true); } };
  idle();
  if (!TOUCH) setTimeout(() => input.focus(), 50);
}

// Alle films/series: per 120 bijladen terwijl je scrolt
function openGridPaged(title, type) {
  const list = [];
  let total = Infinity, loading = false;
  const page = () => api(`/api/all?type=${type}&offset=${list.length}&limit=120`);
  openGridItems(title, type, page().then(r => { total = r.total; store.set('c:/api/all?type=' + type, { total: r.total }); list.push(...r.items); return list; }), async grid => {
    if (loading || list.length >= total) return false;
    loading = true;
    try { const r = await page(); list.push(...r.items); grid.insertAdjacentHTML('beforeend', r.items.map(x => cardHTML(type, x)).join('')); }
    catch {} finally { loading = false; }
    return list.length < total;
  });
}

// "Alles" bekijken
let gridEl = null;
function openGridItems(title, type, listOrPromise, loadMore) {
  S.pages[S.tab]._scroll = scrollY;
  S.pages[S.tab].hidden = true;
  gridEl = document.createElement('div');
  gridEl.className = 'grid-page top-pad page';
  gridEl.innerHTML = `<h2 class="page-title"><button class="round sm" data-back><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>${esc(title)}</h2><div class="grid ${type === 'live' ? 'live' : 'posters'}" data-ctx>${skeletons(type, 12)}</div>`;
  main.appendChild(gridEl);
  window.scrollTo(0, 0);
  $('[data-back]', gridEl).onclick = () => closeTop();
  pushLayer(() => closeGrid());
  const grid = $('.grid', gridEl);
  Promise.resolve(listOrPromise).then(list => {
    grid._list = list; grid._type = type; grid.innerHTML = '';
    let n = 0;
    const more = () => {
      grid.insertAdjacentHTML('beforeend', list.slice(n, n + 90).map(x => cardHTML(type, x)).join(''));
      n += 90;
      if (n < list.length || loadMore) {
        const s = document.createElement('div'); s.className = 'grid-sentinel'; grid.appendChild(s);
        const io = new IntersectionObserver(async es => {
          if (!es[0].isIntersecting) return;
          io.disconnect(); s.remove();
          if (n < list.length) return more();
          if (await loadMore(grid)) { n = list.length; more(); }
        }, { rootMargin: '1200px' });
        io.observe(s);
      }
    };
    more();
  });
}
const openGrid = (type, cat) => openGridItems(tidyCat(cat.name), type, getList(type, cat.id));
function closeGrid(silent) {
  if (!gridEl) return;
  gridEl.remove(); gridEl = null;
  if (silent) return;
  S.pages[S.tab].hidden = false;
  window.scrollTo(0, S.pages[S.tab]._scroll || 0);
}

// ================= Terug-knop (Android/browser) sluit lagen =================
const layers = [];
function pushLayer(close) { layers.push(close); history.pushState({ layer: layers.length }, ''); }
function closeTop() { if (layers.length) history.back(); }
window.addEventListener('popstate', () => { const c = layers.pop(); c && c(); });

// ================= Klikken =================
let longPressFired = false, lastLP = 0;
document.addEventListener('click', e => {
  if (longPressFired) { longPressFired = false; e.preventDefault(); return; }
  if (e.target.closest('[data-sport]')) { openSportToday(); return; }
  const pb = e.target.closest('[data-plotbar]');
  if (pb) { pb.parentElement.classList.toggle('open'); return; }
  const rm = e.target.closest('[data-rmhist]');
  if (rm) { e.stopPropagation(); e.preventDefault(); removeHist(rm.dataset.rmhist); return; }
  const fav = e.target.closest('[data-fav]');
  if (fav) { e.stopPropagation(); e.preventDefault(); toggleFav(fav.dataset.fav); return; }
  const play = e.target.closest('[data-play]');
  if (play) { const it = items.get(play.dataset.play); if (it) playLive(it, [it]); return; }
  const open = e.target.closest('[data-open]');
  if (open) { openItem(items.get(open.dataset.open)); return; }
  const card = e.target.closest('.card[data-k]');
  if (card) openCard(card);
});
function openCard(card) {
  {
    const it = items.get(card.dataset.k);
    const ctx = card.closest('[data-ctx]');
    if (it.type === 'live') openChannel(it, ctx?._list?.length ? ctx._list.map(x => ({ ...x, type: 'live' })) : [it]);
    else openItem(it);
  }
}
let lpTimer;
document.addEventListener('touchstart', e => {
  const card = e.target.closest('.card[data-k]'); if (!card) return;
  lpTimer = setTimeout(() => {
    if (Date.now() - lastLP < 1000) return; lastLP = Date.now();
    // De kaart kan meteen weg zijn (geen klik meer): de vlag zelf weer laten vallen, anders verdwijnt je volgende tik
    longPressFired = true; setTimeout(() => { longPressFired = false; }, 700);
    navigator.vibrate?.(15); card.dataset.rm ? removeHist(card.dataset.rm) : toggleFav(card.dataset.k); }, 520);
}, { passive: true });
['touchend', 'touchmove', 'touchcancel'].forEach(t => document.addEventListener(t, () => clearTimeout(lpTimer), { passive: true }));
document.addEventListener('contextmenu', e => { const card = e.target.closest('.card[data-k]'); if (card) { e.preventDefault(); if (Date.now() - lastLP < 1000) return; lastLP = Date.now(); card.dataset.rm ? removeHist(card.dataset.rm) : toggleFav(card.dataset.k); } });

function openItem(it) {
  if (!it) return;
  if (it.type === 'live') return playLive(it, [it]);
  if (it.type === 'vod') return openMovie(it);
  return openSeries(it);
}

// ================= Detail-sheets =================
const CLOSE_BTN = `<button class="round sheet-close" data-close><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
function showSheet(html) {
  const sh = $('#sheet');
  $('#sheetCard').innerHTML = CLOSE_BTN + html;
  if (sh.hidden) { sh.hidden = false; document.body.style.overflow = 'hidden'; pushLayer(hideSheet); }
  $('#sheetCard').scrollTop = 0;
}
// Meteen iets moois laten zien als je op een film/serie tikt (poster, titel, knoppen in wording), zoals Netflix:
// de details vullen zich een fractie later aan. Nooit een leeg scherm met "Laden…".
function loadingSheet(it) {
  showSheet(`<div class="sheet-hero"><div><h2>${esc(tidyName(it.n))}</h2><div class="meta"><span class="sk sk-meta"></span></div></div></div>
    <div class="sheet-body"><div class="hero-actions"><span class="sk sk-btn"></span><span class="sk sk-btn small"></span></div>
    <span class="sk sk-line"></span><span class="sk sk-line"></span><span class="sk sk-line short"></span></div>`);
  const hero = $('#sheetCard .sheet-hero');
  if (hero && it.i) heroArt(hero, [], it.i, 700);
}
function hideSheet() { $('#sheet').hidden = true; document.body.style.overflow = ''; }
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet' || e.target.closest('[data-close]')) closeTop(); });

// "Omdat je … keek": vergelijkbare titels (JustWatch) bij je laatst bekeken films/series.
// Niet bovenaan: ze komen na de eerste paar rijen (Bioscoop, Netflix, Videoland …).
async function addRecommendations(type, holder) {
  // Rijen worden soms opnieuw getekend (verse lijst): alleen de laatste ronde mag aanbevelingen toevoegen
  const run = holder._recRun = (holder._recRun || 0) + 1;
  const seen = new Set(hist().filter(h => h.type === type).map(h => String(h.id)));
  const key = n => tidyName(n).replace(/\[[^\]]*\]/g, '').replace(YEAR_RE, '').trim().toLowerCase();
  const base = hist().filter(h => h.type === type).filter((h, i, a) => a.findIndex(x => key(x.n) === key(h.n)) === i).slice(0, 2);
  let pos = 3;
  for (const h of base) {
    try {
      const x = await api(`/api/extra?type=${type}&name=${encodeURIComponent(h.n)}`);
      const list = (x.similar || []).filter(s => !seen.has(String(s.id)));
      if (run !== holder._recRun) return;
      if (list.length < 4 || !holder.isConnected) continue;
      const name = tidyName(h.n).replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim().replace(YEAR_RE, '');
      const el = itemsRow(type, `Omdat je ${name} keek`, list);
      el.classList.add('rec-row');
      holder.insertBefore(el, holder.children[pos] || null);
      pos += 3;
    } catch {}
  }
}

// "Op tv": de film/aflevering starten en meteen de Chromecast-keuze openen (verder op de tv waar je was)
let castNext = false;
function addTvButton(play) {
  const actions = $('#sheetCard .hero-actions'); if (!actions || $('#xTv')) return;
  actions.insertAdjacentHTML('beforeend', `<button class="btn glass" id="xTv"><svg viewBox="0 0 24 24"><path d="M3 16a5 5 0 0 1 5 5M3 12a9 9 0 0 1 9 9M3 8V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5"/><path d="M3 20h.01"/></svg>Op tv</button>`);
  $('#xTv').onclick = () => { castNext = true; play(); };
}

// IMDb-score (JustWatch) en trailer (YouTube, van de aanbieder) in het film/serie-scherm
function sheetExtras(type, it, trailer) {
  const card = $('#sheetCard');
  const yt = String(trailer || '').trim().match(/^[\w-]{11}$/) ? String(trailer).trim() : (String(trailer || '').match(/(?:v=|youtu\.be\/|embed\/)([\w-]{11})/) || [])[1];
  if (yt) {
    $('.hero-actions', card)?.insertAdjacentHTML('beforeend', `<button class="btn glass" id="xTrailer"><svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12" rx="3"/><path d="M10.5 9.5l4 2.5-4 2.5z" fill="currentColor"/></svg>Trailer</button>`);
    $('#xTrailer').onclick = () => {
      const ov = document.createElement('div'); ov.className = 'trailer-ov';
      ov.innerHTML = `<button class="round sheet-close" title="Sluiten"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button><iframe src="https://www.youtube-nocookie.com/embed/${yt}?autoplay=1&playsinline=1&rel=0" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>`;
      ov.onclick = e => { if (e.target === ov || e.target.closest('.sheet-close')) ov.remove(); };
      document.body.appendChild(ov);
    };
  }
  api(`/api/extra?type=${type}&name=${encodeURIComponent(it.n)}`).then(x => {
    if (!x?.imdb || $('#sheetCard') !== card || !card.isConnected) return;
    const meta = $('.sheet-hero .meta', card);
    meta?.insertAdjacentHTML('afterbegin', `<span class="imdb" title="${x.votes ? x.votes.toLocaleString('nl-NL') + ' stemmen' : ''}"><b>IMDb</b> ${Number(x.imdb).toFixed(1)}</span>`);
  }).catch(() => {});
}

// Knop "Bron": andere versies van dezelfde film/serie, pas geladen als je erop tikt (beste en Nederlands eerst)
const SOURCE_ICON = '<svg viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>';
function sourceButton(type, it, current, onPick) {
  const btn = $('#mSource'), box = $('#sheetCard .versions');
  if (!btn || !box) return;
  let loaded = null;
  btn.onclick = async () => {
    if (!box.hidden) { box.hidden = true; return; }
    box.hidden = false;
    if (!loaded) {
      box.innerHTML = '<p class="muted">Versies zoeken…</p>';
      loaded = api(`/api/versions?type=${type}&id=${encodeURIComponent(it.id)}&name=${encodeURIComponent(it.n)}`).catch(() => []);
    }
    let list = await loaded;
    if (!list.some(v => String(v.id) === String(it.id))) list = [{ id: it.id, e: it.e, hq: it.hq }, ...list];
    const cur = current();
    box.innerHTML = `<h4>Kies een bron</h4>` + list.map((v, n) => {
      const tags = [n === 0 ? 'Beste' : '', v.nl ? 'Nederlands' : '', v.hq ? 'HQ' : '', v.cam ? 'CAM' : '', type === 'vod' && v.e ? String(v.e).toUpperCase() : ''].filter(Boolean);
      return `<button class="version ${String(v.id) === String(cur) ? 'on' : ''}" data-v="${n}"><b>Bron ${n + 1}</b><span>${esc(tidyCat(v.cat || '') || (n === 0 ? 'Gekozen door de app' : 'Andere versie'))}</span><small>${tags.map(esc).join(' · ')}</small></button>`;
    }).join('') + (list.length < 2 ? '<p class="muted">Geen andere versies gevonden.</p>' : '');
    $$('.version', box).forEach(b => b.onclick = () => { box.hidden = true; const v = list[+b.dataset.v]; onPick(v, list.filter(x => x !== v)); });
  };
}

async function openMovie(it) {
  const k = favKey('vod', it.id);
  const hk = findHist('vod', it)?.k || k;
  loadingSheet(it);
  let info = {};
  try { info = await timed(getInfo('vod', it.id), 15000); } catch {}
  // Geen info (bijv. een oude CAM-versie die de aanbieder heeft weggehaald, of even druk): die van een andere versie
  // van dezelfde film gebruiken, zodat je toch beschrijving, lengte, acteurs en trailer ziet
  if (!info.info || Array.isArray(info.info)) {
    try {
      const vs = await api(`/api/versions?type=vod&id=${encodeURIComponent(it.id)}&name=${encodeURIComponent(it.n)}`);
      for (const v of vs.filter(v => String(v.id) !== String(it.id)).slice(0, 2)) {
        const ai = await timed(getInfo('vod', v.id), 8000).catch(() => null);
        if (ai && ai.info && !Array.isArray(ai.info)) { info = { ...ai, movie_data: info.movie_data || ai.movie_data, _from: v, _gone: !info.movie_data }; break; }
      }
    } catch {}
  }
  const md = info.movie_data || {};
  const raw = Array.isArray(info.info) ? {} : info.info || {};
  const i = metaMatches(it.n, raw) ? raw : { duration_secs: raw.duration_secs, duration: raw.duration };
  const ext = md.container_extension || it.e || 'mp4';
  const dur = durSecs(i) || durSecs(raw); // lengte: ook als de aanbieder alleen "114" (minuten) geeft
  const h = hist().find(x => x.k === hk);
  const resume = h && h.pos > 30 && (!h.dur || h.pos < h.dur - 60) ? h.pos : 0;
  const backdrops = [...(i.backdrop_path || []), i.cover_big, i.movie_image];
  const rating = Number(i.rating) || it.r;
  $('#sheetCard').innerHTML = CLOSE_BTN + `
    <div class="sheet-hero"><div><h2>${esc(tidyName(i.name || it.n).replace(YEAR_RE, ''))}</h2>
      <div class="meta">${metaHTML([(i.releasedate || '').slice(0, 4) || (tidyName(it.n).match(/\((\d{4})\)/) || [])[1], fmtDuration(i), i.genre, rating ? { star: Number(rating).toFixed(1) } : ''])}</div></div></div>
    <div class="sheet-body">
      <div class="hero-actions">
        <button class="btn primary" id="mPlay">${PLAY_ICON}${resume ? 'Verder vanaf ' + fmtTime(resume) : 'Afspelen'}</button>
        ${resume ? '<button class="btn glass" id="mRestart">Vanaf begin</button>' : ''}
        <button class="btn glass ${isFav(k) ? 'on' : ''}" data-fav="${esc(k)}">${HEART}Mijn lijst</button>
        <button class="round" id="mSource" title="Andere bron">${SOURCE_ICON}</button>
      </div>
      <div class="versions" hidden></div>
      ${plotBar('Over deze film', i.plot || i.description, (i.cast ? `<div><b>Met</b> ${esc(i.cast)}</div>` : '') + (i.director ? `<div><b>Regie</b> ${esc(i.director)}</div>` : ''))}
    </div>`;
  heroArt($('#sheetCard .sheet-hero'), backdrops, it.i || i.movie_image || i.cover_big, 700);
  sheetExtras('vod', it, raw.youtube_trailer || i.youtube_trailer);
  const go = (start, v, rest) => playVod({ kind: 'movie', id: v ? v.id : it.id, ext: v ? v.e || 'mp4' : ext, hq: v ? !!v.hq : !!it.hq, start, duration: dur, title: tidyName(i.name || it.n), sub: (i.releasedate || '').slice(0, 4), favKey: k,
    subInfo: { type: 'movie', name: i.o_name || i.name || it.n, year: (i.releasedate || '').slice(0, 4) || nameYearOf(it.n), tmdb: i.tmdb_id || '' },
    item: v ? { ...it, hq: v.hq, alt: rest.map(x => ({ id: x.id, e: x.e })) } : it, hist: { k: hk, type: 'vod', id: it.id, n: it.n, i: it.i } });
  // Deze versie bestaat niet meer bij de aanbieder: de andere versie afspelen
  const alive = info._gone ? info._from : undefined;
  $('#mPlay').onclick = () => go(resume, alive, []);
  $('#mRestart') && ($('#mRestart').onclick = () => go(0, alive, []));
  addTvButton(() => go(resume));
  sourceButton('vod', it, () => it.id, (v, rest) => go(resume, v, rest));
}

async function openSeries(it, src) { // src: een andere versie van de serie (via de knop "Bron")
  const k = favKey('series', it.id);
  loadingSheet(it);
  let info = {};
  try { info = await timed(getInfo('series', src ? src.id : it.id), 15000); } catch {}
  const raw = Array.isArray(info.info) ? {} : info.info || {};
  const i = metaMatches(it.n, raw) ? raw : {};
  const eps = info.episodes || {};
  const seasons = Object.keys(eps).sort((a, b) => a - b);
  const h = findHist('series', it);
  const hk = h?.k || k;
  const backdrops = i.name ? [...(i.backdrop_path || []), it.b] : [];
  // Jaartal = nieuwste aflevering van het laatste seizoen, of het nieuwste jaar in de naam (zelfde regel als op de kaarten)
  const yearOf = d => { const y = +String(d || '').slice(0, 4); return y > 1900 && y <= new Date().getFullYear() + 1 ? y : 0; };
  const lastS = seasons.filter(s => Number(s) > 0).pop();
  const lastYear = Math.max(0, ...(eps[lastS] || []).map(e => yearOf(e.info?.air_date || e.info?.releasedate)),
    ...(Array.isArray(info.seasons) ? info.seasons : []).filter(s => String(s.season_number) === String(lastS)).map(s => yearOf(s.air_date)),
    yearFromName(it.n), yearFromName(i.name)) || yearOf(i.releaseDate || i.release_date) || 0;
  if (lastYear && lastSeason[it.id] !== lastYear) { rememberYears({ [it.id]: lastYear }); $$(`.card[data-k="${CSS.escape(k)}"] .name`).forEach(el => { el.textContent = el.textContent.replace(YEAR_RE, '') + ` (${lastYear})`; }); }
  $('#sheetCard').innerHTML = CLOSE_BTN + `
    <div class="sheet-hero"><div><h2>${esc(tidyName(i.name || it.n).replace(YEAR_RE, ''))}${lastYear ? ` <span class="h-year">(${lastYear})</span>` : ''}</h2>
      <div class="meta">${metaHTML([i.genre, Number(i.rating) ? { star: Number(i.rating).toFixed(1) } : '', seasons.length ? seasons.length + (seasons.length === 1 ? ' seizoen' : ' seizoenen') : ''])}</div></div></div>
    <div class="sheet-body">
      <div class="hero-actions">
        ${h?.ep ? `<button class="btn primary" id="sResume">${PLAY_ICON}Verder: S${h.ep.season} A${h.ep.num}</button>` : seasons.length ? `<button class="btn primary" id="sFirst">${PLAY_ICON}Afspelen</button>` : ''}
        <button class="btn glass ${isFav(k) ? 'on' : ''}" data-fav="${esc(k)}">${HEART}Mijn lijst</button>
        <button class="btn glass bell-btn ${isFollowed(it.id) ? 'on' : ''}" id="sBell" title="Melding bij een nieuwe aflevering">${BELL_ICON}<span>${isFollowed(it.id) ? 'Melding aan' : 'Melding'}</span></button>
        <button class="round" id="mSource" title="Andere bron">${SOURCE_ICON}</button>
      </div>
      <div class="versions" hidden></div>
      ${plotBar('Over deze serie', i.plot, i.cast ? `<div><b>Met</b> ${esc(i.cast)}</div>` : '')}
      ${seasons.length ? `<div class="seasons">${seasons.map(s => `<button class="chip" data-season="${esc(s)}">Seizoen ${esc(s)}</button>`).join('')}</div><div class="episodes"></div>` : '<p class="muted">Geen afleveringen gevonden.</p>'}
    </div>`;
  heroArt($('#sheetCard .sheet-hero'), backdrops, it.i || i.cover, 700);
  sheetExtras('series', it, raw.youtube_trailer || i.youtube_trailer);
  // Melding bij nieuwe aflevering aan/uit (het huidige aantal afleveringen telt als "gezien")
  $('#sBell').onclick = () => {
    const on = !isFollowed(it.id), count = seasons.reduce((n, s) => n + (eps[s] || []).length, 0);
    setFollowSeries(it, on, count);
    $('#sBell').classList.toggle('on', on);
    $('#sBell span').textContent = on ? 'Melding aan' : 'Melding';
    toast(on ? 'Je krijgt een melding bij een nieuwe aflevering' : 'Geen meldingen meer voor deze serie');
  };
  sourceButton('series', it, () => src ? src.id : it.id, (v, rest) =>
    openSeries({ ...it, alt: rest.map(x => ({ id: x.id, e: x.e })) }, String(v.id) === String(it.id) ? null : v));
  const flat = seasons.flatMap(s => eps[s].map(e => ({ ...e, season: s })));
  const playEp = (e, start = 0) => {
    const idx = flat.indexOf(e);
    playVod({
      kind: 'series', id: e.id, ext: e.container_extension || 'mp4', start, duration: durSecs(e.info),
      title: tidyName(i.name || it.n), sub: `S${e.season} A${e.episode_num} · ${tidyName(e.title)}`, favKey: k, item: it,
      subInfo: { type: 'series', name: i.name || it.n, year: (i.releaseDate || i.release_date || '').slice(0, 4) || nameYearOf(it.n), tmdb: i.tmdb || i.tmdb_id || '', s: e.season, e: e.episode_num },
      hist: { k: hk, type: 'series', id: it.id, n: it.n, i: it.i, b: it.b, ep: { id: e.id, season: e.season, num: e.episode_num } },
      next: flat[idx + 1] ? () => playEp(flat[idx + 1]) : null,
      nextLabel: flat[idx + 1] ? `S${flat[idx + 1].season} A${flat[idx + 1].episode_num}` : '',
    });
  };
  const showSeason = s => {
    $$('[data-season]').forEach(b => b.classList.toggle('active', b.dataset.season === s));
    $('.episodes').innerHTML = eps[s].map(e => `<button class="ep" data-ep="${esc(e.id)}">
      <div class="thumb" data-bg="${esc(e.info?.movie_image || '')}">${(pp => pp && pp.dur && pp.pos > 5 ? `<div class="progress"><i style="width:${Math.min(100, pp.pos / pp.dur * 100)}%"></i></div>` : '')(epPos(h, e.id))}</div>
      <div><h4>${esc(e.episode_num)}. ${esc(tidyName(e.title).replace(/^.*?S\d+E\d+\s*-?\s*/i, '') || 'Aflevering ' + e.episode_num)}</h4><p>${esc(e.info?.plot || e.info?.duration || '')}</p></div></button>`).join('');
    $$('.episodes .thumb[data-bg]').forEach(t => heroArt(t, t.dataset.bg, it.i || i.cover, 200));
    $$('[data-ep]').forEach(b => b.onclick =() => { const e = flat.find(x => String(x.id) === b.dataset.ep); const pp = epPos(h, e.id); playEp(e, pp && pp.pos > 30 && (!pp.dur || pp.pos < pp.dur - 60) ? pp.pos : 0); });
  };
  $$('[data-season]').forEach(b => b.onclick = () => showSeason(b.dataset.season));
  if (seasons.length) showSeason(h?.ep && eps[h.ep.season] ? String(h.ep.season) : seasons[0]);
  $('#sFirst') && ($('#sFirst').onclick = () => playEp(flat[0]));
  // Verder kijken: midden in een aflevering gestopt = daar verder; aflevering (bijna) af = de volgende vanaf het begin
  $('#sResume') && ($('#sResume').onclick = () => {
    const idx = Math.max(0, flat.findIndex(x => x.id == h.ep.id)), e = flat[idx] || flat[0];
    const done = h.dur > 0 && h.pos > h.dur - 120;
    if (done && flat[idx + 1]) playEp(flat[idx + 1], 0); else playEp(e, !done && h.pos > 30 ? h.pos : 0);
  });
  if (flat.length) addTvButton(() => ($('#sResume') || $('#sFirst'))?.click());
}

// ================= Speler =================
const P = { item: null, stream: null, ctx: [], idx: 0, hls: null, ts: null, live: true, offset: 0, duration: 0, remux: false, src: null, tries: 0, opts: null, favKey: null, stages: null, stage: 0, sources: [], srcIdx: 0 };

const HLS_CONFIG = {
  enableWorker: true,
  lowLatencyMode: false,
  startLevel: -1,
  capLevelToPlayerSize: false,
  abrEwmaDefaultEstimate: 25e6,
  maxBufferLength: 40,
  maxMaxBufferLength: 90,
  backBufferLength: 20,
  // Rustig en stabiel: hele stukken laden (half binnengekomen stukken gaven haperingen) en wat meer voorraad bij live
  progressive: false,
  startFragPrefetch: true,
  liveSyncDurationCount: 3,
  liveMaxLatencyDurationCount: 10,
  maxLiveSyncPlaybackRate: 1.05,
  nudgeMaxRetry: 8,
  // Reageert een bron niet snel? Dan sneller door naar de volgende bron i.p.v. lang wachten
  manifestLoadPolicy: { default: { maxTimeToFirstByteMs: 7000, maxLoadTimeMs: 10000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 300, maxRetryDelayMs: 1000 }, errorRetry: { maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 1000 } } },
  fragLoadPolicy: { default: { maxTimeToFirstByteMs: 9000, maxLoadTimeMs: 60000, timeoutRetry: { maxNumRetry: 4, retryDelayMs: 300, maxRetryDelayMs: 2000 }, errorRetry: { maxNumRetry: 6, retryDelayMs: 500, maxRetryDelayMs: 4000 } } },
};
// Kan deze browser HEVC zelf? Dan nooit het beeld omzetten (omzetten = kwaliteitsverlies en trager)
const HEVC_OK = !!window.MediaSource?.isTypeSupported?.('video/mp4; codecs="hvc1.1.6.L120.90"');

function destroyEngines() {
  if (P.hls) { P.hls.destroy(); P.hls = null; }
  if (P.ts) { try { P.ts.destroy(); } catch {} P.ts = null; }
  video.removeAttribute('src'); video.load();
}

// Automatisch volledig scherm bij afspelen op telefoon/tablet:
//  iPhone: Apple's eigen speler (zoals UHF en de Apple TV-app) — schermvullend en draait mee naar liggend
//  Android/tablet: volledig scherm en liggend vastzetten
const TOUCH = matchMedia('(hover: none) and (pointer: coarse)').matches;
const IPHONE = /iPhone|iPod/.test(UA);
if (IPHONE) { video.removeAttribute('playsinline'); video.removeAttribute('webkit-playsinline'); video.playsInline = false; }
video.addEventListener('webkitendfullscreen', () => { if (!playerEl.hidden) closeTop(); });
// Pc: ook meteen volledig scherm. In het venster werd het 1080p-beeld een stukje verkleind (titelbalk/taakbalk)
// en daardoor zachter; schermvullend komt elke pixel 1-op-1 op een 1080p-scherm. Esc = terug naar het venster.
function autoFullscreen() {
  if (IPHONE || IS_APP || document.fullscreenElement) return;
  try {
    const p = (playerEl.requestFullscreen || playerEl.webkitRequestFullscreen)?.call(playerEl, { navigationUI: 'hide' });
    if (TOUCH) Promise.resolve(p).then(() => screen.orientation?.lock?.('landscape')).catch(() => {});
    else Promise.resolve(p).catch(() => {});
  } catch {}
}
function openPlayer() {
  if (playerEl.hidden) {
    playerEl.hidden = false; document.body.style.overflow = 'hidden';
    pushLayer(closePlayer);
    autoFullscreen();
  }
  connMark(true);
  hideMsg(); poke();
}
// Meteen aan de pc melden dat er niet meer gekeken wordt (werkt ook als het venster net dichtgaat)
function stopStreams() { if (!IS_APP) try { navigator.sendBeacon('/play/stop'); } catch {} }
function closePlayer() {
  saveProgress();
  // Zelf gesloten: alles wat nog liep (andere bron zoeken, opnieuw proberen) stopt hier, er start niets meer vanzelf
  P.token = (P.token || 0) + 1; P.src = null; P.stages = null; P.opts = null;
  hideNextUp(); toggleIntro(false); setAudioOnly(false);
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  try { if ('mediaSession' in navigator) navigator.mediaSession.metadata = null; } catch {}
  destroyEngines();
  if (!P.casting) stopStreams();
  P.casting = false; P.waitFree = false;
  connMark(false, !P.live);
  stopSubs(); clearExtSubs();
  playerEl.hidden = true; $('#pSide').hidden = true; document.body.style.overflow = '';
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  try { screen.orientation?.unlock?.(); } catch {}
  if (video.webkitDisplayingFullscreen) try { video.webkitExitFullscreen(); } catch {}
  P.item = null; P.favKey = null;
  hidePreview(); clearTimeout(skipTimer); skipT = null;
  seek.style.setProperty('--val', '0%'); seek.style.setProperty('--buf', '0%');
  $('#pBadge').textContent = '';
  cancelStats();
}

function setLoading(on) { playerEl.classList.toggle('loading', on); }
function showMsg(title, text, buttons = '') { const m = $('#pMsg'); m.innerHTML = `<h3>${esc(title)}</h3><p>${text}</p>${buttons}`; m.hidden = false; setLoading(false); }
function hideMsg() { $('#pMsg').hidden = true; }

// Video via een eigen adres laden (pc: localhost <-> 127.0.0.1). Chrome geeft elk adres maar 6 verbindingen;
// zo kunnen wachtende app-vragen (gids, posters, info) de film of zender nooit meer laten vastlopen (2026-12-12).
function mediaURL(src) {
  const h = location.hostname, alt = h === 'localhost' ? '127.0.0.1' : h === '127.0.0.1' ? 'localhost' : '';
  return alt && /^\/play\//.test(src) ? `${location.protocol}//${alt}:${location.port}${src}` : src;
}
async function attach(src, { forceNative = false } = {}) {
  if (playerEl.hidden) return; // speler al gesloten
  destroyEngines();
  P.src = src; P.holds = 0; P.bufPaused = false; if (bufHold) { clearInterval(bufHold); bufHold = null; }
  setLoading(true); hideMsg();
  const isHls = /\.m3u8(\?|$)/.test(src);
  if (isHls && !APPLE_NATIVE && !forceNative) {
    try { await engines(); } catch { return showMsg('Geen internet', 'De speler kon niet geladen worden.'); }
    if (P.src !== src) return;
  }
  if (isHls && !APPLE_NATIVE && !forceNative && window.Hls?.isSupported()) {
    const hls = P.hls = new Hls(HLS_CONFIG);
    let mediaRecover = 0;
    hls.on(Hls.Events.MANIFEST_PARSED, (_, d) => {
      if (d.levels.length > 1) { hls.autoLevelCapping = -1; hls.nextLevel = d.levels.length - 1; }
      video.play().catch(() => playerEl.classList.add('paused'));
    });
    // Terugkijken dat leeg binnenkomt (aanbieder had het even te druk): de pc probeert opnieuw, wij halen het daarna opnieuw op
    hls.on(Hls.Events.LEVEL_LOADED, (_, d) => {
      if (P.live || !d.details?.endList || d.details.totalduration >= 1 || P.src !== src) return;
      if ((P.emptyTries = (P.emptyTries || 0) + 1) > 6) return fallback();
      setTimeout(() => { if (P.src === src) attach(src); }, 3000);
    });
    // Ondertitels in de afspeellijst (bij "HQ"-films): Nederlands of Engels, de rest niet
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => applySubPref());
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (!d.fatal) return;
      if (d.response?.code === 509) return tooMany();
      // 410 = de pc kreeg geen beeld van deze bron (ook niet via het andere account): meteen de volgende bron
      if (d.response?.code === 410 && P.live && P.stages) { P.stage = P.stages.length - 1; return fallback(); }
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecover++ < 1) { hls.recoverMediaError(); return; }
      if (d.type === Hls.ErrorTypes.NETWORK_ERROR && P.tries++ < 1) { setTimeout(() => hls.startLoad(), 800); return; }
      fallback();
    });
    hls.loadSource(mediaURL(src));
    hls.attachMedia(video);
  } else {
    video.src = mediaURL(src);
    video.play().catch(() => playerEl.classList.add('paused'));
  }
  if (!P.live) refreshExt();
}
// ================= Instellingen in de speler (pc): slaaptimer en ondertitelgrootte =================
let sleepTimer = null, sleepUntil = 0;
const SUB_SIZES = [['small', 'Klein', .8], ['normal', 'Normaal', 1], ['large', 'Groot', 1.3]];
const applySubSize = () => document.documentElement.style.setProperty('--cue-scale', (SUB_SIZES.find(s => s[0] === store.get('subSize', 'normal')) || SUB_SIZES[1])[2]);
applySubSize();
function openSettings() {
  const s = $('#pSide'); s.hidden = false; s.dataset.mode = 'settings';
  $('#pSideTitle').textContent = 'Instellingen';
  const left = sleepUntil ? Math.max(1, Math.round((sleepUntil - Date.now()) / 60000)) : 0;
  const size = store.get('subSize', 'normal');
  $('#pSideList').innerHTML = `<div class="set-group"><h4>Slaaptimer${left ? ` <small>(nog ${left} min)</small>` : ''}</h4><div class="seg">${[[0, 'Uit'], [15, '15'], [30, '30'], [60, '60'], [90, '90']].map(([m, l]) => `<button data-sleep="${m}" class="${(m === 0 && !sleepUntil) ? 'active' : ''}">${l}${m ? ' min' : ''}</button>`).join('')}</div></div>
    ${extActive() ? `<div class="set-group"><h4>Ondertitel loopt niet gelijk?</h4><div class="seg"><button data-shift="-0.5">0,5 s eerder</button><button data-shift="0.5">0,5 s later</button>${extFor(extActive()).length > 1 ? '<button data-extnext>Andere versie</button>' : ''}</div></div>` : ''}
    <div class="set-group"><h4>Ondertitelgrootte</h4><div class="seg">${SUB_SIZES.map(([k, l]) => `<button data-size="${k}" class="${k === size ? 'active' : ''}">${l}</button>`).join('')}</div></div>`;
  $$('[data-sleep]', s).forEach(b => b.onclick = () => {
    clearTimeout(sleepTimer); sleepTimer = null; sleepUntil = 0;
    const m = +b.dataset.sleep;
    if (m) { sleepUntil = Date.now() + m * 60000; sleepTimer = setTimeout(() => { sleepUntil = 0; if (!playerEl.hidden) closeTop(); }, m * 60000); toast(`Slaaptimer: ${m} minuten`); }
    else toast('Slaaptimer uit');
    openSettings();
  });
  $$('[data-size]', s).forEach(b => b.onclick = () => { store.set('subSize', b.dataset.size); applySubSize(); openSettings(); });
  $$('[data-shift]', s).forEach(b => b.onclick = () => shiftExt(+b.dataset.shift));
  $$('[data-extnext]', s).forEach(b => b.onclick = nextExt);
}
$('#pSettings')?.addEventListener('click', e => { e.stopPropagation(); const s = $('#pSide'); if (!s.hidden && s.dataset.mode === 'settings') s.hidden = true; else openSettings(); });

// ================= Ondertiteling (pc) =================
// Alleen Nederlands en Engels. Bij omgezette films (.mkv) schrijft de pc de ondertitels mee weg terwijl de film
// binnenkomt; de speler haalt ze steeds bij. Knop "CC" in de speler: Nederlands → Engels → uit (wordt onthouden).
const SUB_LABEL = { nl: 'Nederlands', en: 'English' };
const subTracks = {};
let subTimer = null, subAvail = [];
const subPref = () => store.get('subLang', 'nl');
function trackFor(lang) {
  if (!subTracks[lang]) subTracks[lang] = video.addTextTrack('subtitles', SUB_LABEL[lang], lang);
  return subTracks[lang];
}
function clearTrack(t) { while (t.cues && t.cues.length) t.removeCue(t.cues[0]); }
function stopSubs() {
  clearInterval(subTimer); subTimer = null; subAvail = [];
  for (const t of Object.values(subTracks)) { clearTrack(t); t.mode = 'disabled'; }
  updateSubsBtn();
}
const vttTime = s => { const p = s.trim().split(':').map(x => Number(x.replace(',', '.'))); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
function startSubs(o, start) {
  stopSubs();
  const seen = { nl: 0, en: 0 }, lastCue = {};
  const pull = async () => {
    if (P.opts !== o || !P.remux) return stopSubs();
    for (const lang of ['nl', 'en']) {
      try {
        const r = await fetch(`/play/subs/${o.kind}/${o.id}/${start}/${lang}.vtt`, { cache: 'no-store' });
        if (!r.ok) continue;
        const blocks = (await r.text()).split(/\r?\n\r?\n/);
        const t = trackFor(lang);
        if (!subAvail.includes(lang)) { subAvail.push(lang); applySubPref(); }
        for (let i = seen[lang]; i < blocks.length - 1; i++) { // laatste blok kan nog half zijn
          const lines = blocks[i].split(/\r?\n/), at = lines.findIndex(l => l.includes('-->'));
          if (at < 0) continue;
          const [a, b] = lines[at].split('-->');
          const text = lines.slice(at + 1).join('\n').replace(/<[^>]+>/g, '').trim();
          if (!text) continue;
          const start = vttTime(a), end = vttTime(b.split(' ').filter(Boolean)[0]);
          // Lange zinnen langer in beeld (leestempo ~13 tekens per seconde, minstens 1,5 s, max 8 s),
          // tot vlak voor de volgende ondertitel
          const prev = lastCue[lang];
          if (prev && prev.endTime > start - 0.05) prev.endTime = Math.max(prev.startTime + 0.5, Math.min(prev.endTime, start - 0.05));
          const cue = new VTTCue(start, Math.max(end, start + Math.min(8, 1.5 + text.length / 13)), text);
          try { t.addCue(cue); lastCue[lang] = cue; } catch {}
        }
        seen[lang] = Math.max(seen[lang], blocks.length - 1);
      } catch {}
    }
  };
  setTimeout(pull, 1500); setTimeout(pull, 3500);
  subTimer = setInterval(pull, 8000);
}

// ---- Ondertitels van internet (OpenSubtitles): voor bijna elke film en aflevering ----
// Heeft de film zelf geen ondertitel in jouw taal, dan wordt die van internet gebruikt. Loopt hij niet gelijk,
// dan in Instellingen: eerder/later, of een andere versie.
const extSubs = { o: null, list: [], pick: { nl: 0, en: 0 }, cues: {}, shift: 0, tracks: {} };
const extFor = lang => extSubs.list.filter(s => s.lang === lang);
function extTrack(lang) {
  if (!extSubs.tracks[lang]) extSubs.tracks[lang] = video.addTextTrack('subtitles', SUB_LABEL[lang], lang);
  return extSubs.tracks[lang];
}
function clearExtSubs() {
  Object.assign(extSubs, { o: null, list: [], pick: { nl: 0, en: 0 }, cues: {}, shift: 0 });
  for (const t of Object.values(extSubs.tracks)) { clearTrack(t); t.mode = 'disabled'; }
}
async function loadExtSubs(o) {
  clearExtSubs();
  const si = o.subInfo; if (!si) return;
  extSubs.o = o;
  const q = new URLSearchParams({ type: si.type, name: si.name || '', year: si.year || '', tmdb: si.tmdb || '', s: si.s || '', e: si.e || '' });
  try { const l = await api('/api/subs?' + q); if (extSubs.o !== o) return; extSubs.list = l; } catch { return; }
  applySubPref();
}
function parseSubs(txt) {
  const out = [];
  for (const block of txt.replace(/^\uFEFF/, '').split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/), at = lines.findIndex(l => l.includes('-->'));
    if (at < 0) continue;
    const [a, b] = lines[at].split('-->');
    const t = lines.slice(at + 1).join('\n').replace(/<[^>]+>|\{[^}]*\}/g, '').trim();
    const s = vttTime(a), e = vttTime((b || '').trim().split(' ')[0]);
    if (t && isFinite(s) && isFinite(e)) out.push({ s, e: Math.max(e, s + 0.5), t });
  }
  return out;
}
async function extCues(lang) {
  if (extSubs.cues[lang]) return extSubs.cues[lang];
  const l = extFor(lang); if (!l.length) return null;
  const o = extSubs.o, c = l[extSubs.pick[lang] % l.length];
  try {
    const r = await fetch('/api/subfile?u=' + encodeURIComponent(c.url));
    if (!r.ok) throw 0;
    const cues = parseSubs(await r.text());
    if (extSubs.o !== o) return null;
    return (extSubs.cues[lang] = cues);
  } catch { return null; }
}
// In de speler loopt de tijd bij omgezette films vanaf het punt waar je begon: daar rekenen we mee
function placeExt(lang) {
  const t = extTrack(lang); clearTrack(t);
  const cues = extSubs.cues[lang]; if (!cues) return;
  const off = (P.remux ? P.offset : 0) - extSubs.shift;
  for (const c of cues) { const s = c.s - off, e = c.e - off; if (e > 0) try { t.addCue(new VTTCue(Math.max(0, s), e, c.t)); } catch {} }
}
const extActive = () => Object.keys(extSubs.tracks).find(l => extSubs.tracks[l].mode === 'showing');
function refreshExt() { const l = extActive(); if (l) placeExt(l); }
function shiftExt(d) { extSubs.shift = Math.round((extSubs.shift + d) * 10) / 10; refreshExt(); toast(`Ondertitel ${extSubs.shift > 0 ? extSubs.shift + ' s later' : extSubs.shift < 0 ? -extSubs.shift + ' s eerder' : 'zoals eerst'}`); }
function nextExt() {
  const l = extActive(); if (!l) return;
  extSubs.pick[l]++; delete extSubs.cues[l];
  extCues(l).then(c => { if (c) { placeExt(l); toast(`Ondertitel: versie ${extSubs.pick[l] % extFor(l).length + 1} van ${extFor(l).length}`); } });
}
function availableSubs() {
  const own = P.hls ? (P.hls.subtitleTracks || []).map((t, i) => ({ i, lang: /^(nl|nld|dut)/i.test(t.lang || t.name) ? 'nl' : /^(en|eng)/i.test(t.lang || t.name) ? 'en' : '' })).filter(x => x.lang)
    : subAvail.map(lang => ({ lang }));
  // Eigen ondertitels van de film gaan voor. Mist een taal (bijv. alleen Engels erin), dan die taal van internet.
  for (const lang of ['nl', 'en']) if (!own.some(x => x.lang === lang) && extFor(lang).length) own.push({ lang, ext: true });
  return own;
}
function applySubPref() {
  const pref = subPref(), avail = availableSubs();
  const pick = pref === 'off' ? null : avail.find(x => x.lang === pref) || avail.find(x => x.lang === 'nl') || avail[0];
  const own = pick && !pick.ext ? pick : null;
  if (P.hls) { P.hls.subtitleDisplay = !!own; P.hls.subtitleTrack = own ? own.i : -1; }
  for (const [lang, t] of Object.entries(subTracks)) t.mode = !P.hls && own?.lang === lang ? 'showing' : 'disabled';
  for (const [lang, t] of Object.entries(extSubs.tracks)) t.mode = pick?.ext && pick.lang === lang ? 'showing' : 'disabled';
  if (pick?.ext) { const lang = pick.lang; extTrack(lang).mode = 'showing'; extCues(lang).then(c => { if (c && extTrack(lang).mode === 'showing') placeExt(lang); }); }
  muteForeignSubs();
  updateSubsBtn();
}
// Ondertitels die de browser zelf uit de film haalt (o.a. Safari op de telefoon): bij "uit" ook die uit
function muteForeignSubs() {
  if (subPref() !== 'off') return;
  const own = Object.values(subTracks);
  for (const t of video.textTracks) if (!own.includes(t)) t.mode = 'disabled';
}
video.textTracks?.addEventListener('addtrack', muteForeignSubs);
function updateSubsBtn() {
  const b = $('#pSubs'); if (!b) return;
  // Altijd zichtbaar bij films en series (ook als de ondertitels nog moeten binnenkomen)
  b.hidden = !!P.live || playerEl.hidden;
  const pref = subPref();
  const on = pref !== 'off' && availableSubs().length > 0;
  b.classList.toggle('on', on);
  $('#pSubsLang').textContent = on ? pref.toUpperCase() : pref === 'off' ? 'UIT' : '';
  b.title = pref === 'off' ? 'Ondertiteling uit' : 'Ondertiteling: ' + (SUB_LABEL[pref] || pref);
}
$('#pSubs')?.addEventListener('click', () => {
  const avail = availableSubs().map(x => x.lang);
  if (!avail.length) {
    // Film rechtstreeks afgespeeld (geen ondertitels zichtbaar)? Via de pc opnieuw starten, die haalt de ondertitels eruit
    if (P.opts && !P.remux && !P.hls && !P.opts.url && S.session?.ffmpeg && !IS_IOS) {
      if (subPref() === 'off') store.set('subLang', 'nl');
      toast('Ondertitels zoeken…');
      P.opts.forceRemux = true; seekVod(curTime(), true);
      return;
    }
    toast(P.remux && subTimer ? 'Ondertitels laden nog, of deze versie heeft geen Nederlandse/Engelse ondertitels' : 'Deze versie heeft geen Nederlandse of Engelse ondertitels');
    return;
  }
  const order = [...new Set(['nl', 'en'].filter(l => avail.includes(l))), 'off'];
  const next = order[(order.indexOf(subPref()) + 1) % order.length];
  store.set('subLang', next); applySubPref();
  toast(next === 'off' ? 'Ondertiteling uit' : 'Ondertiteling: ' + SUB_LABEL[next]);
});

function tooMany() {
  destroyEngines(); stopStreams();
  P.waitFree = true; connMark(false);
  showMsg('Alle schermen zijn bezet', 'Zodra er een scherm vrijkomt, start dit vanzelf. Je kunt ook op een ander apparaat stoppen.',
    `<div class="hero-actions center"><button class="btn primary" onclick="retryLive()">Opnieuw proberen</button></div>`);
}
window.retryLive = () => { P.waitFree = false; connMark(true); hideMsg(); P.stage = 0; startStage(); };

// Volgorde per apparaat:
//  iPhone/Safari: gewone HLS (H.264, werkt meteen en met AirPlay) → fMP4-HLS via de pc (voor HEVC) → H.264-omzetting
//  pc/Android:    MPEG-TS → HLS via hls.js → H.264-omzetting (als HEVC niet kan)
// Bij voorkeur nooit rechtstreeks .m3u8: de aanbieder houdt daarna ruim een minuut een scherm bezet, bij .ts maar ~3 s.
// Lukt het allemaal niet, dan automatisch de volgende bron van dezelfde zender.
function liveStages(id) {
  const ff = S.session?.ffmpeg, s = [];
  if (APPLE_NATIVE) { if (ff) s.push(`/play/fmp4/c/${id}/index.m3u8`); else s.push(`/play/live/${id}.m3u8`); if (ff) s.push(`/play/fmp4/x/${id}/index.m3u8`); }
  else { s.push('ts:' + id); s.push(`/play/live/${id}.m3u8`); if (ff && !HEVC_OK) s.push(`/play/fmp4/x/${id}/index.m3u8`); }
  return s;
}
async function startStage() {
  if (playerEl.hidden || !P.stages) return;
  const src = P.stages[P.stage];
  if (!src.startsWith('ts:')) return attach(src);
  try { await engines(); } catch {}
  if (playerEl.hidden) return;
  if (!window.mpegts?.getFeatureList().mseLivePlayback) return fallback();
  destroyEngines(); P.src = src; setLoading(true);
  // Zo live mogelijk zonder haperen (Henri, 2026-12-13): elke zender begint veilig met ~6 s voorraad. Loopt het
  // stabiel, dan schuift hij ongemerkt dichter naar live (4% sneller afspelen); wordt de voorraad krap, dan
  // ongemerkt weer langer (4% langzamer). Nooit springen. Elke nieuwe zender begint opnieuw.
  const pl = P.ts = mpegts.createPlayer({ type: 'mpegts', isLive: true, url: `${location.origin}/play/live/${P.stream}.ts` }, { enableWorker: true, lazyLoad: false,
    liveBufferLatencyChasing: false, liveSync: false });
  pl.attachMediaElement(video); pl.load();
  pl.on(mpegts.Events.ERROR, () => fallback());
  P.userPaused = false;
  liveCtl(pl);
  liveGate(pl, 3000);
}
// Regelaar per zender: G = gewenste voorraad (begint op 6 s), F = ondergrens (begint op 2 s, gaat omhoog als het
// krap werd). Elke 20 s rustig = G een halve seconde omlaag (tot F). Bijna leeg = F en G omhoog.
const LIVE_START = 6, LIVE_MIN = 2, LIVE_MAX = 10;
function liveCtl(pl) {
  clearInterval(P.lcT);
  const c = P.lc = { G: LIVE_START, F: LIVE_MIN, changed: Date.now(), low: 0 };
  P.lcT = setInterval(() => {
    if (P.ts !== pl || playerEl.hidden) { clearInterval(P.lcT); video.playbackRate = 1; return; }
    if (video.paused || P.liveGate) return;
    const a = ahead(), now = Date.now();
    if (a < 1.2 && now - c.low > 10000) { c.low = now; c.F = Math.min(LIVE_MAX - 1, Math.max(c.F, c.G - 1) + 1.5); c.G = Math.max(c.G, c.F + 1); c.changed = now; }
    else if (now - c.changed > 20000 && c.G > c.F) { c.G = Math.max(c.F, c.G - 0.5); c.changed = now; }
    const r = a > c.G + 0.4 ? 1.04 : a < c.G - 0.4 ? 0.96 : 1;
    if (video.playbackRate !== r) video.playbackRate = r;
  }, 1000);
}
const liveGoal = () => P.lc?.G || LIVE_START;
// Pas beginnen (of na een hapering verder) als de voorraad er is. Bij het starten hooguit 3 s wachten (dan bouwt de
// regelaar de rest ongemerkt op), na een hapering hooguit 5 s.
function liveGate(pl, maxWait = 5000) {
  if (P.liveGate === pl || P.userPaused) return;
  const t0 = Date.now();
  P.liveGate = pl; P.bufPaused = true; video.pause(); setLoading(true);
  const t = setInterval(() => {
    const gone = P.ts !== pl || playerEl.hidden;
    if (gone || ahead() >= liveGoal() || (ahead() > 0.5 && Date.now() - t0 > maxWait) || Date.now() - t0 > 15000) {
      clearInterval(t); if (P.liveGate !== pl) return; P.liveGate = null; P.bufPaused = false;
      if (!gone) video.play().catch(() => playerEl.classList.add('paused'));
    }
  }, 200);
}
function fallback() {
  if (playerEl.hidden) return; // zelf gesloten: geen andere bron proberen
  if (P.live && P.stages && P.stage < P.stages.length - 1) { P.stage++; P.tries = 0; startStage(); return; }
  if (P.live && P.srcIdx < P.sources.length - 1) { switchSource(P.srcIdx + 1, true); return; }
  // Film/aflevering kapot (bijv. server van een "HQ"-versie plat)? Meteen de volgende versie van dezelfde titel
  if (!P.live && P.opts && !P.opts.url) {
    const alts = P.opts.alts ||= (P.opts.item?.alt || []).filter(a => typeof a === 'object' && String(a.id) !== String(P.opts.id));
    const a = alts.shift();
    if (a) { toast('Andere versie geprobeerd'); const t = resumePos(); Object.assign(P.opts, { id: a.id, ext: a.e || 'mp4', hq: !!a.hq, viaPc: false }); P.tries = 0; seekVod(t, true); return; }
  }
  destroyEngines();
  showMsg('Afspelen lukt niet', P.live ? 'Deze zender reageert nu niet. Probeer een andere zender.' : 'Deze film/aflevering kan niet worden geladen.',
    P.live ? `<div class="hero-actions center"><button class="btn primary" onclick="zap(1)">Volgende zender</button></div>` : '');
  // Noodrem aan? Dan dat zeggen (de app laat de aanbieder even met rust, zodat je niet geblokkeerd wordt)
  fetch('/api/health').then(r => r.json()).then(h => {
    if (h?.state !== 'pause' || playerEl.hidden) return;
    const hm = new Date(h.until).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
    showMsg('Even pauze', `De aanbieder weigerde net een paar keer. Om een blokkade te voorkomen probeert de app het pas weer om ${hm}.`, '');
  }).catch(() => {});
}
// Welke videocodec een zender heeft (onthouden per apparaat): H.264 kan de iPhone zelf direct
// afspelen, dus dan slaan we het omzetten via de pc over (sneller starten, minder werk voor de pc).
const codecMemo = store.get('codecs', {});
const liveInfo = store.get('liveInfo', {}); // pc: beeld- en geluidscodec per zender
async function codecOf(id) {
  if (codecMemo[id]) return codecMemo[id];
  const c = await Promise.race([api('/api/codec?id=' + id).then(r => r.codec).catch(() => ''), new Promise(r => setTimeout(() => r(''), 5000))]);
  if (c) { codecMemo[id] = c; store.set('codecs', codecMemo); }
  return c;
}
async function switchSource(i, auto) {
  P.srcIdx = i; P.stream = P.sources[i]; P.stage = 0; P.tries = 0;
  const token = P.token = (P.token || 0) + 1, id = P.stream;
  if (auto) toast('Andere bron geprobeerd');
  loadEpg(id);
  if (APPLE_NATIVE && S.session?.ffmpeg) {
    setLoading(true);
    const codec = await codecOf(id);
    if (token !== P.token) return;
    // H.264: via de pc (.ts als bron, dus het scherm komt na sluiten meteen vrij); rechtstreeks alleen als dat niet lukt
    const direct = S.session.direct ? [`${S.session.direct.replace('/__/', '/live/')}/${id}.m3u8`] : [];
    P.stages = codec === 'h264' ? [`/play/fmp4/c/${id}/index.m3u8`, ...direct, `/play/live/${id}.m3u8`, `/play/fmp4/x/${id}/index.m3u8`] : liveStages(id);
  } else if (!APPLE_NATIVE && S.session?.ffmpeg) {
    // Pc: zenders met Dolby-geluid (NPO e.d.) of HEVC-beeld via de pc (geluid naar AAC, beeld onaangeroerd).
    // Gewone H.264+AAC-zenders direct als .ts (sneller, en het scherm komt na sluiten meteen vrij). Onbekend = via de pc (werkt altijd), en meten voor de volgende keer.
    const info = liveInfo[id];
    // (multi = meer geluidssporen, bijv. met verteller: dan via de pc, die het gewone geluid kiest)
    const direct = info && info.v2 && !info.multi && info.audio === 'aac' && info.codec === 'h264';
    const viaPc = info?.codec === 'hevc' && !HEVC_OK ? `/play/fmp4/x/${id}/index.m3u8` : `/play/fmp4/w/${id}/index.m3u8`;
    P.stages = direct ? ['ts:' + id, viaPc, `/play/live/${id}.m3u8`] : [viaPc, `/play/live/${id}.m3u8`];
    if (!info?.v2) api('/api/codec?id=' + id).then(r => { if (r.codec) { liveInfo[id] = r; store.set('liveInfo', liveInfo); } }).catch(() => {});
  } else P.stages = liveStages(id);
  startStage();
}

function playLive(item, ctx) {
  P.live = true; P.remux = false; P.offset = 0; P.opts = null; P.lastStall = 0;
  stopSubs();
  P.item = item; P.ctx = ctx; P.idx = Math.max(0, ctx.findIndex(x => x.id === item.id));
  P.favKey = favKey('live', item.id);
  P.sources = [item.id, ...(item.alt || [])];
  items.set(P.favKey, { ...item, type: 'live' });
  playerEl.classList.add('live');
  $('#pTitle').textContent = tidyName(item.n);
  $('#pSub').textContent = '';
  $('#pBadge').textContent = '';
  $('#pFav').classList.toggle('on', isFav(P.favKey));
  $('#pQuality').hidden = P.sources.length < 2;
  openPlayer();
  switchSource(0);
  saveHist({ k: P.favKey, type: 'live', id: item.id, n: item.n, i: item.i, alt: item.alt });
  countView(P.favKey, item);
  $('#pFav').hidden = false;
  if (!$('#pSide').hidden && $('#pSide').dataset.mode === 'list') renderChannelList();
  if (!$('#pSide').hidden && $('#pSide').dataset.mode === 'quality') openQuality();
}
async function loadEpg(id) {
  try {
    const e = await api('/api/epg?id=' + id);
    if (P.stream !== id) return;
    const now = e.find(x => x.s * 1000 <= Date.now() && x.e * 1000 > Date.now());
    const next = e.find(x => x.s * 1000 > Date.now());
    const t = d => new Date(d * 1000).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
    $('#pSub').textContent = [now && `Nu: ${now.t}`, next && `${t(next.s)} ${next.t}`].filter(Boolean).join('  ·  ');
  } catch {}
}
function zap(d) {
  if (!P.live || P.ctx.length < 2) return;
  P.idx = (P.idx + d + P.ctx.length) % P.ctx.length;
  playLive(P.ctx[P.idx], P.ctx);
}
window.zap = zap;

const countView = (k, item) => k && fetch('/api/view', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ k, item }) }).catch(() => {});
function vodURL(o, start) {
  if (o.url) return { url: o.url, remux: false };
  // iPhone + mp4: rechtstreeks bij de aanbieder (sneller doorspoelen, geen omweg via de pc)
  if (IS_IOS && S.session?.direct && !o.viaPc && /^(mp4|m4v|mov)$/i.test(o.ext)) return { url: `${S.session.direct.replace('/__/', `/${o.kind}/`)}/${o.id}.${o.ext}`, remux: false };
  // "HQ"-versies zijn eigenlijk afspeellijsten: meteen als afspeellijst openen (anders eerst een fout en een omweg = traag)
  if ((o.hq ?? (o.item?.hq && o.id === o.item.id)) && o.kind === 'movie') return { url: `/play/hq/${o.kind}/${o.id}.${o.ext}/index.m3u8`, remux: false };
  const browserOk = /^(mp4|m4v|webm|mov|m3u8)$/i.test(o.ext) && !o.forceRemux;
  if (browserOk || !S.session?.ffmpeg || IS_IOS) return { url: `/play/${o.kind}/${o.id}.${o.ext}`, remux: false };
  return { url: `/play/remux/${o.kind}/${o.id}.${o.ext}?t=${Math.floor(start)}`, remux: true };
}
function playVod(o) {
  P.live = false; P.item = { id: o.id }; P.opts = o; P.tries = 0; P.lastPos = 0; P.emptyTries = 0; P.favKey = o.favKey; P.stages = null; P.sources = [];
  P.duration = o.duration || 0;
  playerEl.classList.remove('live');
  $('#pTitle').textContent = o.title;
  $('#pSub').textContent = o.sub || '';
  $('#pBadge').textContent = '';
  $('#pFav').classList.toggle('on', isFav(o.favKey));
  $('#pFav').hidden = !o.favKey;
  $('#pQuality').hidden = true;
  hideSheet(); const i = layers.indexOf(hideSheet); if (i >= 0) layers.splice(i, 1);
  openPlayer();
  countView(o.favKey, o.item);
  loadExtSubs(o);
  loadSegments(o);
  // iPhone + .mkv/.avi: de pc verpakt het (zonder kwaliteitsverlies) zodat Safari en AirPlay het afspelen
  if (IS_IOS && !o.url && !/^(mp4|m4v|mov|m3u8)$/i.test(o.ext) && S.session?.ffmpeg) o.url = `/play/fmp4v/${o.kind}/${o.id}.${o.ext}/index.m3u8`;
  if (IS_IOS && !o.url && !/^(mp4|m4v|mov|m3u8)$/i.test(o.ext)) {
    destroyEngines();
    const abs = location.origin + `/play/${o.kind}/${o.id}.${o.ext}`;
    showMsg('Open in VLC of Infuse', `Dit is een .${esc(o.ext)}-bestand; dat kan Safari op de iPhone niet afspelen. Met de gratis app VLC werkt het wel (ook AirPlay naar je tv).`,
      `<div class="hero-actions center"><a class="btn primary" href="vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(abs)}">Open in VLC</a><a class="btn glass" href="infuse://x-callback-url/play?url=${encodeURIComponent(abs)}">Infuse</a></div>`);
    return;
  }
  seekVod(o.start || 0, true);
  // "Op tv" gekozen: meteen de Chromecast-keuze (binnen de tik, anders staat Chrome het niet toe)
  if (castNext) { castNext = false; setTimeout(() => chromecast().then(ok => ok || castHelp()), 300); }
}
function seekVod(t, first) {
  const o = P.opts; if (!o) return;
  if (P.duration && curTime() > P.duration + 5) P.duration = 0; // opgegeven lengte klopt niet: niet op vertrouwen
  t = Math.max(0, P.duration ? Math.min(t, P.duration - 2) : t);
  const v = vodURL(o, t);
  if (!first && !P.remux && !v.remux) { video.currentTime = t; return; }
  // Omgezette film: ligt het doel al binnen (bijv. 10 s terug of iets vooruit)? Dan daar heen springen in plaats
  // van de omzetting opnieuw te starten (dat is meteen, zonder laden)
  if (!first && P.remux && v.remux) {
    const rel = t - P.offset, b = video.buffered;
    for (let i = 0; i < b.length; i++) if (rel >= b.start(i) && rel <= b.end(i) - 1) { video.currentTime = rel; return; }
  }
  P.remux = v.remux; P.offset = v.remux ? Math.floor(t) : 0;
  attach(v.url);
  if (v.remux) startSubs(o, P.offset); else stopSubs();
  // Omgezette films/terugkijken groeien tijdens het kijken; de iPhone zou dan bij het "einde" beginnen
  const growing = /\/play\/fmp4[av]\//.test(v.url);
  if (!v.remux && (t > 0 || growing)) video.addEventListener('loadedmetadata', () => { video.currentTime = t; }, { once: true });
}
const curTime = () => P.offset + (video.currentTime || 0);
// Waar je echt was (laatst gespeelde plek). Bij een fout of andere versie daar verder, niet bij 0 of het oude startpunt
const resumePos = () => (P.lastPos > 5 ? P.lastPos : 0) || P.opts?.start || curTime();
const totalTime = () => P.duration || (isFinite(video.duration) ? P.offset + video.duration : 0);

let lastSave = 0;
function saveProgress() {
  if (!P.opts || P.live || !P.opts.hist) return;
  if (P.duration && curTime() > P.duration + 5) P.duration = 0;
  if (!P.lastPos) return; // nog niets gespeeld: niets overschrijven
  const pos = curTime() > 5 ? curTime() : P.lastPos, dur = totalTime();
  if (pos < 5) return;
  saveHist({ ...P.opts.hist, pos, dur });
}

// Video-events
// Voorraad bij films en series (2026-12-12): de aanbieder levert vaak maar net zo snel als de film nodig heeft.
// Dan haperde de speler om de paar seconden. Nu: raakt het op, dan even wachten tot er een flinke voorraad klaarstaat
// (eerst 20 s, daarna 40 s) en pas dan verder. Liever één keer kort laden dan steeds opnieuw.
const ahead = () => { const b = video.buffered, t = video.currentTime; for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) > t) return b.end(i) - t; return 0; };
let bufHold = null;
function holdForBuffer() {
  // Net gestart of net doorgespoeld (nog niet gespeeld met dit adres)? Dan niet: dat laden is gewoon het begin
  if (P.live || P.hls || IS_APP || bufHold || video.paused || playerEl.hidden || P.playedSrc !== P.src) return;
  P.holds = (P.holds || 0) + 1;
  const need = P.holds === 1 ? 20 : 40, src = P.src, t0 = Date.now();
  let best = 0, grewAt = Date.now();
  bufHold = setInterval(() => {
    const left = (totalTime() || 0) - (P.offset + video.currentTime), a = ahead();
    if (a > best + 0.2) { best = a; grewAt = Date.now(); }
    // Klaar met wachten: genoeg voorraad, bijna het einde, de browser laadt niet verder tijdens pauze (dan gewoon
    // spelen, anders bleef hij tot 90 s stilstaan), of na 90 s toch maar proberen
    if (P.src !== src || playerEl.hidden || a >= Math.min(need, Math.max(1, left - 2)) || (a >= 2 && Date.now() - grewAt > 2500) || Date.now() - grewAt > 8000 || Date.now() - t0 > 90e3) {
      clearInterval(bufHold); bufHold = null; P.bufPaused = false;
      if (P.src === src && !playerEl.hidden && video.paused && !P.userPaused) video.play().catch(() => {});
      if (P.src === src) setLoading(false);
    }
  }, 400);
  P.bufPaused = true; P.userPaused = false; video.pause(); setLoading(true);
}
video.addEventListener('waiting', () => { setLoading(true); if (P.live && P.ts && video.currentTime > 0.5) { if (P.lc) { P.lc.F = Math.min(LIVE_MAX - 1, Math.max(P.lc.F, P.lc.G) + 1); P.lc.G = Math.max(P.lc.G, P.lc.F + 1); P.lc.changed = Date.now(); } liveGate(P.ts); } if (video.currentTime > 0.5 || P.offset) holdForBuffer(); });
video.addEventListener('playing', () => { P.playedSrc = P.src; setLoading(false); playerEl.classList.remove('paused'); P.tries = 0; startStats(); });
video.addEventListener('canplay', () => setLoading(false));
video.addEventListener('pause', () => { if (P.bufPaused) return setLoading(true); P.userPaused = true; P.pausedAt = Date.now(); playerEl.classList.add('paused'); poke(); });
video.addEventListener('play', () => {
  P.userPaused = false; playerEl.classList.remove('paused');
  // Live na een pauze: meteen weer zo live mogelijk (naar het nieuwste stuk dat al binnen is, geen nieuwe verbinding)
  const was = P.pausedAt; P.pausedAt = 0;
  if (!P.live || !was || Date.now() - was < 1500) return;
  const sync = P.hls?.liveSyncPosition, b = video.buffered;
  const edge = Number.isFinite(sync) && sync > 0 ? sync : b.length ? b.end(b.length - 1) - liveGoal() : 0; // met voorraad, anders direct weer haperen
  if (edge - video.currentTime > 1.5) video.currentTime = edge;
});
video.addEventListener('error', () => {
  if (P.hls || P.ts || playerEl.hidden || !video.getAttribute('src')) return;
  if (P.live && P.tries++ < 1) { setTimeout(() => attach(P.src), 800); return; }
  // Rechtstreeks lukte niet? Dan via de pc
  if (!P.live && P.opts && /^https?:/.test(P.src || '') && !P.opts.viaPc) { P.opts.viaPc = true; seekVod(resumePos(), true); return; }
  if (!P.live && P.opts && !P.opts.url && !P.remux && S.session?.ffmpeg && !IS_IOS) { P.remux = true; P.offset = Math.floor(resumePos()); attach(`/play/remux/${P.opts.kind}/${P.opts.id}.${P.opts.ext}?t=${P.offset}`); return; }
  fallback();
});
video.addEventListener('ended', () => { saveProgress(); hideNextUp(); if (P.opts?.next) P.opts.next(); });

// ---- Series: "Intro overslaan" in het begin, en aan het eind de volgende aflevering met aftellen ----
// De precieze tijden van recap, intro en aftiteling komen per aflevering uit /api/segments (TheIntroDB + IntroDB).
// Geen tijden bekend = geen knop. De knop staat er 10 s (speeltijd) en gaat dan weg als je er niet op tikt.
const SKIP_SHOW = 10, CREDITS_WAIT = 10;
async function loadSegments(o) {
  const si = o.subInfo;
  if (o.kind !== 'series' || !si) return;
  const q = new URLSearchParams({ name: si.name || '', year: si.year || '', tmdb: si.tmdb || '', s: si.s || '', e: si.e || '' });
  try { const sg = await api('/api/segments?' + q); if (P.opts === o) { o.segs = sg || {}; o.skipW = skipWindows(o.segs); } } catch {}
}
// Recap direct gevolgd door de intro (hooguit 8 s ertussen): één sprong over allebei
function skipWindows(sg) {
  const r = sg.recap, i = sg.intro, w = [];
  if (r && i && i[0] >= r[0] && i[0] - r[1] <= 8) w.push({ s: r[0], e: i[1], l: 'Intro overslaan' });
  else { if (r) w.push({ s: r[0], e: r[1], l: 'Recap overslaan' }); if (i) w.push({ s: i[0], e: i[1], l: 'Intro overslaan' }); }
  return w;
}
function seriesExtras() {
  const o = P.opts;
  if (!o || P.live || playerEl.hidden) return hideNextUp(), toggleIntro(null);
  const c = curTime(), d = totalTime();
  // Terug gespoeld tot vóór een stuk: dan mag de knop daar opnieuw komen
  for (const x of o.skipW || []) if (c < x.s - 1) { x.at = null; x.done = false; }
  const w = (o.skipW || []).find(x => !x.done && c >= x.s - 0.5 && c < x.e - 1 && (!d || x.e < d));
  if (w && w.at == null) w.at = c;
  toggleIntro(w && c - w.at <= SKIP_SHOW && c >= w.at - 1 ? w : null);
  // Aftiteling bekend (en geen extra scène erna): bij de aftiteling 10 s aftellen, dan de volgende aflevering
  const cr = o.segs?.credits, useCr = cr && !o.segs.post && d && d - cr >= 5 && d - cr <= 420;
  if (o.next && !o.nextCancelled && useCr && c >= cr) {
    const left = Math.ceil(cr + CREDITS_WAIT - c);
    if (left <= 0) { if (!o.autoNext) { o.autoNext = true; const n = o.next; hideNextUp(); saveProgress(); n(); } return; }
    showNextUp(left);
  } else if (o.next && !useCr && d > 60 && d - c <= 15 && !o.nextCancelled) showNextUp(Math.max(0, Math.ceil(d - c)));
  else hideNextUp();
}
function toggleIntro(w) {
  let b = $('#pIntro');
  if (!b && w) {
    b = document.createElement('button'); b.id = 'pIntro'; b.className = 'skip-btn';
    b.onclick = e => { e.stopPropagation(); const x = b._w; if (!x) return; x.done = true; toggleIntro(null); seekVod(x.e + 0.3); };
    playerEl.appendChild(b);
  }
  if (!b) return;
  b._w = w; b.hidden = !w;
  if (w && b.textContent !== w.l) b.textContent = w.l;
}
function showNextUp(sec) {
  let c = $('#pNext2');
  if (!c) {
    c = document.createElement('div'); c.id = 'pNext2'; c.className = 'next-up';
    c.innerHTML = `<button class="next-go">${PLAY_ICON}<span></span></button><button class="next-no" title="Annuleren"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
    $('.next-go', c).onclick = e => { e.stopPropagation(); const n = P.opts?.next; hideNextUp(); saveProgress(); n && n(); };
    $('.next-no', c).onclick = e => { e.stopPropagation(); if (P.opts) P.opts.nextCancelled = true; hideNextUp(); };
    playerEl.appendChild(c);
  }
  $('.next-go span', c).textContent = `Volgende aflevering${P.opts?.nextLabel ? ' · ' + P.opts.nextLabel : ''} (${sec})`;
  c.hidden = false;
}
function hideNextUp() { const c = $('#pNext2'); if (c) c.hidden = true; }
video.addEventListener('timeupdate', seriesExtras);
let seeking = false;
video.addEventListener('timeupdate', () => {
  if (P.live) return;
  const c = curTime(), d = totalTime();
  $('#pCur').textContent = fmtTime(c); $('#pDur').textContent = fmtTime(d);
  if (!video.seeking && video.currentTime > 0.5 && c > 1) P.lastPos = c;
  if (!seeking && skipT == null && d) { seek.value = Math.round(c / d * 1000); setBar(c / d); }
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); saveProgress(); }
});

// Hapert de stream? Dan automatisch herstellen
let stall = { t: -1, n: 0 };
setInterval(() => {
  if (playerEl.hidden || video.paused || !P.live || !$('#pMsg').hidden) { stall.n = 0; return; }
  if (video.currentTime === stall.t) stall.n++; else { stall.n = 0; stall.t = video.currentTime; }
  if (stall.n === 3 && P.hls) { P.hls.startLoad(); }
  if (stall.n >= 6) {
    // Tweede keer vastgelopen binnen anderhalve minuut? Dan is deze bron niet goed: meteen de volgende bron
    stall.n = 0;
    const again = Date.now() - (P.lastStall || 0) < 90000;
    P.lastStall = Date.now();
    if (again && P.srcIdx < P.sources.length - 1) switchSource(P.srcIdx + 1, true); else startStage();
  }
}, 1000);

// Beeldkwaliteit + echte fps meten
let statTimer = null, fps = 0;
function startStats() {
  cancelStats();
  if (!video.getVideoPlaybackQuality) { updateBadge(); return; }
  let last = video.getVideoPlaybackQuality().totalVideoFrames, t = performance.now();
  statTimer = setInterval(() => {
    const now = performance.now(), total = video.getVideoPlaybackQuality().totalVideoFrames;
    if (!video.paused && total > last) { fps = Math.round((total - last) * 1000 / (now - t) / 5) * 5 || Math.round((total - last) * 1000 / (now - t)); }
    last = total; t = now; updateBadge();
  }, 2000);
  updateBadge();
}
let speed = null;
function cancelStats() { clearInterval(statTimer); statTimer = null; fps = 0; speed = null; }
function updateBadge() {
  const h = video.videoHeight, w = video.videoWidth; if (!h) return;
  const label = w >= 3800 || h >= 2100 ? '4K' : w >= 2500 || h >= 1400 ? '1440p' : w >= 1900 || h >= 1000 ? '1080p' : w >= 1260 || h >= 700 ? '720p' : h + 'p';
  $('#pBadge').textContent = label + (fps ? ` · ${fps} fps` : '');
}

// Bediening
function togglePlay() { if (video.paused) { video.play().catch(() => {}); flash('play'); } else { video.pause(); flash('pause'); } }
$('#pPlay').onclick = togglePlay;
$('#pBack').onclick = () => closeTop();
$('#pPrev').onclick = () => zap(-1);
$('#pNext').onclick = () => zap(1);
$('#pFav').onclick = () => P.favKey && toggleFav(P.favKey);
$('#pFull').onclick = toggleFull;
$('#pPip').onclick = async () => {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else if (video.requestPictureInPicture) await video.requestPictureInPicture();
    else video.webkitSetPresentationMode?.('picture-in-picture');
  } catch { toast('Beeld-in-beeld werkt hier niet'); }
};
function toggleFull() {
  if (document.fullscreenElement) return document.exitFullscreen();
  if (playerEl.requestFullscreen) playerEl.requestFullscreen().catch(() => {});
  else video.webkitEnterFullscreen?.();
}
// Klikken in beeld (pc), zoals YouTube: 1 klik = pauze, dubbelklik links/rechts = 10 s terug/vooruit
// (blijf klikken = telkens 10 s verder), dubbelklik in het midden = volledig scherm
let clickT = 0, lastPtr = 'mouse';
// Alleen echte muisklikken: een tik op een touchscreen (telefoon, tablet) opent de bediening en pauzeert NIET
addEventListener('pointerdown', e => { lastPtr = e.pointerType || 'mouse'; }, { capture: true, passive: true });
addEventListener('touchstart', () => { lastPtr = 'touch'; }, { capture: true, passive: true });
playerEl.addEventListener('click', e => {
  if (IS_APP || lastPtr !== 'mouse' || (e.pointerType && e.pointerType !== 'mouse') || !matchMedia('(hover: hover)').matches || e.target.closest('button, a, input, .p-top, .p-bottom, .p-side, .p-msg, .next-up, .skip-btn, .keys-pop, .audio-cover')) return;
  const r = playerEl.getBoundingClientRect(), x = (e.clientX - r.left) / r.width;
  const side = P.live ? 0 : x < 0.3 ? -1 : x > 0.7 ? 1 : 0;
  if (side) {
    clearTimeout(clickT);
    if (e.detail >= 2) { flashSide(side); skipBy(side * 10); return; }
    clickT = setTimeout(togglePlay, 260); // wachten: misschien komt er nog een klik
    return;
  }
  if (e.detail === 2) { togglePlay(); toggleFull(); return; } // eerste klik zette al op pauze: terugdraaien
  if (e.detail === 1) togglePlay();
});
function flashSide(side) {
  const f = $('#pFlash'); if (!f) return;
  f.classList.toggle('at-l', side < 0); f.classList.toggle('at-r', side > 0);
  clearTimeout(flashSide.t); flashSide.t = setTimeout(() => f.classList.remove('at-l', 'at-r'), 700);
}

// ---- Alleen geluid (live tv): beeld uit, geluid speelt door. Fijn voor radio of het nieuws op de achtergrond ----
// Blijft aan als je zapt; uit zodra je de speler sluit. Bij hls kiest hij dan de lichtste versie (minder data).
function setAudioOnly(on) {
  P.audioOnly = !!on && !!P.live;
  playerEl.classList.toggle('audio-only', P.audioOnly);
  $('#pAudio')?.classList.toggle('on', P.audioOnly);
  let c = $('#pAudioCover');
  if (P.audioOnly) {
    if (!c) {
      c = document.createElement('div'); c.id = 'pAudioCover'; c.className = 'audio-cover';
      playerEl.insertBefore(c, $('#pUi'));
    }
    const it = P.item || {};
    if (c.dataset.id !== String(it.id)) {
      c.dataset.id = it.id;
      c.innerHTML = `${it.i ? `<img src="${esc(it.i)}" alt="" onerror="this.remove()">` : ''}<b>${esc(tidyName(it.n || ''))}</b>
        <div class="ac-bars"><i></i><i></i><i></i><i></i><i></i></div><span>Alleen geluid</span>`;
    }
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  } else c?.remove();
  if (P.hls && P.hls.levels?.length > 1) P.hls.autoLevelCapping = P.audioOnly ? 0 : -1;
  updateMediaInfo();
}
$('#pAudio')?.addEventListener('click', e => { e.stopPropagation(); setAudioOnly(!P.audioOnly); toast(P.audioOnly ? 'Alleen geluid' : 'Beeld weer aan'); });
video.addEventListener('playing', () => { if (P.audioOnly) setAudioOnly(true); else updateMediaInfo(); });

// Naam en logo in het Windows-mediavenster (volumetoetsen / taakbalk), ook met alleen geluid
function updateMediaInfo() {
  if (!('mediaSession' in navigator) || playerEl.hidden) return;
  try {
    const it = P.item || {}, title = P.live ? tidyName(it.n || '') : (P.opts?.title || '');
    const art = P.live ? it.i : null;
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist: P.live ? (P.audioOnly ? 'Live, alleen geluid' : 'Live tv') : (P.opts?.sub || ''), artwork: art ? [{ src: new URL(art, location.href).href }] : [] });
  } catch {}
}

// ---- Zwevend venster: klik je de app weg (ander venster, minimaliseren) terwijl er iets speelt,
// dan blijft het beeld klein in een hoek van je scherm (beeld-in-beeld). Terug in de app: venster weer weg.
let autoPip = false;
const pipWanted = () => !playerEl.hidden && !video.paused && !P.audioOnly && video.readyState >= 2 && !document.pictureInPictureElement && store.get('autoPip', true) && !IS_IOS && !S.session?.app;
async function enterAutoPip() {
  if (!pipWanted() || !video.requestPictureInPicture) return;
  try { await video.requestPictureInPicture(); autoPip = true; } catch {}
}
try { navigator.mediaSession?.setActionHandler('enterpictureinpicture', enterAutoPip); } catch {}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) enterAutoPip();
  else if (autoPip && document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
});
window.addEventListener('blur', () => setTimeout(() => { if (!document.hasFocus()) enterAutoPip(); }, 150));
window.addEventListener('focus', () => { if (autoPip && document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {}); });
video.addEventListener('leavepictureinpicture', () => { autoPip = false; });

// ---- Tijdbalk zoals Netflix: voorbeeldbeeldje boven de balk tijdens het schuiven of erover bewegen ----
// Beeldjes maakt de pc (alleen het dichtstbijzijnde sleutelbeeld, 320 breed), per 10 seconden en één tegelijk:
// de film zelf blijft gewoon doorlopen. Wat al eens gemaakt is, staat meteen in beeld.
const seek = $('#pSeek'), bar = $('#pBar'), pv = $('#pPreview'), pvImg = $('#pPreview img'), pvTime = $('#pPreview .pv-time');
const pv$ = { want: null, busy: false, fails: 0, timer: 0, done: new Set(), film: '' };
const filmKey = () => P.opts ? `${P.opts.kind}/${P.opts.id}.${P.opts.ext}` : '';
const thumbsOn = () => !P.live && P.opts && !P.opts.url && /^(movie|series)$/.test(P.opts.kind) && S.session?.ffmpeg && !S.session?.app && pv$.fails < 3;
const thumbURL = t => `/play/thumb/${filmKey()}?t=${t}`;
function setBar(f) { seek.style.setProperty('--val', (f * 100).toFixed(2) + '%'); }
function showPreview(f) {
  const d = totalTime(); if (!d || P.live) return hidePreview();
  f = Math.min(1, Math.max(0, f));
  const t = f * d, w = bar.clientWidth, on = thumbsOn();
  pv.hidden = false;
  pv.classList.toggle('noimg', !on);
  const half = (pv.offsetWidth || (on ? 244 : 80)) / 2;
  pv.style.transform = `translateX(${Math.min(w - half, Math.max(half, f * w)) - half}px)`;
  pvTime.textContent = fmtTime(t);
  if (!on) return;
  if (pv$.film !== filmKey()) { pv$.film = filmKey(); pv$.done.clear(); pvImg.removeAttribute('src'); }
  const tt = Math.round(t / 10) * 10;
  pv$.want = tt;
  if (pv$.done.has(tt)) { pvImg.src = thumbURL(tt); pv.classList.remove('loading'); return; }
  pv.classList.add('loading');
  clearTimeout(pv$.timer); pv$.timer = setTimeout(loadThumb, 70);
}
function loadThumb() {
  if (pv$.busy || pv$.want == null || pv.hidden) return;
  const t = pv$.want, film = filmKey(), u = thumbURL(t), im = new Image();
  pv$.busy = true;
  im.onload = () => { pv$.busy = false; pv$.fails = 0; if (film !== filmKey()) return; pv$.done.add(t); if (pv$.want === t) { pvImg.src = u; pv.classList.remove('loading'); } else loadThumb(); };
  im.onerror = () => { pv$.busy = false; pv$.fails++; if (pv$.want !== t) loadThumb(); else if (!thumbsOn()) pv.classList.add('noimg'); };
  im.src = u;
}
function hidePreview() { pv.hidden = true; pv$.want = null; }
const barFrac = x => { const r = seek.getBoundingClientRect(); return r.width ? (x - r.left) / r.width : 0; };
bar.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' && !seeking) showPreview(barFrac(e.clientX)); }, { passive: true });
bar.addEventListener('pointerleave', () => { if (!seeking) hidePreview(); });
seek.addEventListener('input', () => {
  seeking = true; bar.classList.add('drag');
  const f = seek.value / 1000;
  setBar(f); showPreview(f);
  $('#pCur').textContent = fmtTime(f * totalTime()); poke();
});
seek.addEventListener('change', () => {
  seeking = false; bar.classList.remove('drag');
  if (!bar.matches(':hover')) hidePreview();
  seekVod(seek.value / 1000 * totalTime());
});
// Hoeveel er al binnen is (lichtere strook achter het gekleurde deel)
video.addEventListener('progress', () => {
  const d = totalTime(); if (!d || P.live) return;
  const b = video.buffered; let end = 0;
  for (let i = 0; i < b.length; i++) if (b.start(i) <= video.currentTime + 1 && b.end(i) > end) end = b.end(i);
  seek.style.setProperty('--buf', Math.min(100, (P.offset + end) / d * 100).toFixed(2) + '%');
});
// Kort een groot teken in het midden (pauze/afspelen/10 s), zoals Netflix
const FLASH = { play: '<svg viewBox="0 0 24 24"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>', pause: '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>' };
function flash(what) {
  const f = $('#pFlash'); if (!f) return;
  f.innerHTML = FLASH[what] || esc(what);
  f.classList.remove('show'); void f.offsetWidth; f.classList.add('show');
}
// Snel achter elkaar op +10 tikken: telt op vanaf het doel, en pas na een korte pauze echt springen
// (bij omgezette films is elke sprong een nieuwe start; zo blijft het vlot)
let skipT = null, skipTimer = 0;
function skipBy(d) {
  if (P.live || !P.opts) return;
  const tot = totalTime();
  skipT = Math.max(0, Math.min((skipT ?? curTime()) + d, tot ? tot - 2 : Infinity));
  if (tot) { seek.value = Math.round(skipT / tot * 1000); setBar(skipT / tot); }
  $('#pCur').textContent = fmtTime(skipT);
  flash(d > 0 ? '+10' : '-10'); poke();
  clearTimeout(skipTimer);
  skipTimer = setTimeout(() => { const t = skipT; skipT = null; seekVod(t); }, P.remux ? 450 : 120);
}
$('#pRew').onclick = e => { e.stopPropagation(); skipBy(-10); };
$('#pFwd').onclick = e => { e.stopPropagation(); skipBy(10); };

// Zenderlijst / bron in zijpaneel
$('#pList').onclick = () => { const s = $('#pSide'); if (!s.hidden && s.dataset.mode === 'list') { s.hidden = true; return; } renderChannelList(); };
$('#pQuality').onclick = () => openQuality();
$('#pSideClose').onclick = () => $('#pSide').hidden = true;
function renderChannelList() {
  const s = $('#pSide'); s.hidden = false; s.dataset.mode = 'list';
  $('#pSideTitle').textContent = 'Zenders';
  if (!P.live) { s.hidden = true; return; }
  $('#pSideList').innerHTML = P.ctx.slice(0, 600).map((c, i) => `<button class="ch ${i === P.idx ? 'active' : ''}" data-i="${i}"><span class="logo">${c.i ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(c.i)}" alt="">` : ''}</span><span class="t"><div>${esc(tidyName(c.n))}</div></span></button>`).join('');
  $$('#pSideList .ch').forEach(b => b.onclick = () => { P.idx = +b.dataset.i; playLive(P.ctx[P.idx], P.ctx); });
  $('#pSideList .ch.active')?.scrollIntoView({ block: 'center' });
}
function openQuality() {
  const s = $('#pSide'); s.hidden = false; s.dataset.mode = 'quality';
  $('#pSideTitle').textContent = 'Bron';
  $('#pSideList').innerHTML = P.sources.map((id, i) => `<button class="ch ${i === P.srcIdx ? 'active' : ''}" data-i="${i}"><span class="logo"><b>${i + 1}</b></span><span class="t"><div>Bron ${i + 1}${i === 0 ? ' · beste' : ''}</div><small>${i === 0 ? 'Hoogste beeldkwaliteit' : 'Reserve, als de eerste hapert'}</small></span></button>`).join('') +
    `<div class="tip">De app kiest zelf de beste versie en schakelt automatisch over als een bron niet werkt.</div>`;
  $$('#pSideList .ch').forEach(b => b.onclick = () => { switchSource(+b.dataset.i); openQuality(); });
}

// Naar tv sturen: AirPlay (iPhone/Mac), Chromecast (Android/Chrome), anders uitleg
// ---- Chromecast vanaf de pc (Chrome): de tv haalt het beeld via de pc op, in een vorm die elke Chromecast kan ----
let castLoaded = null;
function loadCast() {
  if (castLoaded) return castLoaded;
  castLoaded = new Promise((res, rej) => {
    window.__onGCastApiAvailable = ok => ok ? res() : rej(new Error('geen cast'));
    const s = document.createElement('script');
    s.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    s.onerror = () => rej(new Error('niet geladen'));
    document.head.appendChild(s);
    setTimeout(() => rej(new Error('traag')), 8000);
  }).then(() => {
    cast.framework.CastContext.getInstance().setOptions({ receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: chrome.auth?.AutoJoinPolicy?.ORIGIN_SCOPED || 'origin_scoped' });
  }).catch(e => { castLoaded = null; throw e; });
  return castLoaded;
}
function castMedia() {
  const lan = S.session?.lan; if (!lan) return null;
  const pos = P.live ? 0 : curTime();
  if (P.live) return { url: `${lan}/play/fmp4/w/${P.stream}/index.m3u8`, type: 'application/x-mpegurl', fmp4: true, live: true, pos };
  const o = P.opts; if (!o) return null;
  if (o.kind === 'archive') return { url: lan + o.url.replace(/\?.*$/, '') + '?w=1', type: 'application/x-mpegurl', fmp4: /fmp4a/.test(o.url), pos };
  if (o.hq ?? o.item?.hq) return { url: `${lan}/play/hq/${o.kind}/${o.id}.${o.ext}/index.m3u8`, type: 'application/x-mpegurl', fmp4: false, pos };
  if (/^(mp4|m4v)$/i.test(o.ext) && S.session.direct) return { url: `${S.session.direct.replace('/__/', `/${o.kind}/`)}/${o.id}.${o.ext}`, type: 'video/mp4', pos };
  return { url: `${lan}/play/fmp4v/${o.kind}/${o.id}.${o.ext}/index.m3u8?w=1`, type: 'application/x-mpegurl', fmp4: true, pos };
}
async function chromecast() {
  const m = castMedia(); if (!m) return false;
  try { await loadCast(); } catch { return false; }
  const ctx = cast.framework.CastContext.getInstance();
  try { if (!ctx.getCurrentSession()) await ctx.requestSession(); } catch { return true; } // venster weggeklikt
  const session = ctx.getCurrentSession(); if (!session) return true;
  const info = new chrome.cast.media.MediaInfo(m.url, m.type);
  info.streamType = m.live ? chrome.cast.media.StreamType.LIVE : chrome.cast.media.StreamType.BUFFERED;
  if (m.type.includes('mpegurl')) {
    info.hlsSegmentFormat = m.fmp4 ? chrome.cast.media.HlsSegmentFormat.FMP4 : chrome.cast.media.HlsSegmentFormat.TS;
    info.hlsVideoSegmentFormat = m.fmp4 ? chrome.cast.media.HlsVideoSegmentFormat.FMP4 : chrome.cast.media.HlsVideoSegmentFormat.MPEG2_TS;
  }
  info.metadata = new chrome.cast.media.GenericMediaMetadata();
  info.metadata.title = $('#pTitle').textContent;
  const req = new chrome.cast.media.LoadRequest(info);
  req.currentTime = m.pos || 0; req.autoplay = true;
  // Eigen beeld stoppen: de aanbieder staat maar 2 verbindingen toe, de tv heeft er nu een nodig
  destroyEngines(); P.token = (P.token || 0) + 1; P.casting = true;
  try { await session.loadMedia(req); }
  catch { showMsg('Casten lukt niet', 'De tv kon dit niet afspelen. Probeer een andere bron of zender.'); return true; }
  showMsg('Speelt af op je tv', `Op ${esc(session.getCastDevice().friendlyName || 'je Chromecast')}.`,
    `<div class="hero-actions center"><button class="btn primary" id="castStop">Stoppen met casten</button></div>`);
  $('#castStop').onclick = () => { session.endSession(true); P.casting = false; hideMsg(); closeTop(); };
  return true;
}

$('#pCast').onclick = async () => {
  if (video.webkitShowPlaybackTargetPicker) { video.webkitShowPlaybackTargetPicker(); return; }
  // Chrome op de pc: echte Chromecast-knop
  if (window.chrome && !/Edg\//.test(navigator.userAgent) && !TOUCH && S.session?.lan && await chromecast()) return;
  if (video.remote && video.remote.state !== 'connected') {
    if (P.hls && video.canPlayType('application/vnd.apple.mpegurl')) {
      const src = P.live && S.session?.ffmpeg ? `/play/fmp4/c/${P.stream}/index.m3u8` : P.src;
      P.hls.destroy(); P.hls = null; P.src = src; video.src = mediaURL(src); video.play().catch(() => {});
    }
    if (!P.hls && !P.ts && !P.remux) { video.remote.prompt().catch(() => castHelp()); return; }
  }
  castHelp();
};
function castHelp() {
  const lan = S.session?.lan;
  $('#pSide').hidden = false; $('#pSide').dataset.mode = 'cast';
  $('#pSideTitle').textContent = 'Naar je tv';
  $('#pSideList').innerHTML = `<div class="tips">
    <div class="tip"><b>Chromecast / Google TV</b><br>Chrome: menu <b>⋮</b> → <b>Casten, opslaan en delen</b> → <b>Casten…</b><br>Edge: menu <b>···</b> → <b>Meer hulpmiddelen</b> → <b>Media casten naar apparaat</b>.</div>
    <div class="tip"><b>Smart-tv met Miracast</b><br>Druk op <b>Windows + K</b> en kies je tv.</div>
    <div class="tip"><b>iPhone → Apple TV / AirPlay-tv</b><br>Open de app op je iPhone en tik op deze knop.</div>
    ${lan ? `<div class="tip"><b>Direct op de tv</b> (beste beeld)<br>Open in de browser van je smart-tv: <code>${esc(lan)}</code></div>` : ''}
  </div>`;
}

// Bediening verbergen na 3 seconden niks doen
let idleTimer;
function poke() {
  playerEl.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!video.paused && $('#pSide').hidden && $('#pMsg').hidden) playerEl.classList.add('idle'); }, 3000);
}
['mousemove', 'touchstart', 'keydown'].forEach(t => playerEl.addEventListener(t, poke, { passive: true }));

// Toetsenbord (pc)
const KEYS_HELP = [['Spatie / K', 'Pauze of verder'], ['← →', '10 s terug of vooruit'], ['J / L', '10 s terug of vooruit'], ['↑ ↓', 'Volume (film) of zender (live)'],
  ['F', 'Volledig scherm'], ['A', 'Alleen geluid (live)'], ['Dubbelklik links/rechts', '10 s terug of vooruit'], ['M', 'Geluid uit of aan'], ['S', 'Intro overslaan'], ['N', 'Volgende aflevering'], ['C', 'Ondertiteling wisselen'],
  ['0 t/m 9', 'Naar 0% t/m 90% van de film'], ['Esc', 'Terug'], ['?', 'Deze lijst']];
function showKeys() {
  let k = $('#pKeys');
  if (k) { k.remove(); return; }
  k = document.createElement('div'); k.id = 'pKeys'; k.className = 'keys-pop';
  k.innerHTML = '<h4>Sneltoetsen</h4><ul>' + KEYS_HELP.map(([a, b]) => `<li><kbd>${a}</kbd><span>${b}</span></li>`).join('') + '</ul>';
  k.onclick = () => k.remove();
  playerEl.appendChild(k);
}
function setVol(d) {
  video.muted = false;
  video.volume = Math.max(0, Math.min(1, Math.round((video.volume + d) * 20) / 20));
  toast('Volume ' + Math.round(video.volume * 100) + '%');
}
document.addEventListener('keydown', e => {
  if (e.target.matches('input, textarea, select, [contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!playerEl.hidden) {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const vod = !P.live;
    if (k === ' ' || k === 'k') { e.preventDefault(); togglePlay(); }
    else if (k === 'f') toggleFull();
    else if (k === 'm') { video.muted = !video.muted; toast(video.muted ? 'Geluid uit' : 'Geluid aan'); }
    else if (k === '?' || k === 'h') showKeys();
    else if (k === 'Escape') { if ($('#pKeys')) $('#pKeys').remove(); else if (!$('#pSide').hidden) $('#pSide').hidden = true; else if (!document.fullscreenElement) closeTop(); }
    else if (P.live && (k === 'ArrowUp' || k === 'PageUp')) { e.preventDefault(); zap(-1); }
    else if (P.live && (k === 'ArrowDown' || k === 'PageDown')) { e.preventDefault(); zap(1); }
    else if (vod && k === 'ArrowUp') { e.preventDefault(); setVol(0.1); }
    else if (vod && k === 'ArrowDown') { e.preventDefault(); setVol(-0.1); }
    else if (vod && (k === 'ArrowRight' || k === 'l')) { e.preventDefault(); skipBy(10); }
    else if (vod && (k === 'ArrowLeft' || k === 'j')) { e.preventDefault(); skipBy(-10); }
    else if (vod && k === 's') {
      // Intro/recap-knop in beeld (of het stuk loopt nog)? Daaroverheen springen
      const c = curTime(), w = $('#pIntro')?._w || (P.opts?.skipW || []).find(x => c >= x.s - 0.5 && c < x.e - 1);
      if (w) { w.done = true; toggleIntro(null); seekVod(w.e + 0.3); }
      else toast('Geen intro om over te slaan');
    }
    else if (vod && k === 'n') {
      const n = P.opts?.next;
      if (n) { hideNextUp(); saveProgress(); n(); } else toast('Geen volgende aflevering');
    }
    else if (P.live && k === 'a') $('#pAudio')?.click();
    else if (vod && k === 'c') { e.preventDefault(); $('#pSubs')?.click(); }
    else if (vod && /^[0-9]$/.test(k) && totalTime()) seekVod(totalTime() * Number(k) / 10);
    return;
  }
  if (e.key === 'Escape' && layers.length) closeTop();
  if (e.key === '/') { e.preventDefault(); setTab('search'); }
});

// ================= Profiel & delen =================
let qrP = null;
const loadQR = () => qrP ||= loadScript('https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js');
$('#accountBtn').onclick = async () => {
  const u = S.session?.user || {};
  const exp = u.exp_date ? new Date(u.exp_date * 1000).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' }) : '—';
  const lan = S.session?.lan;
  // Instellingen: overzichtelijk in vakken (zoals op de iPhone): eerst wat je het vaakst nodig hebt
  const pc = !(S.session?.app || matchMedia('(max-width: 760px)').matches);
  showSheet(`<div class="account settings">
    <div class="acc-head">${avatarHTML(S.profile, 'lg')}<div><h2>${esc(S.profile.name)}</h2><button class="link" id="switchProfile">Wissel van profiel</button></div></div>

    <div class="set-sec"><h3>Accounts</h3>
      <div class="set-card">
        <div id="accList"><div class="acc-row"><div class="acc-main"><div><b>${esc(S.session?.username || '')}</b></div><small>${esc(u.status || '')}${u.exp_date ? ' · geldig tot ' + esc(exp) : ''}</small></div></div></div>
        <button class="set-row add" id="accAddBtn"><span class="set-ic">+</span><span>Account toevoegen</span></button>
        <form class="acc-add" id="accAdd" hidden autocomplete="off">
          <input name="paste" class="paste-field" placeholder="Plak hier je link of inloggegevens (vult alles in)" autocomplete="off" autocapitalize="off" spellcheck="false">
          <input name="name" placeholder="Naam (bijv. Set 2), mag leeg" maxlength="30">
          <input name="server" placeholder="Server (leeg = dezelfde)" autocapitalize="off" spellcheck="false">
          <input name="username" placeholder="Gebruikersnaam" required autocapitalize="off" spellcheck="false">
          <input name="password" placeholder="Wachtwoord" required type="password">
          <div class="acc-add-row"><button class="btn primary" type="submit">Toevoegen</button><span class="muted small" id="accAddMsg"></span></div>
        </form>
      </div>
    </div>

    <div class="set-sec"><h3>Weergave</h3>
      <div class="set-card pad glass-set"><div class="glass-head"><b>Liquid glass</b><span id="glassVal">${store.get('glass', 70)}%</span></div><input type="range" id="glassRange" class="glass-range" min="0" max="100" step="5" value="${store.get('glass', 70)}"></div>
      <div class="set-card pad"><div class="seg theme-seg">${[['auto', 'Automatisch'], ['light', 'Licht'], ['dark', 'Donker']].map(([k, l]) => `<button data-theme-pick="${k}" class="${store.get('theme', 'auto') === k ? 'active' : ''}">${l}</button>`).join('')}</div></div>
    </div>

    <div class="set-sec"><h3>Lijsten</h3>
      <div class="set-card">
        <div class="set-row"><span class="hdot" id="hDot"></span><span class="set-txt"><b>Verbinding</b><small id="hTxt">Controleren…</small></span></div>
        <div class="set-row"><span class="set-txt"><b>Lijsten verversen</b></span><button class="btn glass sm" id="reloadAll">Verversen</button></div>
      </div>
    </div>

    <div class="set-sec"><h3>Geleerd van blokkades</h3>
      <div class="set-card" id="learnList"><div class="set-row"><span class="set-txt"><small>Laden…</small></span></div></div>
    </div>

    ${pc ? `<div class="set-sec"><h3>Meer</h3>
      <div class="set-card">
        <details class="set-more"><summary class="set-row"><span class="set-txt"><b>Op je telefoon kijken</b></span><span class="chev"></span></summary>
          <div class="set-body">${lan ? `<div class="qr-row"><div class="qr" id="qr"></div><ol>
            <li>Zet je telefoon op dezelfde wifi als deze pc.</li>
            <li>Scan de code met je camera, of open <code>${esc(lan)}</code> in Safari.</li>
            <li>Tik op <b>Deel</b> → <b>Zet op beginscherm</b>.</li></ol></div>` : '<p class="muted">Geen wifi-netwerk gevonden.</p>'}
            <p class="muted small">De pc moet aan staan met de app open. <a class="link" href="/uitleg.html" target="_blank">Uitleg</a></p></div>
        </details>
        <details class="set-more"><summary class="set-row"><span class="set-txt"><b>Delen met vrienden</b></span><span class="chev"></span></summary>
          <div class="set-body"><p>Dubbelklik in de map van de app op <b>Maak deelbestand.cmd</b>. Je krijgt <b>TV installeren.cmd</b> in je Downloads; stuur dat door. Je vriend logt zelf in.</p></div>
        </details>
      </div>
    </div>` : ''}

    <div class="set-sec"><div class="set-card"><button class="set-row danger" id="logoutBtn">${S.session?.app ? 'Uitloggen' : 'Uitloggen op deze pc'}</button></div></div>
  </div>`);
  { const gr = $('#glassRange'); const upd = () => { gr.style.setProperty('--val', gr.value + '%'); $('#glassVal').textContent = gr.value + '%'; applyGlass(gr.value); };
    gr.oninput = upd; gr.onchange = () => { store.set('glass', Number(gr.value)); upd(); setGlow(glowWant); }; upd(); }
  $$('[data-theme-pick]').forEach(b => b.onclick = () => {
    store.set('theme', b.dataset.themePick); applyTheme();
    $$('[data-theme-pick]').forEach(x => x.classList.toggle('active', x === b));
  });
  $('#reloadAll').onclick = async e => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Bezig met laden…';
    let r = null;
    try { r = await api('/api/refresh', { method: 'POST' }); } catch {}
    // Aanbieder nu niet bereikbaar (pauze)? Dan niets weggooien: wat je hebt blijft staan
    if (r && r.ok === false) { b.disabled = false; b.textContent = 'Verversen'; toast(r.error || 'Even pauze bij de aanbieder, probeer het later'); return; }
    // Ook alles wat dit apparaat onthouden had weggooien, en de pagina's opnieuw opbouwen
    for (const k of Object.keys(localStorage)) if (k.startsWith('c:')) localStorage.removeItem(k);
    S.cats = {}; S.lists.clear(); infoCache.clear();
    for (const el of Object.values(S.pages)) el.remove();
    S.pages = {};
    closeTop();
    setTab(S.tab);
    toast('Alles is opnieuw geladen');
  };
  $('#switchProfile').onclick = () => { closeTop(); setTimeout(showWho, 60); };
  renderAccounts();
  updateHealth(); renderLearned();
  $('#accAddBtn').onclick = () => { const f = $('#accAdd'); f.hidden = !f.hidden; if (!f.hidden) f.paste.focus(); };
  pasteFill($('#accAdd'));
  $('#accAdd').onsubmit = async e => {
    e.preventDefault();
    const f = e.target, b = $('button', f), msg = $('#accAddMsg');
    b.disabled = true; msg.textContent = 'Controleren…';
    try {
      const { paste, ...data } = Object.fromEntries(new FormData(f));
      const r = await fetch('/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || 'Toevoegen mislukt');
      f.reset(); f.hidden = true; msg.textContent = '';
      toast('Account toegevoegd'); renderAccounts(); updateConns();
    } catch (err) { msg.textContent = err.message; } finally { b.disabled = false; }
  };
  $('#logoutBtn').onclick = async () => { if (!confirm('Uitloggen? Je moet daarna opnieuw je server, gebruikersnaam en wachtwoord invullen.')) return; await fetch('/api/logout', { method: 'POST' }); location.reload(); };
  if (lan && $('#qr')) {
    try { await loadQR(); const qr = qrcode(0, 'M'); qr.addData(lan); qr.make(); $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); } catch {}
  }
};

// ---- Inloggegevens plakken: de link of het berichtje van je aanbieder in één keer invullen ----
// Snapt o.a. "http://server:8080/get.php?username=X&password=Y", "http://server/live/X/Y/123.ts"
// en tekst als "Gebruikersnaam: X  Wachtwoord: Y  Server: http://...".
function parseCreds(text) {
  const t = String(text || '').trim(), out = {};
  const um = t.match(/https?:\/\/[^\s"'<>]+/i);
  if (um) {
    try {
      const u = new URL(um[0]), q = u.searchParams;
      if (q.get('username')) { out.username = q.get('username'); if (q.get('password')) out.password = q.get('password'); }
      else {
        const seg = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const i = /^(live|movie|series|timeshift)$/.test(seg[0] || '') ? 1 : 0;
        if (seg.length >= i + 2 && !/\.(php|m3u8?)$/i.test(seg[i]) && !/\.(php|m3u8?)$/i.test(seg[i + 1])) { out.username = seg[i]; out.password = seg[i + 1]; }
      }
      out.server = u.protocol + '//' + u.host;
    } catch {}
  }
  const grab = re => (t.match(re) || [])[1]?.trim();
  out.username ||= grab(/(?:user\s*name|username|user|gebruikersnaam|gebruiker|login)\s*[:=]\s*([^\s,;|]+)/i);
  out.password ||= grab(/(?:pass\s*word|password|pass|wachtwoord|ww|pw)\s*[:=]\s*([^\s,;|]+)/i);
  if (!out.server) { const s = grab(/(?:server|host|url|portal|dns)\s*[:=]\s*([^\s,;|]+)/i); if (s) out.server = /^https?:/i.test(s) ? s : 'http://' + s; }
  return out;
}
function pasteFill(form) {
  if (!form || form.dataset.paste) return;
  form.dataset.paste = '1';
  const fill = text => {
    const c = parseCreds(text);
    const n = ['server', 'username', 'password'].filter(k => c[k] && form[k]).length;
    if (n < 2) return false;
    for (const k of ['server', 'username', 'password']) if (c[k] && form[k]) form[k].value = c[k];
    toast('Ingevuld, controleer het even');
    return true;
  };
  form.paste?.addEventListener('input', () => { if (fill(form.paste.value)) form.paste.value = ''; });
  // Ook als je alles in een van de gewone vakjes plakt
  for (const k of ['server', 'username', 'password']) form[k]?.addEventListener('paste', e => {
    const text = e.clipboardData?.getData('text') || '';
    if (/\s|username=|\/live\//i.test(text.trim()) && fill(text)) e.preventDefault();
  });
}
pasteFill($('#loginForm'));

// Meter "Verbinding met aanbieder": groen = verbonden, rood = je internetadres is (tijdelijk) geblokkeerd.
// Ververst zichzelf zolang de instellingen open staan (vraagt alleen de eigen pc/app, niet de aanbieder).
// Wat de app leerde van eerdere blokkades (en wat hij sindsdien anders doet)
async function renderLearned() {
  const box = $('#learnList'); if (!box) return;
  let d = null; try { d = await (await fetch('/api/learned')).json(); } catch {}
  if (!$('#learnList')) return;
  const l = d?.lessons || [];
  const when = t => new Date(t).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  box.innerHTML = l.length
    ? l.map(x => `<div class="set-row"><span class="set-txt"><b>${esc(when(x.t))}</b><small>${esc(x.text)}</small><small>${esc(x.fix)}</small></span></div>`).join('')
    : `<div class="set-row"><span class="set-txt"><b>Nog geen blokkade gezien</b><small>Komt er een blokkade, dan zoekt de app uit wat hij vlak ervoor deed en doet dat daarna voorzichtiger.</small></span></div>`;
}
async function updateHealth() {
  const dot = $('#hDot'), txt = $('#hTxt'); if (!dot || !txt) return;
  let h = null; try { h = await (await fetch('/api/health')).json(); } catch {}
  if (!$('#hDot')) return;
  const hm = t => new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
  const st = h?.state || 'unknown';
  dot.className = 'hdot ' + st;
  txt.textContent = st === 'ok' ? 'Verbonden'
    : st === 'blocked' ? `Geblokkeerd sinds ${hm(h.since)} (gaat vanzelf over)`
    : st === 'pause' ? `Even pauze tot ${hm(h.until)} (voorkomt een blokkade)`
    : 'Nog niet bekend';
  clearTimeout(updateHealth.t);
  updateHealth.t = setTimeout(updateHealth, st === 'ok' ? 30000 : 15000);
}

// Lijst met accounts: status, geldig tot, wie er kijkt; primair maken en weghalen
async function renderAccounts(given) {
  const box = $('#accList'); if (!box) return;
  let list = given;
  if (!list) {
    // Meteen tonen wat dit apparaat al weet; daarna (snel, zonder de aanbieder te belasten) bijwerken
    const last = store.get('accs', null);
    if (Array.isArray(last) && last.length) renderAccounts(last);
    try { list = await api('/api/accounts'); } catch { return; }
    if (Array.isArray(list)) store.set('accs', list);
  }
  if (!$('#accList') || !Array.isArray(list)) return;
  const date = s => s ? new Date(s * 1000).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
  box.innerHTML = list.map(a => `<div class="acc-row ${a.valid ? '' : 'bad'}">
    <div class="acc-main"><div><b>${esc(a.name || a.username)}</b>${a.primary ? '<span class="acc-tag">Primair</span>' : ''}</div>
      <small>${a.valid ? `${a.active ? 'Kijkt nu' : 'Vrij'} · tot ${esc(date(a.exp))}` : a.exp && !a.status ? `Vrij · tot ${esc(date(a.exp))}` : esc(a.status === 'Expired' ? 'Verlopen' : a.status === 'Niet bereikbaar' ? 'Niet gecontroleerd' : a.status || 'Werkt niet')}</small></div>
    <div class="acc-acts">${list.length > 1 && !a.primary ? `<button data-acc-primary="${a.i}">Maak primair</button>` : ''}<button data-acc-name="${a.i}">Naam</button>${list.length > 1 ? `<button class="danger" data-acc-del="${a.i}">Weghalen</button>` : ''}</div>
  </div>`).join('');
  $$('[data-acc-name]', box).forEach(b => b.onclick = async () => {
    const a = list.find(x => String(x.i) === b.dataset.accName);
    const name = prompt('Naam voor dit account (leeg = gebruikersnaam):', a?.name || '');
    if (name == null) return;
    try { await api(`/api/accounts/${b.dataset.accName}/name`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }); renderAccounts(); } catch (e) { toast(e.message); }
  });
  $$('[data-acc-primary]', box).forEach(b => b.onclick = async () => {
    try { await api(`/api/accounts/${b.dataset.accPrimary}/primary`, { method: 'POST' }); toast('Primair account gewijzigd'); renderAccounts(); } catch (e) { toast(e.message); }
  });
  $$('[data-acc-del]', box).forEach(b => b.onclick = async () => {
    const a = list.find(x => String(x.i) === b.dataset.accDel);
    if (!confirm(`Account ${a?.username || ''} weghalen uit de app?`)) return;
    try { await api(`/api/accounts/${b.dataset.accDel}`, { method: 'DELETE' }); toast('Account weggehaald'); renderAccounts(); updateConns(); } catch (e) { toast(e.message); }
  });
}

// ================= Liquid glass: sterkte (0-100%) en de gloed van de achtergrond =================
// --lg = sterkte (0 = gewone vlakke knoppen, niets te berekenen; 1 = vol glas). De gloed is de kleur van de grote
// foto bovenaan: die licht zacht op in de rand en binnenkant van het glas (zoals bij Apple). De kleur wordt per foto
// maar een keer berekend (8x8 pixels) en onthouden; daarna kost het niets meer.
function applyGlass(v = store.get('glass', 70)) {
  v = Math.max(0, Math.min(100, Number(v) || 0));
  const r = document.documentElement;
  r.style.setProperty('--lg', String(v / 100));
  r.classList.toggle('lg-off', v === 0);
}
applyGlass();
// Per plaatje een raster van 8x8 kleuren (een keer berekend, daarna onthouden). Zo krijgt het glas de kleur van het
// stukje foto dat er ECHT achter ligt: zwart = geen gloed, grijs = zacht wit, fel = gekleurde gloed.
const glowCache = new Map(Object.entries(store.get('glowg', {})));
try { localStorage.removeItem('glowc'); } catch {} // oude opslag (een kleur per plaatje)
let glowWant = '';
async function glowOf(u) {
  if (glowCache.has(u)) return glowCache.get(u);
  const src = IS_APP ? u : '/api/imgp?u=' + encodeURIComponent(u);
  const blob = await (await fetch(src)).blob();
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas'); c.width = c.height = 8;
  const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0, 8, 8); bmp.close?.();
  const d = x.getImageData(0, 0, 8, 8).data;
  let g = '';
  for (let i = 0; i < d.length; i += 4) g += ((1 << 24) | (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]).toString(16).slice(1);
  glowCache.set(u, g);
  if (glowCache.size > 300) glowCache.delete(glowCache.keys().next().value);
  store.set('glowg', Object.fromEntries([...glowCache].slice(-150)));
  return g;
}
// Kleur op een plek in het plaatje (fx, fy = 0..1), gemiddeld over 2x2 vakjes
function gridColor(g, fx, fy) {
  const cx = Math.max(0, Math.min(6, Math.floor(fx * 8 - .5))), cy = Math.max(0, Math.min(6, Math.floor(fy * 8 - .5)));
  let R = 0, G = 0, B = 0;
  for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const o = ((cy + dy) * 8 + cx + dx) * 6;
    R += parseInt(g.slice(o, o + 2), 16); G += parseInt(g.slice(o + 2, o + 4), 16); B += parseInt(g.slice(o + 4, o + 6), 16);
  }
  return [R / 4, G / 4, B / 4];
}
// Van pixelkleur naar gloed: tint houden, iets voller, en sterkte naar hoe licht/fel het is (donker = bijna niets)
function toGlow([r, g, b]) {
  let [h, sat, l] = rgbToHsl(r, g, b);
  const a = Math.max(0, Math.min(1, (l - .07) * 2.6)) * (.35 + .65 * Math.min(1, sat * 1.6));
  sat = Math.min(1, sat * 1.25 + (sat > .12 ? .08 : 0));
  return { rgb: hslToRgb(h, sat, Math.max(.5, Math.min(.72, l + .15))).map(Math.round).join(','), a: Math.round(a * 100) / 100 };
}
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const dd = mx - mn, s = l > .5 ? dd / (2 - mx - mn) : dd / (mx + mn);
  const h = mx === r ? (g - b) / dd + (g < b ? 6 : 0) : mx === g ? (b - r) / dd + 2 : (r - g) / dd + 4;
  return [h / 6, s, l];
}
function hslToRgb(h, s, l) {
  const q = l < .5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = t => { t = ((t % 1) + 1) % 1; return 255 * (t < 1 / 6 ? p + (q - p) * 6 * t : t < .5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p); };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}
// Gloed per plek in de balk: links, midden, rechts. Hooguit ~4 keer per seconde gekeken (3 punten, goedkoop).
const GLOW_VARS = { c: ['--gr', '--gg', '--gb', '--ga'], l: ['--l1', '--l2', '--l3', '--la'], r: ['--r1', '--r2', '--r3', '--ra'] };
const glowFail = new Set();
let glowChain = Promise.resolve();
function putGlow(which, rgb, a) {
  const nav = document.querySelector('.nav'); if (!nav) return;
  const st = nav.style, k = GLOW_VARS[which], v = rgb ? rgb.split(',') : [];
  for (let i = 0; i < 3; i++) if (rgb && st.getPropertyValue(k[i]) !== v[i]) st.setProperty(k[i], v[i]);
  if (st.getPropertyValue(k[3]) !== String(a)) st.setProperty(k[3], String(a));
}
function glowFor(u) {
  if (glowCache.has(u)) return Promise.resolve(glowCache.get(u));
  if (glowFail.has(u)) return Promise.resolve(null);
  return glowChain = glowChain.then(() => new Promise(res => (window.requestIdleCallback || (f => setTimeout(f, 120)))(res, { timeout: 1200 })))
    .then(() => glowOf(u)).catch(() => { glowFail.add(u); return null; });
}
// Welk plaatje ligt er op dit punt onder de balk, en waar in dat plaatje? -> { u, el }
function imageAt(x, y) {
  const stack = document.elementsFromPoint(x, y);
  let n = 0;
  for (const el of stack) {
    if (el.closest('.nav, .conn-pill, .sheet, .player')) continue;
    if (++n > 6) break;
    if (el.tagName === 'IMG' && el.currentSrc && !el.currentSrc.startsWith('data:')) return { u: el.currentSrc, el };
    const img = el.querySelector?.(':scope > img');
    if (img?.currentSrc) return { u: img.currentSrc, el: img };
    // Tussen twee posters (of net boven/onder): de dichtstbijzijnde poster in die rij
    if (el.matches?.('.shelf, .grid, .row')) {
      let best = null, bd = 1e9;
      for (const im of el.querySelectorAll('img')) { const b = im.getBoundingClientRect(); if (!b.width || b.bottom < y || b.top > y || Math.abs((b.left + b.right) / 2 - x) > b.width) continue; const d = Math.abs((b.left + b.right) / 2 - x) + Math.abs((b.top + b.bottom) / 2 - y) / 2; if (d < bd) { bd = d; best = im; } }
      if (best?.currentSrc) return { u: best.currentSrc, el: best };
    }
    if (el.style?.backgroundImage) { const m = el.style.backgroundImage.match(/url\(["']?([^"')]+)/); if (m) return { u: new URL(m[1], location.href).href, el }; }
  }
  return null;
}
let glowGen = 0;
const glowPaused = () => !!document.querySelector('.sheet:not([hidden])') || (typeof playerEl !== 'undefined' && !playerEl.hidden);
function sampleBar() {
  const gen = ++glowGen;
  if (store.get('glass', 70) === 0 || document.hidden) return;
  // Instellingen, een detailscherm of de speler open: de balk zit eronder, dus niet meekleuren
  if (glowPaused()) return;
  const bar = $('.nav-pill'); if (!bar || !bar.offsetWidth) return;
  const r = bar.getBoundingClientRect(), y = r.top + r.height / 2;
  for (const [which, fx] of [['l', .15], ['c', .5], ['r', .85]]) {
    const x = r.left + r.width * fx;
    // Alleen wat er precies achter de balk ligt: zwart/leeg = geen gloed
    const hit = imageAt(x, y), py = y;
    if (!hit) { putGlow(which, null, 0); continue; }
    const b = hit.el.getBoundingClientRect();
    const px = Math.max(0, Math.min(1, (x - b.left) / (b.width || 1))), pyr = Math.max(0, Math.min(1, (py - b.top) / (b.height || 1)));
    glowFor(hit.u).then(g => { if (gen !== glowGen || glowPaused()) return; if (!g) return putGlow(which, null, 0); const k = toGlow(gridColor(g, px, pyr)); putGlow(which, k.rgb, k.a); });
  }
}
let glowTimer = 0;
function queueGlow(ms = 250) { if (!glowTimer) glowTimer = setTimeout(() => { glowTimer = 0; sampleBar(); }, ms); }
addEventListener('scroll', () => queueGlow(), { capture: true, passive: true });
addEventListener('resize', () => queueGlow(400), { passive: true });
function setGlow() { glowWant = ''; queueGlow(700); }

// ================= Licht / donker =================
const lightQuery = matchMedia('(prefers-color-scheme: light)');
function applyTheme() {
  const t = store.get('theme', 'auto');
  const light = t === 'light' || (t === 'auto' && lightQuery.matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  $('meta[name="theme-color"]').content = light ? '#f5f5f7' : '#000000';
}
lightQuery.addEventListener?.('change', applyTheme);
applyTheme();

// ================= Inloggen =================
function hideAll() { $('#login').hidden = true; $('#who').hidden = true; $('#nav').hidden = true; main.hidden = true; reportTabBar(); }
// Opstartscherm zacht laten verdwijnen
function hideSplash() {
  const s = $('#splash'); if (!s || s.hidden) return;
  s.classList.add('out'); setTimeout(() => s.hidden = true, 450);
}
function showLogin() { hideAll(); hideSplash(); $('#login').hidden = false; }
$('#loginForm').onsubmit = async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#loginError').textContent = '';
  f.delete('paste');
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(f)) });
  const j = await r.json().catch(() => ({}));
  if (j.ok) { S.session = await (await fetch('/api/session')).json(); showWho(); }
  else $('#loginError').textContent = j.error || 'Inloggen mislukt';
};

// ================= Start =================
// iPhone-app: de app vertelt waar de tabbladen staan; een onzichtbare laag in de app vangt daar tikken op
// terwijl het scherm nog doorrolt (anders stopte die tik alleen het scrollen)
function reportTabBar() {
  const VLC = window.Capacitor?.Plugins?.VLCPlayer;
  if (!IS_APP || !VLC?.setTabBar) return;
  const nav = $('#nav'), pill = $('.nav-pill');
  if (!nav || nav.hidden || !pill) return VLC.setTabBar({ top: 1e6, tabs: [] }).catch(() => {});
  const r = pill.getBoundingClientRect();
  VLC.setTabBar({ top: r.top, tabs: $$('.nav-pill button').map(b => { const q = b.getBoundingClientRect(); return { x: q.left, w: q.width, tab: b.dataset.tab }; }) }).catch(() => {});
}
addEventListener('resize', () => setTimeout(reportTabBar, 300));
$$('.nav-pill button').forEach(b => {
  b.onclick = () => setTab(b.dataset.tab);
  // iPhone: tijdens het uitrollen van het scrollen stopt de eerste tik alleen het scrollen en komt er geen "klik".
  // Daarom reageren de tabbladen al op het loslaten van je vinger, ook als het scherm nog beweegt.
  let start = null;
  b.addEventListener('touchstart', e => { const t = e.touches[0]; start = { x: t.clientX, y: t.clientY }; }, { passive: true });
  b.addEventListener('touchend', e => {
    const t = e.changedTouches[0];
    if (start && Math.abs(t.clientX - start.x) < 12 && Math.abs(t.clientY - start.y) < 12) { e.preventDefault(); setTab(b.dataset.tab); }
    start = null;
  }, { passive: false });
});
let lastScroll = 0, navScrolled = false;
// iPhone: na het toetsenbord (zoeken) of het draaien bleven de vaste balken soms halverwege het scherm hangen.
// Even "op dezelfde plek scrollen" laat de telefoon alles opnieuw goed neerzetten.
const resettle = () => setTimeout(() => requestAnimationFrame(() => window.scrollTo(window.scrollX, window.scrollY)), 60);
addEventListener('focusout', e => { if (e.target.matches?.('input, textarea')) resettle(); });
addEventListener('orientationchange', resettle);
window.visualViewport?.addEventListener('resize', resettle);
// window.__lastInput: de achtergrond-voorbereiding in de telefoon-app wacht tot je even niets doet
addEventListener('pointerdown', () => { window.__lastInput = performance.now(); }, { passive: true, capture: true });
document.addEventListener('scroll', e => {
  lastScroll = window.__lastInput = performance.now();
  if (e.target !== document) return;
  const s = scrollY > 10;
  if (s !== navScrolled) { navScrolled = s; $('#nav').classList.toggle('scrolled', s); }
}, { passive: true, capture: true });

// ================= Herinnering: de iPhone-app stopt 7 dagen na het installeren =================
// Gratis Apple ID = 7 dagen. Vanaf dag 6 een rustige melding bovenin, zodat je op tijd opnieuw laat installeren.
function expiryReminder() {
  if (!IS_APP || !window.TV_BUILD) return;
  const key = 'installed:' + window.TV_BUILD;
  let first = store.get(key, 0);
  if (!first) { first = Date.now(); store.set(key, first); }
  const left = 7 - (Date.now() - first) / 864e5;
  if (left > 1.5 || store.get('expiryHidden', '') === new Date().toDateString()) return;
  const b = document.createElement('div'); b.className = 'expiry-bar';
  b.innerHTML = `<span><b>De app stopt ${left <= 0.5 ? 'vandaag' : 'morgen'}.</b> Sluit je iPhone aan op de pc en laat hem opnieuw installeren.</span><button title="Later">×</button>`;
  $('button', b).onclick = () => { store.set('expiryHidden', new Date().toDateString()); b.remove(); };
  document.body.appendChild(b);
}

// ================= Schermen in gebruik (linksboven) =================
// De pc (of de app zelf op de iPhone) houdt per account bij welke streams hij zelf open heeft, en van welk apparaat.
// De aanbieder vertelt hoeveel er in totaal kijken; wat overblijft zijn andere apparaten of apps op je abonnement.
// Een net gestopte zender telt een paar seconden mee, een film ~5 minuten (zo lang houdt de aanbieder hem vast):
// voor jou is dat scherm wel gewoon vrij, een nieuwe stream neemt het over.
const CONN_POLL = 4000;
let connPlaying = false, connFails = 0, connBusy = false, connLast = null;
function connMark(on) {
  if (on === connPlaying) return;
  connPlaying = on;
  setTimeout(updateConns, on ? 0 : 800);
  setTimeout(updateConns, 6500); // de aanbieder telt pas na een paar seconden mee: dan nog eens kijken
}
// Per account: wie kijkt (jij, andere apparaten via deze app, onbekende apparaten) en hoeveel er vrij is
function connSummary(c) {
  let mine = 0, others = 0, free = 0;
  for (const x of c.list || []) {
    const w = x.watchers;
    const meHere = w ? w.filter(v => v.me).length : x.own;   // telefoon-app zonder pc: alles wat hij zelf open heeft is van jou
    const viaApp = w ? w.length - meHere : 0;
    mine += meHere; others += viaApp + x.others;
    free += Math.max(0, x.max - x.own - x.others);
  }
  if (!c.list) { others = Math.max(0, c.active - (connPlaying ? 1 : 0)); free = Math.max(0, c.max - c.active); }
  if (connPlaying && !mine) mine = 1; // net gestart: de pc telt hem al, de aanbieder nog niet
  return { mine, others, free };
}
function showConns(c) {
  const pill = $('#connPill'); if (!pill) return;
  const { mine, others, free } = connSummary(c);
  pill.hidden = false;
  pill.classList.toggle('full', free <= 0);
  pill.classList.toggle('free', others === 0 && free > 0);
  const who = others === 0 ? (mine ? 'Alleen jij kijkt' : 'Niemand kijkt') : `${others} ${others === 1 ? 'ander scherm kijkt' : 'andere schermen kijken'}`;
  // Snelheid waarmee een film/serie binnenkomt (telt de pc zelf, geen extra vragen aan de aanbieder)
  const sp = c.speed && c.speed.mbit > 0 ? ` · ${String(c.speed.mbit).replace('.', ',')} Mbit/s` : '';
  $('span', pill).textContent = `${who} · ${free > 0 ? free + ' vrij' : 'vol'}${sp}`;
  pill.title = 'Tik voor wie er op welk account kijkt';
  if ($('#connPop')) renderConnPop();
}
// Tikken op de teller: per account wie er kijkt
function renderConnPop() {
  const pop = $('#connPop'), c = connLast; if (!pop || !c) return;
  const hm = t => new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
  const ago = s => s == null ? 'nog niet gecontroleerd' : s < 5 ? 'zojuist bijgewerkt' : s < 90 ? `${s} s geleden bijgewerkt` : `${Math.round(s / 60)} min geleden bijgewerkt`;
  pop.innerHTML = (c.list || []).map(x => {
    const rows = [];
    for (const v of x.watchers || []) rows.push(`<li><b>${esc(v.dev)}${v.me ? ' (jij)' : ''}</b><span>${esc(v.what)}</span></li>`);
    if (!x.watchers && x.own) rows.push(`<li><b>Deze telefoon (jij)</b><span>Kijkt</span></li>`);
    for (let i = 0; i < x.others; i++) rows.push('<li><b>Ander apparaat</b><span>Niet via deze app</span></li>');
    const used = Math.min(x.max, x.own + x.others);
    if (!rows.length) rows.push('<li class="free"><b>Vrij</b><span>Niemand kijkt</span></li>');
    const note = x.linger ? `<p>Je laatste film telt bij de aanbieder nog mee tot ongeveer ${hm(x.linger)}. Voor jou is dit scherm wel vrij.</p>` : '';
    return `<section><header><b>${esc(x.name)}</b><span class="${used >= x.max ? 'full' : 'ok'}">${used}/${x.max}</span></header><ul>${rows.join('')}</ul>${note}<small>${x.known ? ago(x.age) : 'Wordt pas bekeken als het eerste account vol zit'}</small></section>`;
  }).join('') || '<section><small>Nog geen gegevens</small></section>';
}
$('#connPill')?.addEventListener('click', e => {
  e.stopPropagation();
  let pop = $('#connPop');
  if (pop) { pop.remove(); return; }
  pop = document.createElement('div'); pop.id = 'connPop'; pop.className = 'conn-pop';
  $('#connPill').after(pop);
  renderConnPop(); updateConns();
  const close = ev => { if (!pop.contains(ev.target)) { pop.remove(); document.removeEventListener('click', close, true); } };
  setTimeout(() => document.addEventListener('click', close, true), 0);
});
async function updateConns() {
  if (connBusy || !$('#connPill') || !S.session || (document.hidden && !connPlaying)) return;
  // Lukt het niet (account verlopen, aanbieder onbereikbaar)? Dan maar eens per minuut vragen: aanbieders blokkeren
  // je internetadres als er steeds vergeefse vragen binnenkomen
  if (connFails >= 3 && Date.now() - (updateConns.at || 0) < 60000) return;
  updateConns.at = Date.now();
  connBusy = true;
  try {
    const r = await fetch('/api/conns', { signal: AbortSignal.timeout(6000) });
    const c = await r.json();
    if (!r.ok || c.active < 0 || !c.max) throw 0;
    connFails = 0; connLast = c;
    showConns(c);
    if (P.waitFree && connSummary(c).free > 0) window.retryLive();
  } catch { if (++connFails >= 3) $('#connPill').hidden = true; } finally { connBusy = false; }
}
setInterval(updateConns, CONN_POLL);
document.addEventListener('visibilitychange', () => { if (!document.hidden) updateConns(); });

// ================= Nieuw voor jou =================
// Een belletje bovenin. Meldt: nieuwe afleveringen van series die je volgt (Mijn lijst + recent bekeken),
// en titels die je via Zoeken "volgt" (bijv. een bokswedstrijd die nog niet beschikbaar is) zodra ze er zijn.
// Gecontroleerd bij het openen van de app en daarna af en toe; per profiel bewaard.
const watchKey = () => profileKey('watch');
const watchData = () => Object.assign({ eps: {}, terms: [], news: [], series: {} }, store.get(watchKey(), {}));
const BELL_ICON = '<svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>';
// Series waarvoor je zelf "Melding" hebt aangezet (knop bij de serie)
const isFollowed = id => !!watchData().series[id];
function setFollowSeries(it, on, count) {
  const w = watchData();
  if (on) { w.series[it.id] = { id: it.id, n: it.n, i: it.i }; w.eps[it.id] = count; }
  else delete w.series[it.id];
  saveWatch(w);
}
const saveWatch = w => { w.news = w.news.slice(0, 40); store.set(watchKey(), w); updateBell(w); };
function updateBell(w = watchData()) {
  const n = w.news.filter(x => !x.read).length;
  const b = $('#newsBtn'); if (!b) return;
  b.classList.toggle('has', n > 0);
  $('#newsCount').textContent = n > 9 ? '9+' : n || '';
}
function followTerm(q) {
  q = q.trim(); if (q.length < 3) return;
  const w = watchData();
  if (w.terms.some(t => t.q.toLowerCase() === q.toLowerCase())) return toast('Je volgt dit al');
  // Wat er nu al is telt niet als nieuw: alleen wat er hierna bij komt wordt gemeld
  api('/api/search?q=' + encodeURIComponent(q)).then(r => {
    const w2 = watchData();
    w2.terms.push({ q, seen: ['live', 'vod', 'series'].flatMap(t => (r[t] || []).map(x => t + ':' + x.id)) });
    saveWatch(w2);
    toast(`Je krijgt een melding zodra "${q}" verschijnt`);
  }).catch(() => toast('Lukt nu even niet'));
}
let newsBusy = false;
async function checkNews() {
  if (newsBusy || !S.profile) return;
  newsBusy = true;
  const w = watchData();
  let added = 0;
  try {
    // 1. Series met "Melding" aan (en die in Mijn lijst): meer afleveringen dan vorige keer = nieuwe aflevering
    const follow = [...Object.values(w.series), ...S.favs.filter(f => f.type === 'series')]
      .filter((x, i, a) => a.findIndex(y => String(y.id) === String(x.id)) === i).slice(0, 25);
    for (const s of follow) {
      try {
        const info = await api(`/api/seriesinfo?id=${s.id}`);
        const all = Object.entries(info.episodes || {}).flatMap(([season, l]) => (l || []).map(e => ({ season, e })));
        const count = all.length, last = all[all.length - 1];
        const known = w.eps[s.id];
        if (known != null && count > known && last) {
          w.news.unshift({ key: 'ep:' + s.id + ':' + count, type: 'series', id: s.id, n: s.n, i: s.i, text: `Nieuwe aflevering: S${last.season} A${last.e.episode_num}`, t: Date.now() });
          added++;
        }
        w.eps[s.id] = count;
        await new Promise(r => setTimeout(r, 300)); // rustig aan (zwakke telefoon, aanbieder)
      } catch {}
    }
    // 2. Gevolgde zoekwoorden: iets nieuws gevonden?
    for (const term of w.terms) {
      try {
        const r = await api('/api/search?q=' + encodeURIComponent(term.q));
        for (const t of ['vod', 'series', 'live']) for (const x of r[t] || []) {
          const k = t + ':' + x.id;
          if (term.seen.includes(k)) continue;
          term.seen.push(k);
          w.news.unshift({ key: 'q:' + k, type: t, id: x.id, n: x.n, i: x.i, alt: x.alt, text: `Nu te zien (je volgt "${term.q}")`, t: Date.now() });
          added++;
        }
      } catch {}
    }
  } finally { newsBusy = false; }
  w.news = w.news.filter((x, i, a) => a.findIndex(y => y.key === x.key) === i);
  saveWatch(w);
  if (added) toast(added === 1 ? '1 nieuw ding voor jou (belletje bovenin)' : `${added} nieuwe dingen voor jou (belletje bovenin)`);
}
function openNews() {
  const w = watchData();
  const list = w.news.length ? w.news.map((x, i) => `<button class="news-item ${x.read ? '' : 'unread'}" data-ni="${i}">
      <span class="news-art">${x.i ? `<img src="${esc(x.type === 'live' ? x.i : sized(x.i))}" alt="" referrerpolicy="no-referrer">` : ''}</span>
      <span><b>${esc(x.type === 'series' ? tidyName(x.n).replace(YEAR_RE, '') : tidyName(x.n))}</b><small>${esc(x.text)}</small><small class="muted">${new Date(x.t).toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' })}</small></span></button>`).join('')
    : '<p class="muted">Nog niets nieuws. Hier verschijnen nieuwe afleveringen van je series en dingen die je volgt.</p>';
  const terms = w.terms.length ? `<h3 class="arch-head">Je volgt</h3><div class="follow-list">${w.terms.map((t, i) => `<span class="chip">${esc(t.q)}<button data-unfollow="${i}" title="Niet meer volgen">×</button></span>`).join('')}</div>` : '';
  showSheet(`<div class="sheet-hero chan-hero"><div><h2>Nieuw voor jou</h2><div class="meta">Nieuwe afleveringen en dingen die je volgt</div></div></div>
    <div class="sheet-body"><div class="news-list">${list}</div>${terms}
    <p class="muted small">Tip: zoek iets dat er nog niet is (bijv. een wedstrijd) en tik op "Laat het me weten".</p></div>`);
  $$('#sheetCard [data-ni]').forEach(b => b.onclick = () => {
    const x = w.news[+b.dataset.ni]; dropSheet();
    const it = { ...x, type: x.type }; items.set(favKey(x.type, x.id), it);
    if (x.type === 'live') openChannel(it, [it]); else openItem(it);
  });
  $$('#sheetCard [data-unfollow]').forEach(b => b.onclick = () => { const w2 = watchData(); w2.terms.splice(+b.dataset.unfollow, 1); saveWatch(w2); openNews(); });
  w.news.forEach(x => x.read = true); saveWatch(w);
}

function startApp() {
  hideAll();
  $('#nav').hidden = false; main.hidden = false;
  $('#accountBtn').innerHTML = avatarHTML(S.profile, 'sm');
  if (!$('#newsBtn')) {
    $('#accountBtn').insertAdjacentHTML('beforebegin', `<button id="newsBtn" class="nav-bell" title="Nieuw voor jou"><svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg><i id="newsCount"></i></button>`);
    $('#newsBtn').onclick = openNews;
  }
  updateBell();
  setTimeout(updateConns, 1500);
  setTimeout(expiryReminder, 5000);
  setTimeout(checkNews, IS_APP ? 20000 : 8000);
  setTimeout(reportTabBar, 800); setTimeout(reportTabBar, 4000);
  // Opstartscherm blijft staan tot de eerste pagina klaar is (minstens 1 en hoogstens 4 seconden),
  // zodat je meteen een volle, rustige pagina ziet in plaats van alles dat nog binnenkomt
  const t0 = Date.now();
  const ready = () => setTimeout(hideSplash, Math.max(0, 1000 - (Date.now() - t0)) + 250);
  document.addEventListener('tv-ready', ready, { once: true });
  measurePerf();
  setTimeout(hideSplash, 4000);
  const t = store.get('tab', 'live');
  setTab(['live', 'vod', 'series', 'mine', 'search'].includes(t) ? t : 'live');
  // De iPhone speelt alles zelf af; alleen andere apparaten hebben de speler-bibliotheken nodig
  if (!APPLE_NATIVE) (window.requestIdleCallback || setTimeout)(() => engines().catch(() => {}), { timeout: 3000 });
}

(async function init() {
  try { S.session = await (await fetch('/api/session')).json(); } catch { S.session = { loggedIn: false }; }
  if (!S.session.loggedIn) return showLogin();
  const saved = store.get('profile', null);
  S.profiles = await api('/api/profiles').catch(() => []);
  const p = S.profiles.find(x => x.id === saved);
  if (p) choose(p); else showWho();
})();
