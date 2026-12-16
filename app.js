/* City Collection: a personal map of visited cities. Everything stays on the device. */
(() => {
'use strict';

const NOMI = 'https://nominatim.openstreetmap.org';
const STYLES = {
  light: 'https://tiles.openfreemap.org/styles/positron',
  dark: 'https://tiles.openfreemap.org/styles/dark'
};
const EMPTY = { type: 'FeatureCollection', features: [] };
const WORLD = 195;
const SETTLEMENT_SKIP = new Set(['country', 'state', 'region', 'province', 'continent', 'county', 'state_district']);
const KIND = {
  city: 'city', town: 'town', village: 'village', hamlet: 'hamlet', municipality: 'municipality',
  suburb: 'district', borough: 'borough', city_district: 'district', quarter: 'quarter', neighbourhood: 'neighbourhood',
  locality: 'locality', isolated_dwelling: 'settlement', island: 'island', administrative: 'area'
};

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const flag = cc => /^[a-z]{2}$/.test(cc || '') ? String.fromCodePoint(...[...cc.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65)) : '🏳️';
let regionNames = null;
try { regionNames = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (e) {}
const countryName = (cc, fallback) => {
  if (/^[a-z]{2}$/.test(cc || '') && regionNames) { try { return regionNames.of(cc.toUpperCase()); } catch (e) {} }
  return fallback || 'No country';
};
const plural = (n, one, many) => n === 1 ? one : many;
const cities = n => `${n} ${plural(n, 'city', 'cities')}`;
const countries = n => `${n} ${plural(n, 'country', 'countries')}`;
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const fmtDate = s => { if (!s) return ''; const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };

/* ---------- storage (IndexedDB, falls back to memory) ---------- */
const db = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('citycollection', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('cities')) d.createObjectStore('cities', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('countries')) d.createObjectStore('countries', { keyPath: 'cc' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    try {
      const d = await open();
      return await new Promise((res, rej) => {
        const t = d.transaction(store, mode);
        const out = fn(t.objectStore(store));
        t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
        t.onerror = () => rej(t.error);
      });
    } catch (e) { console.warn('IndexedDB unavailable', e); return undefined; }
  };
  return {
    all: store => tx(store, 'readonly', s => s.getAll()).then(v => v || []),
    put: (store, v) => tx(store, 'readwrite', s => { s.put(v); }),
    del: (store, k) => tx(store, 'readwrite', s => { s.delete(k); }),
    clear: store => tx(store, 'readwrite', s => { s.clear(); })
  };
})();

const ls = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch (e) { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} }
};

