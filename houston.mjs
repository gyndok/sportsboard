// The Houston view: a full-screen dashboard (clock, weather, markets, Houston sports,
// calendar, GK Daily, Tesla, AC) ported from the Tower's tv-dashboard. Its page is
// public/houston.html; this module fetches each panel's data on its own, with its own
// cache, so one broken source shows a red dot and its last good data, never a blank card.
import {readFile, writeFile, rename, stat, mkdir, rm} from 'node:fs/promises';
import {unlinkSync, rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const TESTING = !!process.env.NODE_TEST_CONTEXT;
const TZ = 'America/Chicago';
const DIR = fileURLToPath(new URL('.', import.meta.url));
const DATA_DIR = TESTING ? os.tmpdir() : DIR;
// Personal files, all gitignored: the pushed calendar/Tesla data, the market card's
// ticker list, the last good data of each panel, and the keys in .env.
const PUSHED_FILE = path.join(DATA_DIR, TESTING ? `pushed-test-${process.pid}.json` : 'pushed.json');
const CACHE_FILE = path.join(DATA_DIR, TESTING ? `houston-cache-test-${process.pid}.json` : 'houston-cache.json');
const HOLDINGS_FILE = path.join(DATA_DIR, TESTING ? `holdings-test-${process.pid}.json` : 'holdings.json');
const ENV_FILE = TESTING ? path.join(os.tmpdir(), `env-test-${process.pid}`) : path.join(DIR, '.env');
// One file per key, outside the code folder: ~/.config/sportsboard/push-token holds PUSH_TOKEN, etc.
const SECRETS_DIR = TESTING ? path.join(os.tmpdir(), `sportsboard-secrets-test-${process.pid}`) : (process.env.SPORTSBOARD_SECRETS_DIR || path.join(os.homedir(), '.config', 'sportsboard'));
export const secretFileName = name => name.toLowerCase().replaceAll('_', '-');
if (TESTING) process.on('exit', () => { for (const f of [PUSHED_FILE, ENV_FILE]) try { unlinkSync(f); } catch {} try { rmSync(SECRETS_DIR, {recursive: true, force: true}); } catch {} });
const WEATHER_POINT = '29.7604,-95.3698'; // downtown Houston
const MASSIVE = 'https://api.massive.com';
const INDICES = ['SPY', 'QQQ', 'DIA', 'IWM'], SPARKS = ['SPY', 'IBIT'];
const GK_FEED = 'https://anchor.fm/s/115e8a9fc/podcast/rss';
export const HOUSTON_TEAMS = [
  {name: 'Texans', league: 'NFL', path: 'football/nfl', id: '34'},
  {name: 'Rockets', league: 'NBA', path: 'basketball/nba', id: '10'},
  {name: 'Astros', league: 'MLB', path: 'baseball/mlb', id: '18', mlb: 117},
  {name: 'Dynamo', league: 'MLS', path: 'soccer/usa.1', id: '6077'},
  {name: 'Dash', league: 'NWSL', path: 'soccer/usa.nwsl', id: '17346'},
  {name: 'Gamblers', league: 'UFL', path: 'football/ufl', id: '126075'}
];
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;

// ---------- secrets (MASSIVE_API_KEY, PUSH_TOKEN, NWS_CONTACT, TESLEMETRY_TOKEN) ----------
// Looked up in this order: the environment; a file of its own in ~/.config/sportsboard
// (push-token for PUSH_TOKEN, massive-api-key, ...: readable only by this account, outside
// the code folder); then .env in the sportsboard folder (KEY=value lines). Files are re-read
// when they change, so a key works without a restart. The remote's Keys box writes the
// ~/.config/sportsboard files. Never logged or sent to the browser: the remote only learns
// which keys are set.
export const KEY_NAMES = {MASSIVE_API_KEY: 'Massive API key (Markets)', PUSH_TOKEN: 'Calendar push token', NWS_CONTACT: 'Weather contact email', TESLEMETRY_TOKEN: 'Teslemetry token (Tesla)', ALEXA_SKILL_ID: 'Alexa skill ID'};
let envCache = {mtime: 0, vars: {}};
export function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1); else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}
const secretFiles = new Map(); // name -> {mtime, value}
async function secretFile(name) {
  const file = path.join(SECRETS_DIR, secretFileName(name));
  try {
    const s = await stat(file), old = secretFiles.get(name);
    if (old && old.mtime === s.mtimeMs) return old.value;
    const value = (await readFile(file, 'utf8')).trim();
    secretFiles.set(name, {mtime: s.mtimeMs, value});
    return value;
  } catch { secretFiles.delete(name); return ''; }
}
export async function secret(name) {
  if (process.env[name]) return process.env[name];
  const fromFile = await secretFile(name);
  if (fromFile) return fromFile;
  try {
    const s = await stat(ENV_FILE);
    if (s.mtimeMs !== envCache.mtime) envCache = {mtime: s.mtimeMs, vars: parseEnv(await readFile(ENV_FILE, 'utf8'))};
  } catch { envCache = {mtime: 0, vars: {}}; }
  return envCache.vars[name] || '';
}