/* ---------- Nominatim: at most 1 request per second ---------- */
let lastReq = 0, chain = Promise.resolve();
function nomi(path, params) {
  const u = new URL(NOMI + path);
  const all = { format: 'jsonv2', 'accept-language': 'en', ...params };
  Object.keys(all).forEach(k => u.searchParams.set(k, all[k]));
  const run = async () => {
    const wait = lastReq + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    lastReq = Date.now();
    const r = await fetch(u.toString(), { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

function norm(it) {
  const a = it.address || {};
  const t = (it.osm_type || 'x')[0].toUpperCase();
  const name = it.name || a.city || a.town || a.village || a.municipality || a.hamlet || (it.display_name || '').split(',')[0];
  let geom = it.geojson && /Polygon/.test(it.geojson.type) ? it.geojson : null;
  const bb = it.boundingbox ? it.boundingbox.map(Number) : null; // [south, north, west, east]
  return {
    id: t + it.osm_id,
    name,
    cc: (a.country_code || '').toLowerCase(),
    country: a.country || '',
    region: a.state || a.region || a.province || a.county || '',
    lat: +it.lat, lon: +it.lon,
    bbox: bb ? [bb[2], bb[0], bb[3], bb[1]] : null,
    geom,
    kind: it.addresstype || it.type || ''
  };
}

const CITY_Q = { polygon_geojson: 1, polygon_threshold: 0.0005, addressdetails: 1 };

/* ---------- state ---------- */
const mine = { cities: new Map() };
const countryGeo = new Map(); // shared cache of country borders
let view = null; // a friend's map: { cities: Map, label }
let selId = null;
let candidate = null;
const data = () => view || mine;

/* ---------- theme ---------- */
const mq = matchMedia('(prefers-color-scheme: dark)');
let themePref = ls.get('theme', 'auto');
const resolvedTheme = () => themePref === 'auto' ? (mq.matches ? 'dark' : 'light') : themePref;
let theme = resolvedTheme();
document.documentElement.dataset.theme = theme;
const colors = () => theme === 'dark'
  ? { accent: '#ff6a4d', country: '#8c97ff', ink: '#ffffff', halo: '#1d2026' }
  : { accent: '#ff5a3c', country: '#5b6cff', ink: '#16181d', halo: '#ffffff' };

/* ---------- map ---------- */
const map = new maplibregl.Map({
  container: 'map',
  style: STYLES[theme],
  center: [12, 48],
  zoom: 2.6,
  attributionControl: { compact: true },
  dragRotate: false,
  pitchWithRotate: false
});
map.touchZoomRotate.disableRotation();
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');

let mapReady = false;
map.on('style.load', () => {
  try { map.setProjection({ type: 'globe' }); } catch (e) {}
  addLayers();
  mapReady = true;
  refresh();
  if (candidate) showPreview(candidate);
});

function addLayers() {
  const c = colors();
  const firstSym = (map.getStyle().layers || []).find(l => l.type === 'symbol');
  const before = firstSym && firstSym.id;
  ['countries', 'cities', 'pts', 'preview'].forEach(id => {
    if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: EMPTY, promoteId: 'id' });
  });
  map.addLayer({ id: 'country-fill', type: 'fill', source: 'countries', paint: { 'fill-color': c.country, 'fill-opacity': 0.07 } }, before);
  map.addLayer({ id: 'country-line', type: 'line', source: 'countries', paint: {
    'line-color': c.country, 'line-opacity': 0.5, 'line-width': ['interpolate', ['linear'], ['zoom'], 2, 0.8, 8, 2]
  } }, before);
  map.addLayer({ id: 'preview-fill', type: 'fill', source: 'preview', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': c.ink, 'fill-opacity': 0.08 } }, before);
  map.addLayer({ id: 'preview-line', type: 'line', source: 'preview', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'line-color': c.ink, 'line-width': 2, 'line-dasharray': [2, 1.5], 'line-opacity': 0.7 } }, before);
  map.addLayer({ id: 'city-fill', type: 'fill', source: 'cities', paint: {
    'fill-color': c.accent, 'fill-opacity': ['case', ['boolean', ['feature-state', 'sel'], false], 0.62, 0.4]
  } }, before);
  map.addLayer({ id: 'city-line', type: 'line', source: 'cities', paint: {
    'line-color': c.accent, 'line-width': ['case', ['boolean', ['feature-state', 'sel'], false], 2.6, 1.3]
  } }, before);
  map.addLayer({ id: 'preview-pt', type: 'circle', source: 'preview', filter: ['==', ['geometry-type'], 'Point'], paint: {
    'circle-radius': 9, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': c.ink, 'circle-stroke-width': 2
  } });
  map.addLayer({ id: 'pts', type: 'circle', source: 'pts', paint: {
    'circle-color': c.accent,
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 3, 5, 5, 10, 7],
    'circle-stroke-color': c.halo,
    'circle-stroke-width': 1.5,
    'circle-opacity': ['interpolate', ['linear'], ['zoom'], 8, 1, 10.5, ['case', ['get', 'poly'], 0, 1]],
    'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 8, 1, 10.5, ['case', ['get', 'poly'], 0, 1]]
  } });
}

function setSrc(id, fc) { const s = map.getSource(id); if (s) s.setData(fc); }

function refresh() {
  const list = [...data().cities.values()];
  if (mapReady) {
    setSrc('cities', { type: 'FeatureCollection', features: list.filter(c => c.geom).map(c => ({ type: 'Feature', properties: { id: c.id }, geometry: c.geom })) });
    setSrc('pts', { type: 'FeatureCollection', features: list.map(c => ({ type: 'Feature', properties: { id: c.id, poly: !!c.geom }, geometry: { type: 'Point', coordinates: [c.lon, c.lat] } })) });
    const ccs = new Set(list.map(c => c.cc).filter(Boolean));
    setSrc('countries', { type: 'FeatureCollection', features: [...ccs].filter(cc => countryGeo.has(cc)).map(cc => ({ type: 'Feature', properties: { id: cc }, geometry: countryGeo.get(cc) })) });
    if (selId) try { map.setFeatureState({ source: 'cities', id: selId }, { sel: true }); } catch (e) {}
  }
  if (!$('totals').hidden) renderTotals();
}

function select(id) {
  if (selId && mapReady) try { map.setFeatureState({ source: 'cities', id: selId }, { sel: false }); } catch (e) {}
  selId = id;
  if (id && mapReady) try { map.setFeatureState({ source: 'cities', id }, { sel: true }); } catch (e) {}
}

const pad = () => ({ top: view ? 150 : 90, bottom: Math.min(innerHeight * 0.45, 320), left: 40, right: 40 });
function fitTo(c) {
  if (c.bbox && c.bbox.every(Number.isFinite)) map.fitBounds([[c.bbox[0], c.bbox[1]], [c.bbox[2], c.bbox[3]]], { padding: pad(), maxZoom: 13, duration: 900 });
  else map.flyTo({ center: [c.lon, c.lat], zoom: 11, duration: 900 });
}
function fitAll(animate = true) {
  const list = [...data().cities.values()];
  if (!list.length) { map.flyTo({ center: [12, 48], zoom: 2.6, duration: animate ? 900 : 0 }); return; }
  let w = 180, s = 90, e = -180, n = -90;
  list.forEach(c => {
    const b = c.bbox && c.bbox.every(Number.isFinite) ? c.bbox : [c.lon, c.lat, c.lon, c.lat];
    w = Math.min(w, b[0]); s = Math.min(s, b[1]); e = Math.max(e, b[2]); n = Math.max(n, b[3]);
  });
  map.fitBounds([[w, s], [e, n]], { padding: pad(), maxZoom: 11, duration: animate ? 900 : 0 });
}

/* ---------- country borders ---------- */
const pendingCountry = new Map();
function ensureCountry(cc, persist = true) {
  if (!cc || countryGeo.has(cc)) return Promise.resolve();
  if (pendingCountry.has(cc)) return pendingCountry.get(cc);
  const p = (async () => {
    try {
      const r = await nomi('/search', { country: cc, featureType: 'country', polygon_geojson: 1, polygon_threshold: 0.01, limit: 1 });
      const it = (r || []).find(x => x.geojson && /Polygon/.test(x.geojson.type));
      if (it) {
        countryGeo.set(cc, it.geojson);
        if (persist) db.put('countries', { cc, geom: it.geojson });
        refresh();
      }
    } catch (e) { console.warn('Country border failed to load', cc, e); }
    finally { pendingCountry.delete(cc); }
  })();
  pendingCountry.set(cc, p);
  return p;
}
const ensureAllCountries = () => { [...new Set([...data().cities.values()].map(c => c.cc))].forEach(cc => ensureCountry(cc)); };

/* ---------- search ---------- */
const q = $('q'), results = $('results');
let lastResults = [], lastQuery = '', searchSeq = 0;

q.addEventListener('input', () => { $('clearQ').hidden = !q.value; });
q.addEventListener('focus', () => { if (q.value && q.value === lastQuery && (lastResults.length)) results.hidden = false; });
$('clearQ').addEventListener('click', () => { q.value = ''; $('clearQ').hidden = true; results.hidden = true; clearPreview(); closeSheet(); q.focus(); });
$('searchForm').addEventListener('submit', e => { e.preventDefault(); search(q.value.trim()); });

function localMatches(text) {
  const t = text.toLowerCase();
  return [...data().cities.values()].filter(c => c.name.toLowerCase().includes(t)).slice(0, 4);
}

async function search(text) {
  if (text.length < 2) return;
  const seq = ++searchSeq;
  lastQuery = text;
  const mineHits = view ? [] : localMatches(text);
  renderResults(mineHits, null);
  q.blur();
  try {
    const r = await nomi('/search', { q: text, limit: 8, featureType: 'settlement', ...CITY_Q });
    if (seq !== searchSeq) return;
    const seen = new Set(mineHits.map(c => c.id));
    const found = (r || []).map(norm).filter(c => !SETTLEMENT_SKIP.has(c.kind) && !seen.has(c.id));
    renderResults(mineHits, found);
  } catch (e) {
    if (seq !== searchSeq) return;
    renderResults(mineHits, [], 'Search did not respond. Check your connection and try again.');
  }
}

function renderResults(mineHits, found, err) {
  lastResults = [...mineHits, ...(found || [])];
  const row = (c, i, own) => `<button class="res" data-i="${i}">
      <span class="flag">${flag(c.cc)}</span>
      <span><b>${esc(c.name)}</b><small>${esc([KIND[c.kind] || '', c.region, countryName(c.cc, c.country)].filter(Boolean).join(' · '))}</small></span>
      ${own || mine.cities.has(c.id) ? '<span class="tag">✓ visited</span>' : ''}
    </button>`;
  let html = mineHits.map((c, i) => row(c, i, true)).join('');
  if (found === null) html += '<div class="res-empty"><span class="spin"></span>&nbsp; Searching…</div>';
  else if (err) html += `<div class="res-empty">${esc(err)}</div>`;
  else if (!lastResults.length) html += '<div class="res-empty">Nothing found. Try another spelling.</div>';
  else html += found.map((c, i) => row(c, i + mineHits.length, false)).join('');
  results.innerHTML = html;
  results.hidden = false;
}

results.addEventListener('click', e => {
  const b = e.target.closest('.res');
  if (!b) return;
  const c = lastResults[+b.dataset.i];
  results.hidden = true;
  if (data().cities.has(c.id)) { clearPreview(); openCity(c.id, true); }
  else showCandidate(c);
});

/* ---------- preview and candidate ---------- */
function showPreview(c) {
  setSrc('preview', { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: c.geom || { type: 'Point', coordinates: [c.lon, c.lat] } }] });
}
function clearPreview() { candidate = null; setSrc('preview', EMPTY); }

function showCandidate(c) {
  candidate = c;
  select(null);
  showPreview(c);
  fitTo(c);
  const sub = [KIND[c.kind] || '', c.region, countryName(c.cc, c.country)].filter(Boolean).join(' · ');
  openSheet(`
    <div class="sh-head">
      <span class="flag">${flag(c.cc)}</span>
      <div><h3>${esc(c.name)}</h3><p>${esc(sub)}</p></div>
      <button class="icon-btn x" data-act="close" aria-label="Close"><svg class="ico" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </div>
    ${c.geom ? '' : '<p class="note">This place has no boundary in OpenStreetMap, so it will be marked with a dot.</p>'}
    <div class="sh-actions">
      ${view ? '' : '<button class="chip solid" data-act="add">I’ve been here ✓</button>'}
      <button class="chip ghost" data-act="close">Cancel</button>
    </div>`);
}

async function identify(lngLat) {
  candidate = null;
  openSheet('<div class="sh-head"><span class="spin"></span><div><p>Looking up this place…</p></div></div>');
  try {
    const r = await nomi('/reverse', { lat: lngLat.lat.toFixed(5), lon: lngLat.lng.toFixed(5), zoom: 10, ...CITY_Q });
    if (!r || r.error) throw new Error('none');
    const c = norm(r);
    if (SETTLEMENT_SKIP.has(c.kind) && !c.geom) throw new Error('none');
    if (data().cities.has(c.id)) { openCity(c.id, false); return; }
    showCandidate(c);
  } catch (e) {
    openSheet(`<div class="sh-head"><div><h3>No city found here</h3><p>Zoom in, or find the city with search.</p></div>
      <button class="icon-btn x" data-act="close" aria-label="Close"><svg class="ico" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>`);
  }
}