// Sets KEY=value lines in .env text, keeping every other line (and comment) as it was.
export function setEnvKeys(text, updates) {
  const lines = String(text || '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  for (const [k, v] of Object.entries(updates)) {
    const i = lines.findIndex(l => new RegExp(`^\\s*(?:export\\s+)?${k}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${k}=${v}`; else lines.push(`${k}=${v}`);
  }
  return lines.join('\n') + '\n';
}
export function checkKeys(body) {
  if (!isObj(body) || !Object.keys(body).length) throw Error('Send at least one key');
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (!Object.hasOwn(KEY_NAMES, k)) throw Error(`Unknown key: ${String(k).slice(0, 40)}`);
    if (typeof v !== 'string') throw Error(`${KEY_NAMES[k]} must be text`);
    const val = v.trim();
    if (!val) continue; // an empty box leaves the saved key alone
    if (!/^[\x21-\x7e]{1,300}$/.test(val) || /["']/.test(val)) throw Error(`${KEY_NAMES[k]} has characters that can't be saved (spaces or quotes)`);
    out[k] = val;
  }
  if (!Object.keys(out).length) throw Error('Paste a key into at least one box');
  return out;
}
async function saveKeys(updates) {
  await mkdir(SECRETS_DIR, {recursive: true, mode: 0o700});
  for (const [k, v] of Object.entries(updates)) {
    const file = path.join(SECRETS_DIR, secretFileName(k)), tmp = `${file}.tmp-${process.pid}`;
    await writeFile(tmp, `${v}\n`, {mode: 0o600});
    await rename(tmp, file);
    secretFiles.delete(k);
  }
}

// ---------- small helpers ----------
const ymdIn = (tz, d) => new Intl.DateTimeFormat('en-CA', {timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(d)); // YYYY-MM-DD
const ymdCT = d => ymdIn(TZ, d);
async function getJson(url, {headers = {}, timeout = 15000} = {}) {
  const r = await fetch(url, {headers: {Accept: 'application/json', ...headers}, signal: AbortSignal.timeout(timeout)});
  if (!r.ok) {
    // Keep the service's own short reason (never a header or a token) for the card and the log.
    let why = '';
    try { const b = await r.json(); why = String(b?.error_description || b?.error || b?.message || '').replace(/\s+/g, ' ').slice(0, 160); } catch {}
    const e = Error(`${new URL(url).hostname} answered ${r.status}${why ? `: ${why}` : ''}`); e.status = r.status;
    throw e;
  }
  return r.json();
}
async function writeAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(value));
  await rename(tmp, file);
}
async function readJsonFile(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } }

// ---------- panels: each with its own cache and last good data ----------
const panels = {};
let cacheTimer = null;
function defPanel(name, ttl, fetcher, {persist = true} = {}) { panels[name] = {name, ttl, fetcher, persist, data: null, at: 0, ok: false, error: null, tried: 0, pending: null}; }
function view(p) {
  return {ok: p.ok, data: p.data ?? null, at: p.at ? p.at / 1000 : null, ...(p.ok ? {} : {error: p.error || 'Not loaded yet'})};
}
async function getPanel(name) {
  const p = panels[name];
  const ttl = typeof p.ttl === 'function' ? p.ttl(p.data) : p.ttl;
  const wait = p.ok ? ttl : Math.min(ttl, 30e3); // a failed source is retried after 30 s at most
  if (p.tried && Date.now() - p.tried < wait) return view(p);
  p.pending ||= (async () => {
    try {
      p.data = await p.fetcher(p.data);
      p.at = Date.now(); p.ok = true; p.error = null;
      if (p.persist) saveCacheSoon();
    } catch (e) {
      p.ok = false; p.error = String(e?.message || e).slice(0, 200);
    } finally { p.tried = Date.now(); p.pending = null; }
  })();
  await p.pending;
  return view(p);
}
function saveCacheSoon() {
  if (cacheTimer || TESTING) return;
  cacheTimer = setTimeout(() => {
    cacheTimer = null;
    const out = {};
    for (const p of Object.values(panels)) if (p.persist && p.data != null) out[p.name] = {data: p.data, at: p.at};
    writeAtomic(CACHE_FILE, out).catch(e => console.error(`Houston: couldn't save its cache: ${e.message}`));
  }, 5000);
  cacheTimer.unref?.();
}
// After a restart, show the last good data (marked stale) until each source answers again.
const cacheLoaded = (async () => {
  if (TESTING) return;
  const saved = await readJsonFile(CACHE_FILE);
  if (isObj(saved)) for (const [k, v] of Object.entries(saved)) if (panels[k] && isObj(v) && v.data != null) Object.assign(panels[k], {data: v.data, at: Number(v.at) || 0});
})();

// ---------- weather: National Weather Service (no key) ----------
// Current conditions from the nearest station, the forecast paired into days (a day's high
// with the following night's low), the next 12 hours and active alerts.
export function nwsWeather({forecast, hourly, obs, alerts}) {
  const periods = forecast?.properties?.periods || [], hours = hourly?.properties?.periods || [], o = obs?.properties || {};
  if (!periods.length && !hours.length) throw Error('The forecast came back empty');
  const c2f = c => num(c) == null ? null : Math.round(c * 9 / 5 + 32);
  const pop = p => num(p?.probabilityOfPrecipitation?.value) ?? 0;
  const h0 = hours[0] || {};
  const days = [];
  for (let i = 0; i < periods.length && days.length < 7; i++) {
    const p = periods[i];
    if (p.isDaytime) {
      const n = periods[i + 1] && !periods[i + 1].isDaytime ? periods[i + 1] : null;
      days.push({name: p.name, hi: num(p.temperature), lo: n ? num(n.temperature) : null, short: p.shortForecast || '', pop: pop(p)});
      if (n) i++;
    } else days.push({name: p.name, hi: null, lo: num(p.temperature), short: p.shortForecast || '', pop: pop(p)});
  }
  const windKmh = num(o.windSpeed?.value);
  return {
    temp: c2f(o.temperature?.value) ?? num(h0.temperature),
    humidity: num(o.relativeHumidity?.value) != null ? Math.round(o.relativeHumidity.value) : num(h0.relativeHumidity?.value),
    wind: windKmh != null ? `${Math.round(windKmh * 0.621371)} mph` : (h0.windSpeed || null),
    now: h0.shortForecast || o.textDescription || '',
    feels: c2f(o.heatIndex?.value ?? o.windChill?.value),
    days,
    hours: hours.slice(0, 12).map(h => ({t: h.startTime, temp: num(h.temperature), short: h.shortForecast || '', pop: pop(h)})),
    alerts: (alerts?.features || []).map(f => f?.properties?.event || f?.properties?.headline).filter(Boolean).slice(0, 5),
    src: 'National Weather Service'
  };
}
let nwsPoint = null; // {forecast, hourly, station, at}: the grid point barely ever changes
async function weather() {
  const contact = await secret('NWS_CONTACT');
  const headers = {'User-Agent': `Sportsboard (https://github.com/gyndok/sportsboard${contact ? `; ${contact}` : ''})`, Accept: 'application/geo+json'};
  if (!nwsPoint || Date.now() - nwsPoint.at > 24 * 3600e3) {
    const pt = (await getJson(`https://api.weather.gov/points/${WEATHER_POINT}`, {headers})).properties;
    const st = await getJson(pt.observationStations, {headers});
    nwsPoint = {forecast: pt.forecast, hourly: pt.forecastHourly, station: st.features?.[0]?.properties?.stationIdentifier, at: Date.now()};
  }
  const [forecast, hourly, obs, alerts] = await Promise.all([
    getJson(nwsPoint.forecast, {headers}),
    getJson(nwsPoint.hourly, {headers}),
    nwsPoint.station ? getJson(`https://api.weather.gov/stations/${nwsPoint.station}/observations/latest`, {headers}).catch(() => null) : null,
    getJson(`https://api.weather.gov/alerts/active?point=${WEATHER_POINT}`, {headers}).catch(() => null)
  ]);
  return nwsWeather({forecast, hourly, obs, alerts});
}

// ---------- market: Massive (formerly Polygon), 15-minute delayed ----------
// holdings.json (gitignored) lists the tickers: ["IBIT", ...], {"symbols": [...], "as_of": "..."}
// or {"positions": [{"sym": ...}], "positions_as_of": "..."}.
export function holdingsOf(raw) {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? (raw.symbols || raw.tickers || raw.positions || raw.holdings || []) : [];
  const symbols = [...new Set((Array.isArray(list) ? list : []).map(x => typeof x === 'string' ? x : isObj(x) ? (x.sym || x.symbol || x.ticker) : null)
    .filter(s => typeof s === 'string').map(s => s.trim().toUpperCase()).filter(s => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s)))].slice(0, 40);
  const asOf = isObj(raw) ? (raw.positions_as_of || raw.as_of || raw.asOf || '') : '';
  return {symbols, asOf: String(asOf).slice(0, 40)};
}
// Regular-session (9:30–4:00 New York) 5-minute closes of the latest session in the bars.
export function sessionSpark(results) {
  const nyClock = new Intl.DateTimeFormat('en-US', {timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
  const bars = (Array.isArray(results) ? results : []).filter(b => num(b?.t) != null && num(b?.c) != null).map(b => {
    const [h, m] = nyClock.format(new Date(b.t)).split(':').map(Number);
    return {t: b.t, c: b.c, day: ymdIn('America/New_York', b.t), mins: h * 60 + m};
  }).filter(b => b.mins >= 570 && b.mins < 960);
  if (!bars.length) return null;
  const day = bars.reduce((a, b) => b.day > a ? b.day : a, '');
  const today = bars.filter(b => b.day === day).sort((a, b) => a.t - b.t);
  return {day, c: today.map(b => b.c), t: today.map(b => b.t)};
}
export function marketBoard(snapshot, sparks, holdings, now = Date.now()) {
  const by = new Map((snapshot?.tickers || []).filter(isObj).map(t => [t.ticker, t]));
  const quote = sym => {
    const t = by.get(sym);
    if (!t) return null;
    const pos = v => num(v) != null && v > 0 ? v : null;
    const px = pos(t.lastTrade?.p) ?? pos(t.min?.c) ?? pos(t.day?.c) ?? pos(t.prevDay?.c);
    const prev = pos(t.prevDay?.c);
    const pct = num(t.todaysChangePerc) ?? (px != null && prev ? (px / prev - 1) * 100 : null);
    return px == null ? null : {sym, px, pct};
  };
  const indices = INDICES.map(quote).filter(Boolean);
  if (!indices.length) throw Error('Massive returned no index quotes');
  return {
    spark: Object.fromEntries(Object.entries(sparks || {}).filter(([, s]) => s)),
    delayed: true,
    indices,
    positions: holdings.symbols.map(quote).filter(Boolean),
    positions_as_of: holdings.asOf || 'holdings.json',
    updated: new Date(now).toISOString()
  };
}
async function market() {
  const key = await secret('MASSIVE_API_KEY');
  if (!key) throw Error('Not connected: add MASSIVE_API_KEY to .env in the sportsboard folder');
  const headers = {Authorization: `Bearer ${key}`};
  const holdings = holdingsOf(await readJsonFile(HOLDINGS_FILE));
  const syms = [...new Set([...INDICES, ...holdings.symbols])];
  const snap = await getJson(`${MASSIVE}/v2/snapshot/locale/us/markets/stocks/tickers?tickers=${syms.map(encodeURIComponent).join(',')}`, {headers});
  const to = ymdIn('America/New_York', Date.now()), from = ymdIn('America/New_York', Date.now() - 6 * 864e5);
  const sparks = {};
  await Promise.all(SPARKS.map(async sym => {
    try { sparks[sym] = sessionSpark((await getJson(`${MASSIVE}/v2/aggs/ticker/${sym}/range/5/minute/${from}/${to}?adjusted=true&sort=asc&limit=50000`, {headers})).results); }
    catch { sparks[sym] = null; } // a missing chart doesn't fail the card
  }));
  return marketBoard(snap, sparks, holdings);
}

// ---------- sports: every Houston pro team ----------
// ESPN team schedules (30-minute cache) give each team's record, last and next games; for a
// team playing today, that league's scoreboard (15-second cache) gives the live score. The
// Astros' last result comes from the MLB Stats API, which ESPN lags.
const broadcastOf = c => (c?.broadcasts || []).flatMap(b => b?.names || (b?.media?.shortName ? [b.media.shortName] : [])).filter(Boolean)[0] || null;
export function eventOf(e, teamId) {
  const c = e?.competitions?.[0];
  if (!c) return null;
  const cs = c.competitors || [], us = cs.find(x => String(x.team?.id ?? x.id) === String(teamId)), them = cs.find(x => x !== us);
  if (!us || !them) return null;
  const st = c.status || e.status || {}, type = st.type || {}, state = ['pre', 'in', 'post'].includes(type.state) ? type.state : 'pre';
  const score = x => { const v = x?.score; if (v == null || state === 'pre') return null; return isObj(v) ? (v.displayValue ?? (v.value != null ? String(v.value) : null)) : String(v); };
  const t = them.team || {};
  return {
    id: String(e.id), date: e.date, state, detail: type.shortDetail || type.detail || '', home: us.homeAway === 'home',
    opp: t.shortDisplayName || t.name || t.displayName || 'TBD', opp_abbr: t.abbreviation || null, opp_logo: t.logos?.[0]?.href || t.logo || null,
    us: score(us), them: score(them),
    won: state === 'post' ? (us.winner === true ? true : them.winner === true ? false : null) : null,
    clock: st.displayClock ?? null, period: st.period ?? null, broadcast: broadcastOf(c)
  };
}
export function teamSchedule(raw, teamId) {
  const t = raw?.team || {};
  return {
    record: t.recordSummary || t.record?.items?.[0]?.summary || null,
    logo: t.logo || t.logos?.[0]?.href || null,
    events: (raw?.events || []).map(e => eventOf(e, teamId)).filter(Boolean)
  };
}
const SERIES = s => String(s || '').replace(/^(AL|NL)\s+/, '').replace(/\s+Series$/, '');
export function mlbLast(raw, teamId = 117) {
  const games = (raw?.dates || []).flatMap(d => d?.games || []).filter(g => g?.status?.abstractGameState === 'Final' && !/postponed|cancel/i.test(g.status.detailedState || ''));
  const g = games.sort((a, b) => Date.parse(a.gameDate) - Date.parse(b.gameDate)).at(-1);
  if (!g) return null;
  const home = g.teams?.home?.team?.id === teamId, us = home ? g.teams.home : g.teams.away, them = home ? g.teams.away : g.teams.home;
  if (!us || !them) return null;
  return {date: g.gameDate, state: 'post', detail: `Final${g.gameType && g.gameType !== 'R' && g.seriesDescription ? ` · ${SERIES(g.seriesDescription)}` : ''}`, home,
    opp: them.team?.teamName || them.team?.clubName || them.team?.name || 'TBD', us: num(us.score), them: num(them.score), won: us.isWinner === true};
}
// One team's card row: what's live or on today, the last result and the next game.
export function teamLine(team, sched, {now = Date.now(), live = null, mlb = null} = {}) {
  const events = (sched?.events || []).map(e => live && live.id === e.id ? {...e, ...live} : e);
  if (live && !events.some(e => e.id === live.id)) events.push(live);
  const byDate = (a, b) => Date.parse(a.date) - Date.parse(b.date);
  const day = ymdCT(now);
  const today = events.find(e => e.state === 'in') || events.filter(e => ymdCT(e.date) === day).sort(byDate)[0] || null;
  let last = events.filter(e => e.state === 'post').sort(byDate).at(-1) || null;
  if (mlb && (!last || Date.parse(mlb.date) >= Date.parse(last.date) - 3600e3)) last = mlb;
  const next = events.filter(e => e.state === 'pre' && Date.parse(e.date) > now - 6 * 3600e3).sort(byDate)[0] || null;
  const status = today?.state === 'in' ? 'live' : today?.state === 'pre' ? 'today' : today?.state === 'post' ? 'final' : next ? 'upcoming' : 'offseason';
  const soccer = team.path.startsWith('soccer/'), logo = `https://a.espncdn.com/i/teamlogos/${soccer ? 'soccer' : team.path.split('/')[1]}/500/${soccer ? team.id : 'hou'}.png`;
  return {name: team.name, league: team.league, logo: sched?.logo || logo, record: sched?.record || null, ...(today ? {today} : {}), last, next, status};
}
const ORDER = {live: 0, today: 1, final: 2, upcoming: 3, offseason: 4};
export function sortTeams(teams) {
  const when = t => Date.parse((t.today || t.next)?.date) || Infinity;
  return teams.map((t, i) => ({t, i})).sort((a, b) => ORDER[a.t.status] - ORDER[b.t.status] || (a.t.status === 'offseason' ? a.i - b.i : when(a.t) - when(b.t) || a.i - b.i)).map(x => x.t);
}
const schedCache = new Map(), boardCache = new Map();
let mlbCache = {at: 0, last: null};
async function schedule(team) {
  const old = schedCache.get(team.id);
  if (old && Date.now() - old.at < 30 * 60e3) return old.sched;
  try {
    const sched = teamSchedule(await getJson(`https://site.api.espn.com/apis/site/v2/sports/${team.path}/teams/${team.id}/schedule`, {timeout: 20000}), team.id);
    schedCache.set(team.id, {at: Date.now(), sched});
    return sched;
  } catch (e) { if (old) return old.sched; throw e; } // keep this team's last good schedule
}
async function todaysGame(team, sched, now) {
  const day = ymdCT(now), event = sched.events.find(e => e.state === 'in' || (ymdCT(e.date) === day && Math.abs(Date.parse(e.date) - now) < 16 * 3600e3));
  if (!event) return null;
  const ymd = ymdCT(event.date).replaceAll('-', ''), key = `${team.path}:${ymd}`, old = boardCache.get(key);
  if (old && Date.now() - old.at < 15e3) return old.events.map(e => eventOf(e, team.id)).find(e => e?.id === event.id) || null;
  try {
    const raw = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${team.path}/scoreboard?dates=${ymd}`, {timeout: 12000});
    boardCache.set(key, {at: Date.now(), events: raw.events || []});
    if (boardCache.size > 30) boardCache.delete(boardCache.keys().next().value);
    return (raw.events || []).map(e => eventOf(e, team.id)).find(e => e?.id === event.id) || null;
  } catch { return old ? old.events.map(e => eventOf(e, team.id)).find(e => e?.id === event.id) || null : null; }
}
async function astrosLast() {
  if (Date.now() - mlbCache.at < 30 * 60e3) return mlbCache.last;
  const end = ymdCT(Date.now()), start = ymdCT(Date.now() - 250 * 864e5);
  try {
    mlbCache = {at: Date.now(), last: mlbLast(await getJson(`https://statsapi.mlb.com/api/v1/schedule?sportId=1&teamId=117&startDate=${start}&endDate=${end}&hydrate=team`, {timeout: 20000}))};
  } catch { mlbCache.at = Date.now() - 25 * 60e3; } // try again in five minutes, keep the last answer
  return mlbCache.last;
}
async function sports() {
  const now = Date.now();
  const rows = await Promise.all(HOUSTON_TEAMS.map(async team => {
    try {
      const sched = await schedule(team);
      const [live, mlb] = await Promise.all([todaysGame(team, sched, now), team.mlb ? astrosLast() : null]);
      return teamLine(team, sched, {now, live, mlb});
    } catch { return null; }
  }));
  const teams = rows.filter(Boolean);
  if (!teams.length) throw Error('ESPN didn\'t answer for any Houston team');
  return {teams: sortTeams(teams), live: teams.filter(t => t.status === 'live').length, checked: new Date(now).toISOString()};
}

// ---------- GK Daily: the podcast's RSS feed ----------
const decode = s => String(s ?? '').replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')
  .replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ({amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"})[e.toLowerCase()]).trim();
export function gkEpisodes(xml) {
  const items = [...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].map(m => m[1]);
  const tag = (it, t) => { const m = it.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)</${t}>`)); return m ? decode(m[1]) : ''; };
  const dur = d => { if (/^\d+$/.test(d)) { const s = +d; return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(x => String(x).padStart(2, '0')).join(':'); } return d; };
  const episodes = items.map(it => {
    const raw = tag(it, 'title'), pub = Date.parse(tag(it, 'pubDate'));
    return {title: raw.replace(/^GK Daily(?: Special Edition)?\s*(?:[—–:-]\s*)?/i, '') || raw, special: /special edition/i.test(raw), pub: Number.isFinite(pub) ? new Date(pub).toISOString() : null, dur: dur(tag(it, 'itunes:duration'))};
  }).filter(e => e.title && e.pub).sort((a, b) => Date.parse(b.pub) - Date.parse(a.pub)).slice(0, 4);
  if (!episodes.length) throw Error('The GK Daily feed had no episodes');
  return {episodes, src: 'Spotify for Creators feed'};
}
async function gkdaily() {
  const r = await fetch(GK_FEED, {signal: AbortSignal.timeout(20000)});
  if (!r.ok) throw Error(`The GK Daily feed answered ${r.status}`);
  return gkEpisodes(await r.text());
}

// ---------- Tesla: Teslemetry (the Tesla Fleet API, through teslemetry.com) ----------
// With TESLEMETRY_TOKEN set, the card reads the first car on the account: Teslemetry serves
// its cached vehicle_data, which never wakes the car. Every 3 minutes, every minute while it
// charges or drives. Where it's parked comes from OpenStreetMap's reverse geocoder, asked
// only when the car has moved. Without a token, the card shows pushed data, if any.
const TESLEMETRY = 'https://api.teslemetry.com';
export function teslaBoard(r, now = Date.now()) {
  if (!isObj(r)) throw Error('Teslemetry sent no vehicle data');
  const cs = r.charge_state || {}, ds = r.drive_state || {}, vs = r.vehicle_state || {}, cl = r.climate_state || {};
  const c2f = c => num(c) == null ? null : Math.round(c * 9 / 5 + 32);
  const lat = num(ds.latitude), lon = num(ds.longitude);
  const hours = num(cs.time_to_full_charge);
  const ts = [cs.timestamp, ds.timestamp, vs.timestamp, r.vehicle_state?.timestamp].map(num).filter(Boolean).sort((a, b) => b - a)[0];
  return {
    name: r.display_name || vs.vehicle_name || 'Tesla Model 3', state: typeof r.state === 'string' ? r.state : null,
    battery: num(cs.battery_level) ?? num(cs.usable_battery_level), range: num(cs.battery_range) != null ? Math.round(cs.battery_range) : null,
    charging: typeof cs.charging_state === 'string' ? cs.charging_state : null, limit: num(cs.charge_limit_soc),
    minutes_to_full: num(cs.minutes_to_full_charge) ?? (hours != null ? Math.round(hours * 60) : null), charger_kw: num(cs.charger_power),
    locked: typeof vs.locked === 'boolean' ? vs.locked : null, sentry: typeof vs.sentry_mode === 'boolean' ? vs.sentry_mode : null,
    inside_f: c2f(cl.inside_temp), outside_f: c2f(cl.outside_temp), climate_on: cl.is_climate_on === true,
    odometer: num(vs.odometer) != null ? Math.round(vs.odometer) : null, software: typeof vs.car_version === 'string' ? vs.car_version.split(' ')[0] : null,
    driving: ['D', 'R', 'N'].includes(ds.shift_state), speed: num(ds.speed),
    location: lat != null && lon != null ? {lat, lon, label: null} : null,
    as_of: new Date(ts || now).toISOString()
  };
}
export function placeLabel(a) {
  if (!isObj(a)) return null;
  const parts = [a.neighbourhood || a.suburb || a.quarter || a.hamlet || a.road, a.city || a.town || a.village].filter(Boolean);
  return [...new Set(parts)].join(', ') || null;
}
let teslaCar = null; const places = new Map();
async function placeName(lat, lon, get = getJson) {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`; // about 100 m
  if (places.has(key)) return places.get(key);
  const contact = await secret('NWS_CONTACT');
  try {
    const r = await get(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=16&lat=${lat}&lon=${lon}`, {headers: {'User-Agent': `Sportsboard (https://github.com/gyndok/sportsboard${contact ? `; ${contact}` : ''})`}});
    const label = placeLabel(r.address);
    places.set(key, label); if (places.size > 50) places.delete(places.keys().next().value);
    return label;
  } catch { return null; }
}
// What to do about Teslemetry's answers, in plain words for the card.
export function teslemetryTrouble(status, why = '') {
  const fix = {
    401: 'Teslemetry turned the token down. Make a new one in its console and paste it again.',
    402: 'Teslemetry needs an active subscription or free trial that includes this car. In its console, start it and switch the car on.',
    403: 'This token can\'t read vehicle data. Make a token with Vehicle data ticked and paste it again.',
    408: 'The car is asleep; it shows here once it wakes up.',
    404: 'Teslemetry doesn\'t know this car yet. Check that it shows on your Teslemetry dashboard.',
    429: 'Teslemetry says to slow down; trying again shortly.'
  }[status];
  return fix || `Teslemetry answered ${status}${why ? `: ${why}` : ''}`;
}
async function tesla(prev) {
  try { return await teslaFetch(prev); }
  catch (e) { if (e.status) throw Error(teslemetryTrouble(e.status, String(e.message).split(': ').slice(1).join(': '))); throw e; }
}
async function teslaFetch(prev) {
  const token = await secret('TESLEMETRY_TOKEN');
  if (!token) throw Error('No Teslemetry token');
  return teslaRead(token, prev);
}
// The account can hold more cars than the subscription covers (a car switched off answers
// 402), so the card uses the first car Teslemetry will answer for, and sticks with it.
export async function teslaRead(token, prev, get = getJson) {
  const headers = {Authorization: `Bearer ${token}`};
  if (!teslaCar || teslaCar.token !== token) {
    const vins = ((await get(`${TESLEMETRY}/api/1/vehicles`, {headers})).response || []).map(v => v?.vin).filter(Boolean);
    if (!vins.length) throw Error('No car on this Teslemetry account');
    teslaCar = {token, vins, vin: null};
  }
  let raw = null, lastErr = null;
  for (const vin of teslaCar.vin ? [teslaCar.vin] : teslaCar.vins) {
    try {
      raw = await get(`${TESLEMETRY}/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data?endpoints=${encodeURIComponent('charge_state;climate_state;drive_state;location_data;vehicle_state')}`, {headers});
      teslaCar.vin = vin;
      break;
    } catch (e) {
      if (e.status === 408) { teslaCar.vin = vin; if (prev) return {...prev, state: 'asleep'}; throw e; } // asleep: keep what we had
      lastErr = e;
      if ([402, 403, 404, 412].includes(e.status)) { if (teslaCar.vin) { teslaCar = null; break; } continue; } // not this car: try the next
      throw e;
    }
  }
  if (!raw) throw lastErr || Error('No car on this Teslemetry account');
  const t = teslaBoard(raw.response);
  if (t.location) t.location.label = await placeName(t.location.lat, t.location.lon, get);
  return t;
}

// ---------- AC: Trane Home (formerly Nexia) ----------
// Trane offers no API for home thermostats, so this signs in the way the Trane Home app does,
// as Home Assistant's Nexia integration does. The remote sends the email and password once;
// only the session that sign-in returns (a mobile id and API key) is kept, in
// ~/.config/sportsboard/trane-session (readable only by this account). The password is never
// saved or logged. Read-only: nothing here changes the thermostat. Every 2 minutes, every
// minute while it heats or cools.
const TRANE = 'https://www.tranehome.com', TRANE_APP = '6.0.0';
const TRANE_FILE = path.join(SECRETS_DIR, 'trane-session');
const SIGNED_OUT = [301, 302, 303, 401, 403];
async function traneRequest(url, {method = 'GET', body, session, timeout = 15000} = {}) {
  if (TESTING) throw Error('No network under tests');
  const r = await fetch(url, {method, redirect: 'manual', signal: AbortSignal.timeout(timeout), body: body ? JSON.stringify(body) : undefined,
    headers: {Accept: 'application/json', ...(body ? {'Content-Type': 'application/json'} : {}), 'X-AppVersion': TRANE_APP, 'X-AssociatedBrand': 'trane',
      ...(session ? {'X-MobileId': String(session.mobile_id), 'X-ApiKey': String(session.api_key)} : {})}});
  let j = null;
  try { j = await r.json(); } catch {}
  if (r.status >= 300 || j?.success === false) {
    const why = typeof j?.error === 'string' ? j.error : j?.error?.message;
    const e = Error(clean(why, 160) || `Trane Home answered ${r.status}`); e.status = r.status;
    throw e;
  }
  return j;
}
export async function traneSignIn(email, password, req = traneRequest) {
  const device_uuid = crypto.randomUUID();
  const r = await req(`${TRANE}/mobile/accounts/sign_in`, {method: 'POST', body: {login: email, password, children: [], childSchemas: [], commitModel: null, nextHref: null,
    device_uuid, device_name: 'Sportsboard', app_version: TRANE_APP, is_commercial: false}});
  const session = {mobile_id: r?.result?.mobile_id, api_key: r?.result?.api_key, device_uuid};
  if (!session.mobile_id || !session.api_key) throw Error('Trane Home didn\'t sign in');
  const s = await req(`${TRANE}/mobile/session`, {method: 'POST', body: {app_version: TRANE_APP, device_uuid}, session});
  const kids = s?.result?._links?.child || [];
  const house = (kids.find(c => /\/houses\/[^/]+$/.test(c?.href || '')) || kids[0])?.data;
  if (house?.id == null) throw Error('No home on this Trane Home account');
  return {...session, house_id: house.id, house: clean(house.name, 80)};
}
// The house's thermostats, in the shape the card uses (temperatures as the thermostat shows them).
const numish = v => num(typeof v === 'string' && v.trim() ? Number(v) : v);
const findBy = (list, k, v) => (Array.isArray(list) ? list : []).find(x => isObj(x) && x[k] === v);
const MODES = {AUTO: 'Auto', COOL: 'Cool', HEAT: 'Heat', OFF: 'Off'};
const modeWord = m => m == null || m === '' ? null : MODES[String(m).toUpperCase()] || clean(m, 20);
const holdWord = h => ({permanent_hold: 'Hold', run_schedule: 'Schedule'})[h] || null;
export function traneStatus(s) {
  const t = String(s || '').trim();
  if (!t || /^system idle$/i.test(t)) return 'Idle';
  if (/^not connected$/i.test(t)) return 'Offline';
  if (/^system off$/i.test(t)) return 'Off';
  if (/^waiting/i.test(t)) return 'Waiting';
  return clean(t[0].toUpperCase() + t.slice(1).toLowerCase(), 40);
}
export function traneBoard(j, now = Date.now()) {
  const res = j?.result;
  if (!isObj(res)) throw Error('Trane Home sent no home data');
  const kids = res._links?.child || [];
  const dev = (kids.find(c => /\/devices/.test(c?.href || '')) || kids[0])?.data;
  const items = Array.isArray(dev?.items) ? dev.items : Array.isArray(dev) ? dev : [];
  const thermostats = items.filter(t => isObj(t) && (Array.isArray(t.zones) || /thermostat/i.test(t.type || ''))).map(t => {
    const feat = n => findBy(t.features, 'name', n) || {}, set = n => findBy(t.settings, 'type', n);
    const raw = t.system_status || t.operating_state || feat('thermostat').status;
    const zones = (t.zones || []).filter(isObj).map(z => {
      const zs = n => findBy(z.settings, 'type', n), zf = n => findBy(z.features, 'name', n);
      return {name: z.name === 'NativeZone' ? clean(t.name, 60) : clean(z.name, 60), temp: numish(z.temperature) ?? numish(zf('thermostat')?.temperature),
        heat: numish(z.setpoints?.heat ?? z.heating_setpoint), cool: numish(z.setpoints?.cool ?? z.cooling_setpoint),
        mode: modeWord(zs('zone_mode')?.current_value ?? zf('thermostat_mode')?.value ?? z.current_zone_mode), status: clean(z.zone_status, 40),
        hold: holdWord(zs('run_mode')?.current_value ?? zf('thermostat_run_mode')?.value)};
    });
    const fan = set('fan_mode'), fanVal = fan ? (fan.options || []).find(o => o?.value === fan.current_value)?.label ?? fan.current_value : feat('thermostat_fan_mode').value;
    const status = traneStatus(raw);
    return {name: clean(t.name, 60) || 'Thermostat', online: t.connected !== false && status !== 'Offline', status,
      mode: modeWord(set('system_mode')?.current_value ?? feat('thermostat_mode').value ?? zones[0]?.mode),
      temp: numish(feat('thermostat').temperature) ?? zones[0]?.temp ?? null, heat: zones[0]?.heat ?? numish(feat('thermostat').setpoint_heat), cool: zones[0]?.cool ?? numish(feat('thermostat').setpoint_cool),
      fan: fanVal ? clean(String(fanVal)[0].toUpperCase() + String(fanVal).slice(1), 30) : null, humidity: numish(t.indoor_humidity),
      outdoor: t.has_outdoor_temperature === false ? null : numish(t.outdoor_temperature),
      scale: String(set('scale')?.current_value || feat('thermostat').scale || 'f').toUpperCase() === 'C' ? 'C' : 'F',
      hold: zones[0]?.hold ?? holdWord(set('run_mode')?.current_value ?? feat('thermostat_run_mode').value), zones: zones.length > 1 ? zones : [],
      updated: typeof t.last_updated_at === 'string' && Number.isFinite(Date.parse(t.last_updated_at)) ? new Date(t.last_updated_at).toISOString() : null};
  });
  if (!thermostats.length) throw Error('No thermostat on this Trane Home account');
  return {house: clean(res.name, 80), thermostats, as_of: new Date(now).toISOString()};
}
export function traneTrouble(e) {
  if (SIGNED_OUT.includes(e?.status)) return 'Trane Home signed Sportsboard out. Sign in again under Houston view keys on the remote.';
  if (e?.status === 404) return 'Trane Home doesn\'t know this home any more. Sign in again on the remote.';
  if (e?.status === 429) return 'Trane Home says to slow down; trying again shortly.';
  return String(e?.message || e);
}
async function traneSession() {
  const s = await readJsonFile(TRANE_FILE);
  return isObj(s) && s.mobile_id && s.api_key && s.house_id != null ? s : null;
}
async function saveTrane(s) {
  await mkdir(SECRETS_DIR, {recursive: true, mode: 0o700});
  const tmp = `${TRANE_FILE}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(s), {mode: 0o600});
  await rename(tmp, TRANE_FILE);
}
let traneOut = null; // the API key Trane signed out: not asked again until a new sign-in
async function ac() {
  const s = await traneSession();
  if (!s) throw Error('Not signed in to Trane Home');
  if (traneOut === s.api_key) throw Error(traneTrouble({status: 401}));
  try { return traneBoard(await traneRequest(`${TRANE}/mobile/houses/${encodeURIComponent(s.house_id)}`, {session: s})); }
  catch (e) { if (SIGNED_OUT.includes(e.status)) traneOut = s.api_key; throw Error(traneTrouble(e)); }
}

// ---------- pushed panels: calendar (from Geffrey's assistant) and Tesla ----------
// POST /api/push/<panel> with the X-Push-Token header matching PUSH_TOKEN. The calendar
// payload keeps the Tower's shape: {"events": [{"title", "start", "end", "location"}], "tz", "updated"}.
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
export function validateCalendar(b) {
  if (!isObj(b)) throw Error('Send a JSON object');
  if (!Array.isArray(b.events)) throw Error('events must be a list');
  if (b.events.length > 200) throw Error('Too many events (200 at most)');
  const iso = v => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));
  const events = b.events.map((e, i) => {
    if (!isObj(e)) throw Error(`Event ${i + 1} isn't an object`);
    const title = clean(e.title ?? e.summary, 200);
    if (!title) throw Error(`Event ${i + 1} has no title`);
    if (!iso(e.start)) throw Error(`Event ${i + 1} needs a start time (ISO 8601)`);
    if (e.end != null && !iso(e.end)) throw Error(`Event ${i + 1} has a bad end time`);
    if (e.end != null && Date.parse(e.end) < Date.parse(e.start)) throw Error(`Event ${i + 1} ends before it starts`);
    return {title, start: e.start, end: e.end ?? e.start, location: clean(e.location, 200), ...(e.all_day === true || e.allDay === true ? {all_day: true} : {})};
  }).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return {events, tz: typeof b.tz === 'string' && /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(b.tz) ? b.tz : TZ, updated: typeof b.updated === 'string' && Number.isFinite(Date.parse(b.updated)) ? b.updated.slice(0, 40) : new Date().toISOString()};
}
// The Tesla card without a Teslemetry token: any flat-ish JSON object.
function validateLoose(b) {
  if (!isObj(b)) throw Error('Send a JSON object');
  if (JSON.stringify(b).length > 8000) throw Error('Too large');
  return b;
}
const PUSHABLE = {calendar: validateCalendar, tesla: validateLoose};
let pushed = null, pushLock = Promise.resolve();
async function pushedData() { if (!pushed) pushed = (await readJsonFile(PUSHED_FILE)) || {}; return pushed; }
async function pushedPanel(name) {
  const p = (await pushedData())[name];
  const at = isObj(p) ? Number(p.at) || 0 : 0;
  if (name === 'calendar' && (!p || Date.now() - at > 26 * 3600e3)) return {ok: false, data: p?.data ?? null, at: at ? at / 1000 : null, error: p ? 'No calendar push for over a day' : 'Nothing pushed yet'};
  return {ok: true, data: isObj(p) ? p.data ?? null : null, at: at ? at / 1000 : null};
}
async function tokenOk(given) {
  const want = await secret('PUSH_TOKEN');
  if (!want || typeof given !== 'string' || !given) return false;
  const h = s => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(given), h(want));
}

// ---------- the remote's arrow pad ----------
// The remote posts a key; the Houston page long-polls for it and moves its focus.
const KEYS = ['up', 'down', 'left', 'right', 'ok', 'back'];
let input = {v: 0, keys: []}; const inputWaiters = new Set();
export function pushKey(key) {
  if (!KEYS.includes(key)) throw Error('Unknown key');
  input.v++; input.keys.push({v: input.v, key}); if (input.keys.length > 20) input.keys.shift();
  for (const w of [...inputWaiters]) w();
  return input.v;
}

// ---------- HTTP ----------
const PANEL_NAMES = ['weather', 'market', 'sports', 'gkdaily', 'calendar', 'tesla', 'ac'];
defPanel('weather', 10 * 60e3, weather);
defPanel('market', 60e3, market);
defPanel('sports', d => d?.live ? 15e3 : 60e3, sports);
defPanel('gkdaily', 15 * 60e3, gkdaily);
defPanel('tesla', d => d?.charging === 'Charging' || d?.driving ? 60e3 : 180e3, tesla);
defPanel('ac', d => d?.thermostats?.some(t => /cool|heat/i.test(t.status)) ? 60e3 : 120e3, ac);
async function panelView(name) {
  await cacheLoaded;
  if (name === 'tesla' && !TESTING && await secret('TESLEMETRY_TOKEN')) return getPanel('tesla');
  if (name === 'ac') return !TESTING && await traneSession() ? getPanel('ac') : {ok: true, data: null, at: null}; // not signed in: the card says how
  if (PUSHABLE[name]) return pushedPanel(name);
  if (TESTING) return {ok: false, data: null, at: null, error: 'No network under tests'};
  return getPanel(name);
}
const ASSETS = {'houston-dusk.jpg': 'image/jpeg', 'tesla-m3.png': 'image/png', 'CREDITS.txt': 'text/plain; charset=utf-8'};
// The page links its pictures with a fingerprint of their contents (?v=…). Chrome keeps a
// fingerprinted picture for good, and a changed picture gets a new link, so it shows on
// the TV at the next load instead of after Chrome's cache runs out.
const assetFile = name => path.join(DIR, 'public', 'houston-assets', name);
const assetVersions = new Map();
async function assetVersion(name) {
  const {mtimeMs} = await stat(assetFile(name));
  const hit = assetVersions.get(name);
  if (hit?.mtimeMs === mtimeMs) return hit.v;
  const v = crypto.createHash('sha1').update(await readFile(assetFile(name))).digest('hex').slice(0, 10);
  assetVersions.set(name, {mtimeMs, v});
  return v;
}
export async function versionAssets(html, version = assetVersion) {
  const v = Object.fromEntries(await Promise.all(Object.keys(ASSETS).map(async n => [n, await version(n).catch(() => null)])));
  return html.replace(/\/houston-assets\/([\w.-]+)(?![\w.?-])/g, (m, n) => v[n] ? `${m}?v=${v[n]}` : m);
}
// When the server started: the TV page reloads itself when this changes (an update or a
// restart), so new code and pictures reach it without anyone touching the Mini.
const BOOT = Date.now();
function send(res, code, body) { res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(body)); }
async function readBody(req, limit) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) { const e = Error('Request too large'); e.status = 413; throw e; } chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { const e = Error('Invalid JSON'); e.status = 400; throw e; }
}