/* ---------- bottom sheet ---------- */
const sheet = $('sheet');
function openSheet(html) { sheet.innerHTML = html; sheet.hidden = false; }
function closeSheet() { sheet.hidden = true; select(null); }

sheet.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'close') { clearPreview(); closeSheet(); }
  else if (act === 'add' && candidate) addCity(candidate);
  else if (act === 'zoom') { const c = data().cities.get(b.dataset.id); if (c) fitTo(c); }
  else if (act === 'del') delCity(b.dataset.id);
  else if (act === 'today') { const inp = sheet.querySelector('[data-f=date]'); inp.value = todayStr(); inp.dispatchEvent(new Event('change', { bubbles: true })); }
});

let noteTimer = null;
function onField(e) {
  const f = e.target.dataset.f;
  if (!f || view) return;
  const c = mine.cities.get(e.target.dataset.id);
  if (!c) return;
  c[f] = e.target.value;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { db.put('cities', c); if (!$('totals').hidden) renderTotals(); }, 300);
}
sheet.addEventListener('input', onField);
sheet.addEventListener('change', onField);

function openCity(id, fly) {
  const c = data().cities.get(id);
  if (!c) return;
  candidate = null; setSrc('preview', EMPTY);
  select(id);
  if (fly) fitTo(c);
  const n = [...data().cities.values()].filter(x => x.cc === c.cc).length;
  const sub = [c.region, countryName(c.cc, c.country)].filter(Boolean).join(' · ');
  const fields = view
    ? `${c.date ? `<p class="note">When: ${esc(fmtDate(c.date))}</p>` : ''}${c.note ? `<p class="note">${esc(c.note)}</p>` : ''}`
    : `<label class="field">When you were there
         <span style="display:flex;gap:8px"><input type="date" data-f="date" data-id="${esc(c.id)}" value="${esc(c.date || '')}" max="${todayStr()}"><button class="chip" data-act="today" type="button">Today</button></span>
       </label>
       <label class="field">Note
         <textarea data-f="note" data-id="${esc(c.id)}" placeholder="Who you went with, what you liked…">${esc(c.note || '')}</textarea>
       </label>`;
  openSheet(`
    <div class="sh-head">
      <span class="flag">${flag(c.cc)}</span>
      <div><h3>${esc(c.name)}</h3><p>${esc(sub)}</p></div>
      <button class="icon-btn x" data-act="close" aria-label="Close"><svg class="ico" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </div>
    <span class="badge">✓ ${view ? 'Visited' : 'In your collection'} · ${esc(cities(n))} in this country</span>
    ${fields}
    <div class="sh-actions">
      <button class="chip" data-act="zoom" data-id="${esc(c.id)}">Zoom in</button>
      ${view ? '' : `<button class="chip danger" data-act="del" data-id="${esc(c.id)}">Delete</button>`}
    </div>`);
}

async function addCity(c) {
  const rec = { ...c, date: '', note: '', added: Date.now() };
  mine.cities.set(rec.id, rec);
  await db.put('cities', rec);
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
  candidate = null; setSrc('preview', EMPTY);
  refresh();
  openCity(rec.id, false);
  const n = [...mine.cities.values()].filter(x => x.cc === rec.cc).length;
  const cn = countryName(rec.cc, rec.country);
  toast(n === 1 ? `New country: ${flag(rec.cc)} ${cn}` : `${flag(rec.cc)} ${cn}: ${cities(n)} so far`);
  ensureCountry(rec.cc);
}

function delCity(id) {
  const c = mine.cities.get(id);
  if (!c) return;
  mine.cities.delete(id);
  db.del('cities', id);
  closeSheet();
  refresh();
  toast(`${c.name} deleted`, 'Undo', () => { mine.cities.set(c.id, c); db.put('cities', c); refresh(); openCity(c.id, false); });
}

/* ---------- map clicks ---------- */
map.on('click', e => {
  const f = mapReady ? map.queryRenderedFeatures(e.point, { layers: ['pts', 'city-fill'] })[0] : null;
  if (f) { results.hidden = true; openCity(f.properties.id, false); return; }
  if (!sheet.hidden || !results.hidden) { results.hidden = true; clearPreview(); closeSheet(); return; }
  if (view) return;
  identify(e.lngLat);
});
map.on('mousemove', e => {
  if (!mapReady) return;
  const f = map.queryRenderedFeatures(e.point, { layers: ['pts', 'city-fill'] });
  map.getCanvas().style.cursor = f.length ? 'pointer' : '';
});
$('locate').addEventListener('click', () => fitAll());