// localWrite(req): true for a change from the home network made by a page this server served.
export async function handleHouston(req, res, url, {localWrite}) {
  const p = url.pathname;
  if (p === '/houston') {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    res.end(await versionAssets(await readFile(path.join(DIR, 'public', 'houston.html'), 'utf8')));
    return true;
  }
  if (p.startsWith('/houston-assets/')) {
    const name = p.slice('/houston-assets/'.length);
    if (!Object.hasOwn(ASSETS, name)) { res.writeHead(404); res.end('Not found'); return true; }
    const v = url.searchParams.get('v'), current = v && await assetVersion(name).catch(() => null);
    res.writeHead(200, {'Content-Type': ASSETS[name], 'Cache-Control': v && v === current ? 'max-age=31536000, immutable' : 'no-cache'});
    res.end(await readFile(assetFile(name)));
    return true;
  }
  const push = p.match(/^\/api\/push\/([a-z]+)$/);
  if (push) {
    const name = push[1];
    if (!Object.hasOwn(PUSHABLE, name)) return send(res, 404, {error: 'Unknown panel'}), true;
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, {error: 'Method not allowed'}), true; }
    if (!localWrite(req)) { req.resume(); return send(res, 403, {error: 'Forbidden'}), true; } // home network and Tailscale only
    if (!(await tokenOk(req.headers['x-push-token']))) { req.resume(); return send(res, 401, {error: 'Unauthorized'}), true; }
    let data;
    try { data = PUSHABLE[name](await readBody(req, 256 * 1024)); }
    catch (e) { return send(res, e.status || 400, {error: e.message}), true; }
    const at = Date.now();
    pushLock = pushLock.then(async () => { const all = await pushedData(); all[name] = {data, at}; await writeAtomic(PUSHED_FILE, all); });
    try { await pushLock; } catch (e) { pushLock = Promise.resolve(); return send(res, 500, {error: `Couldn't save: ${e.message}`}), true; }
    return send(res, 200, {ok: true, panel: name, ...(name === 'calendar' ? {events: data.events.length} : {}), at: at / 1000}), true;
  }
  if (!p.startsWith('/api/houston')) return false;
  if (p === '/api/houston/keys') {
    if (req.method === 'GET') {
      const keys = {};
      for (const [k, label] of Object.entries(KEY_NAMES)) keys[k] = {label, set: !!(await secret(k))};
      const t = await traneSession();
      return send(res, 200, {keys, trane: {set: !!t, house: t?.house || null}}), true;
    }
    if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return send(res, 405, {error: 'Method not allowed'}), true; }
    if (!localWrite(req)) return send(res, 403, {error: 'Forbidden'}), true;
    try {
      const updates = checkKeys(await readBody(req, 4000));
      await saveKeys(updates);
      return send(res, 200, {saved: Object.keys(updates)}), true;
    } catch (e) { return send(res, e.status || 400, {error: e.message}), true; }
  }
  // Trane Home sign-in from the remote: {"email", "password"} signs in and keeps only the
  // session; {"signOut": true} forgets it.
  if (p === '/api/houston/trane') {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, {error: 'Method not allowed'}), true; }
    if (!localWrite(req)) { req.resume(); return send(res, 403, {error: 'Forbidden'}), true; }
    let b;
    try { b = await readBody(req, 2000); } catch (e) { return send(res, e.status || 400, {error: e.message}), true; }
    const reset = () => { traneOut = null; Object.assign(panels.ac, {data: null, at: 0, ok: false, error: null, tried: 0}); };
    if (b?.signOut === true) { await rm(TRANE_FILE, {force: true}); reset(); return send(res, 200, {signedIn: false}), true; }
    const email = typeof b?.email === 'string' ? b.email.trim() : '', password = typeof b?.password === 'string' ? b.password : '';
    if (!email || !password || email.length > 200 || password.length > 200) return send(res, 400, {error: 'Enter your Trane Home email and password.'}), true;
    try {
      const s = await traneSignIn(email, password);
      await saveTrane(s); reset();
      return send(res, 200, {signedIn: true, house: s.house}), true;
    } catch (e) {
      if (e.status === 401) return send(res, 401, {error: 'Trane Home didn’t accept that email and password.'}), true;
      return send(res, 502, {error: `Couldn’t sign in to Trane Home: ${e.message}`}), true;
    }
  }
  if (p === '/api/houston/key') {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, {error: 'Method not allowed'}), true; }
    if (!localWrite(req)) return send(res, 403, {error: 'Forbidden'}), true;
    try { const b = await readBody(req, 1000); return send(res, 200, {v: pushKey(b?.key)}), true; }
    catch (e) { return send(res, e.status || 400, {error: e.message}), true; }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET'); return send(res, 405, {error: 'Method not allowed'}), true; }
  if (p === '/api/houston/input') {
    const since = Number(url.searchParams.get('v'));
    if (!url.searchParams.has('v') || !Number.isInteger(since) || since < 0 || since > input.v) return send(res, 200, {v: input.v, keys: [], boot: BOOT}), true; // a new page starts from now
    if (since === input.v && url.searchParams.has('wait') && inputWaiters.size < 8) {
      await new Promise(resolve => { const done = () => { clearTimeout(t); inputWaiters.delete(done); resolve(); }; const t = setTimeout(done, 25000); inputWaiters.add(done); req.on('close', done); });
    }
    if (!res.writableEnded && !res.destroyed) send(res, 200, {v: input.v, keys: input.keys.filter(k => k.v > since).map(k => k.key), boot: BOOT});
    return true;
  }
  if (p === '/api/houston/all') {
    const out = {};
    await Promise.all(PANEL_NAMES.map(async k => { out[k] = await panelView(k); }));
    return send(res, 200, out), true;
  }
  const one = p.match(/^\/api\/houston\/([a-z]+)$/);
  if (one && PANEL_NAMES.includes(one[1])) return send(res, 200, await panelView(one[1])), true;
  return send(res, 404, {error: 'Not found'}), true;
}