/* ---------- tabs ---------- */
function setTab(t) {
  document.querySelectorAll('#tabs button').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === t));
  $('totals').hidden = t !== 'totals';
  $('more').hidden = t !== 'more';
  if (t === 'totals') renderTotals();
  if (t !== 'map') results.hidden = true;
}
$('tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });

/* ---------- totals ---------- */
const openCountries = new Set();
function renderTotals() {
  const list = [...data().cities.values()];
  const groups = new Map();
  list.forEach(c => { const k = c.cc || '?'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); });
  const rows = [...groups.entries()].map(([cc, arr]) => ({ cc, arr, name: countryName(cc, arr[0].country) }))
    .sort((a, b) => b.arr.length - a.arr.length || a.name.localeCompare(b.name, 'en'));
  document.querySelector('#totals h1').textContent = view ? "Friend's collection" : 'My collection';
  if (!list.length) {
    $('totalsBody').innerHTML = `<div class="empty"><b>Nothing here yet</b>Find a city with search, or just tap the map where you've been.</div>`;
    return;
  }
  const year = String(new Date().getFullYear());
  const thisYear = list.filter(c => (c.date || '').startsWith(year)).length;
  const nC = rows.filter(r => r.cc !== '?').length;
  const max = rows[0].arr.length;
  const years = new Map();
  list.forEach(c => { if (c.date) { const y = c.date.slice(0, 4); years.set(y, (years.get(y) || 0) + 1); } });
  const ys = [...years.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  const ymax = Math.max(1, ...ys.map(y => y[1]));
  const byDate = (a, b) => (b.date || '').localeCompare(a.date || '') || a.name.localeCompare(b.name, 'en');
  $('totalsBody').innerHTML = `
    <div class="stats">
      <div class="stat hl"><b>${list.length}</b><span>${plural(list.length, 'city', 'cities')}</span></div>
      <div class="stat"><b>${nC}</b><span>${plural(nC, 'country', 'countries')}</span></div>
      <div class="stat"><b>${thisYear}</b><span>in ${year}</span></div>
    </div>
    <div class="world">${Math.round(nC / WORLD * 100)}% of the world's countries<div class="bar"><i style="width:${Math.min(100, nC / WORLD * 100)}%"></i></div></div>
    <div class="clist">${rows.map((r, i) => `
      <div class="crow${openCountries.has(r.cc) ? ' open' : ''}" data-cc="${esc(r.cc)}">
        <button aria-expanded="${openCountries.has(r.cc)}">
          <span class="rank">${i + 1}</span>
          <span class="flag">${flag(r.cc)}</span>
          <span><span class="nm">${esc(r.name)}</span><div class="bar"><i style="width:${r.arr.length / max * 100}%"></i></div></span>
          <span class="cnt">${r.arr.length}</span>
        </button>
        <ul>${r.arr.sort(byDate).map(c => `<li><button data-city="${esc(c.id)}"><span>${esc(c.name)}</span><small>${esc(fmtDate(c.date))}</small></button></li>`).join('')}</ul>
      </div>`).join('')}
    </div>
    ${ys.length ? `<div class="years"><h2>By year</h2>${ys.map(([y, n]) => `<div class="yrow"><span>${esc(y)}</span><div class="bar"><i style="width:${n / ymax * 100}%"></i></div><b>${n}</b></div>`).join('')}</div>` : ''}`;
}
$('totalsBody').addEventListener('click', e => {
  const cb = e.target.closest('[data-city]');
  if (cb) { setTab('map'); openCity(cb.dataset.city, true); return; }
  const row = e.target.closest('.crow');
  if (row && e.target.closest('.crow > button')) {
    const cc = row.dataset.cc;
    openCountries.has(cc) ? openCountries.delete(cc) : openCountries.add(cc);
    row.classList.toggle('open');
    row.firstElementChild.setAttribute('aria-expanded', row.classList.contains('open'));
  }
});

/* ---------- toast and dialog ---------- */
let toastTimer = null;
function toast(text, action, fn) {
  const t = $('toast');
  t.innerHTML = `<span>${esc(text)}</span>${action ? `<button>${esc(action)}</button>` : ''}`;
  t.hidden = false;
  if (action) t.querySelector('button').onclick = () => { t.hidden = true; fn(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, action ? 6000 : 3200);
}
function ask(text, yes = 'Yes') {
  return new Promise(res => {
    $('dlgText').textContent = text;
    $('dlgYes').textContent = yes;
    $('dialog').hidden = false;
    const done = v => { $('dialog').hidden = true; $('dlgYes').onclick = $('dlgNo').onclick = null; res(v); };
    $('dlgYes').onclick = () => done(true);
    $('dlgNo').onclick = () => done(false);
  });
}

/* ---------- export / import ---------- */
function exportObj() {
  const list = [...mine.cities.values()];
  const ccs = new Set(list.map(c => c.cc));
  return {
    app: 'CityCollection', version: 1, exported: new Date().toISOString(),
    cities: list,
    countries: [...ccs].filter(cc => countryGeo.has(cc)).map(cc => ({ cc, geom: countryGeo.get(cc) }))
  };
}
$('exportBtn').addEventListener('click', async () => {
  if (!mine.cities.size) { toast('Nothing to save yet'); return; }
  const name = `city-collection-${todayStr()}.json`;
  const blob = new Blob([JSON.stringify(exportObj())], { type: 'application/json' });
  try {
    const file = new File([blob], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] }) && matchMedia('(pointer:coarse)').matches) {
      await navigator.share({ files: [file], title: 'My cities' });
      return;
    }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('File saved');
});

async function readFile(input) {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return null;
  try {
    const obj = JSON.parse(await f.text());
    if (!obj || !Array.isArray(obj.cities)) throw new Error('bad');
    const list = obj.cities.filter(c => c && typeof c.id === 'string' && typeof c.name === 'string' && Number.isFinite(+c.lat) && Number.isFinite(+c.lon))
      .map(c => ({ id: c.id, name: c.name, cc: String(c.cc || '').toLowerCase().slice(0, 2), country: String(c.country || ''), region: String(c.region || ''),
        lat: +c.lat, lon: +c.lon, bbox: Array.isArray(c.bbox) && c.bbox.length === 4 ? c.bbox.map(Number) : null,
        geom: c.geom && /Polygon/.test(c.geom.type) ? c.geom : null, kind: String(c.kind || ''),
        date: /^\d{4}-\d{2}-\d{2}$/.test(c.date || '') ? c.date : '', note: String(c.note || ''), added: +c.added || Date.now() }));
    (obj.countries || []).forEach(k => {
      if (k && /^[a-z]{2}$/.test(k.cc) && k.geom && /Polygon/.test(k.geom.type) && !countryGeo.has(k.cc)) { countryGeo.set(k.cc, k.geom); db.put('countries', { cc: k.cc, geom: k.geom }); }
    });
    return list;
  } catch (e) { toast("Couldn't read that file"); return null; }
}

$('importFile').addEventListener('change', async e => {
  const list = await readFile(e.target);
  if (!list) return;
  let added = 0;
  for (const c of list) {
    const old = mine.cities.get(c.id);
    if (!old) { mine.cities.set(c.id, c); await db.put('cities', c); added++; }
    else if ((!old.date && c.date) || (!old.note && c.note)) { old.date = old.date || c.date; old.note = old.note || c.note; await db.put('cities', old); }
  }
  refresh(); ensureAllCountries();
  toast(added ? `Added ${cities(added)}` : 'No new cities in that file');
  setTab('map'); fitAll();
});

/* ---------- a friend's map ---------- */
function enterView(list, label) {
  view = { cities: new Map(list.map(c => [c.id, c])), label };
  $('friendText').textContent = `${label}: ${cities(list.length)}, ${countries(new Set(list.map(c => c.cc)).size)}`;
  $('friendBar').hidden = false;
  closeSheet(); clearPreview();
  refresh(); ensureAllCountries();
  setTab('map'); fitAll();
}
function exitView() {
  view = null;
  $('friendBar').hidden = true;
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  closeSheet(); refresh(); fitAll();
}
$('friendClose').addEventListener('click', exitView);
$('friendFile').addEventListener('change', async e => {
  const list = await readFile(e.target);
  if (list) enterView(list, "Friend's map");
});

const b64u = {
  enc: bytes => { let s = ''; bytes.forEach(b => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec: str => { const s = atob(str.replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(s, ch => ch.charCodeAt(0)); }
};
async function pipe(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }

$('shareBtn').addEventListener('click', async () => {
  if (!mine.cities.size) { toast('Mark at least one city first'); return; }
  const payload = JSON.stringify([...mine.cities.values()].map(c => c.date ? [c.id, c.date] : [c.id]));
  let code;
  const raw = new TextEncoder().encode(payload);
  if (typeof CompressionStream !== 'undefined') code = 'z' + b64u.enc(await pipe(raw, new CompressionStream('deflate-raw')));
  else code = 'j' + b64u.enc(raw);
  const url = location.origin + location.pathname + '#share=' + code;
  try { await navigator.clipboard.writeText(url); toast('Link copied. Send it to a friend'); }
  catch (e) {
    if (navigator.share) { try { await navigator.share({ url, title: 'My cities' }); return; } catch (er) { return; } }
    toast("Couldn't copy the link");
  }
});

async function openShareLink(code) {
  try {
    const bytes = b64u.dec(code.slice(1));
    const json = code[0] === 'z' ? new TextDecoder().decode(await pipe(bytes, new DecompressionStream('deflate-raw'))) : new TextDecoder().decode(bytes);
    const items = JSON.parse(json).filter(x => Array.isArray(x) && /^[NWR]\d+$/.test(x[0]));
    if (!items.length) throw new Error('empty');
    const dates = new Map(items.map(x => [x[0], /^\d{4}-\d{2}-\d{2}$/.test(x[1] || '') ? x[1] : '']));
    $('friendBar').hidden = false;
    $('friendText').innerHTML = `<span class="spin"></span>&nbsp; Loading your friend's map…`;
    const out = [];
    for (let i = 0; i < items.length; i += 50) {
      const ids = items.slice(i, i + 50).map(x => x[0]).join(',');
      const r = await nomi('/lookup', { osm_ids: ids, ...CITY_Q });
      (r || []).forEach(it => { const c = norm(it); c.date = dates.get(c.id) || ''; c.note = ''; out.push(c); });
      $('friendText').innerHTML = `<span class="spin"></span>&nbsp; Loading your friend's map… ${Math.min(i + 50, items.length)} of ${items.length}`;
    }
    enterView(out, "Friend's map");
  } catch (e) {
    console.warn(e);
    $('friendBar').hidden = true;
    toast('The link is broken, or search did not respond');
  }
}

/* ---------- theme and misc ---------- */
function paintSeg() { document.querySelectorAll('#themeSeg button').forEach(b => b.setAttribute('aria-checked', b.dataset.v === themePref)); }
function applyTheme() {
  const t = resolvedTheme();
  if (t === theme) return;
  theme = t;
  document.documentElement.dataset.theme = t;
  mapReady = false;
  map.setStyle(STYLES[t], { diff: false });
}
$('themeSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  themePref = b.dataset.v; ls.set('theme', themePref); paintSeg(); applyTheme();
});
mq.addEventListener && mq.addEventListener('change', applyTheme);
paintSeg();

$('wipeBtn').addEventListener('click', async () => {
  if (!mine.cities.size) { toast('The list is already empty'); return; }
  if (!(await ask(`Delete all ${cities(mine.cities.size)}? This can't be undone. You may want to save a backup file first.`, 'Delete all'))) return;
  mine.cities.clear(); await db.clear('cities');
  refresh(); toast('All cities deleted');
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!$('dialog').hidden) { $('dlgNo').click(); return; }
  if (!results.hidden) { results.hidden = true; return; }
  if (!sheet.hidden) { clearPreview(); closeSheet(); return; }
  if (!$('totals').hidden || !$('more').hidden) setTab('map');
});

/* ---------- start ---------- */
(async () => {
  const [cs, ks] = await Promise.all([db.all('cities'), db.all('countries')]);
  ks.forEach(k => countryGeo.set(k.cc, k.geom));
  cs.forEach(c => mine.cities.set(c.id, c));
  refresh();
  const m = location.hash.match(/^#share=([zj][A-Za-z0-9_-]+)$/);
  if (m) openShareLink(m[1]);
  else {
    if (mine.cities.size) { if (map.loaded()) fitAll(false); else map.once('load', () => fitAll(false)); }
    ensureAllCountries();
  }
})();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
})();
