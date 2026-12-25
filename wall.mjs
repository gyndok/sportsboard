// TV Wall: drives Chrome windows on the Mac mini to tile live streams, show
// Sportsboard, a scores sidebar, or a calm ambient scene. Controlled from
// /remote on any phone or laptop on the home network.
import {execFile, spawn} from 'node:child_process';
import {readFile, writeFile, stat, rename, copyFile} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {findEvent, liveGame, chartData} from './poly.mjs';

// Under `npm test` keep state in a temp dir and never touch real windows.
const TESTING = !!process.env.NODE_TEST_CONTEXT;
const DATA_DIR = TESTING ? os.tmpdir() : fileURLToPath(new URL('.', import.meta.url));
const CONFIG_FILE = path.join(DATA_DIR, TESTING ? `wall-config-test-${process.pid}.json` : 'wall-config.json');
const STATE_FILE = path.join(DATA_DIR, TESTING ? `wall-state-test-${process.pid}.json` : 'wall-state.json');
const aerialRoot = () => process.env.WALL_AERIAL_ROOT || '/Library/Application Support/com.apple.idleassetsd/Customer';
const BROWSER = process.env.WALL_BROWSER || 'Google Chrome';

export const defaultConfig = {
  services: [
    {id: 'youtubetv', name: 'YouTube TV / Sunday Ticket', url: 'https://tv.youtube.com/live'},
    {id: 'peacock', name: 'Peacock', url: 'https://www.peacocktv.com/watch/home'},
    {id: 'paramount', name: 'Paramount+', url: 'https://www.paramountplus.com/live-tv/'},
    {id: 'prime', name: 'Prime Video', url: 'https://www.amazon.com/gp/video/storefront'},
    {id: 'appletv', name: 'Apple TV', url: 'https://tv.apple.com/'},
    {id: 'sportsboard', name: 'Sportsboard scores', url: 'local:/'},
    {id: 'custom', name: 'Custom link', url: 'about:blank'}
  ],
  channels: [], // saved live channels: {id, name, aliases:[...], url} — added from the remote
  sidebarWidth: 0.2,
  titlebar: 28, // points of window title bar tucked out of sight in clean mode
  rotateMinutes: 20,
  calmSun: true,
  // Election night: the TV can show this page instead of the scores (a mode, and a
  // "service" for any Game day screen), through the end of the `until` day.
  // `date` is election day, for the live counts (civicAPI); it defaults to the day before `until`.
  election: {name: 'Election results', url: 'https://midterm-tracker-2026.vercel.app/#election-night', date: '2026-11-03', until: '2026-11-04'},
  place: null, // {name, lat, lon} for sunrise/sunset; null = the main city of the Mac's time zone
  // Live win-probability chart over each game (Polymarket). delay: seconds behind the market,
  // since prices move 10–20 s before the broadcast shows the play.
  odds: {on: true, delay: 20, size: 'M', corners: {}}, // corners: screen uid -> tl | tr | bl | br | off
  scenes: [
    {id: 'aerial-ocean', name: 'Ocean & underwater', type: 'aerial', filter: 'underwater|ocean|sea'},
    {id: 'aerial-landscape', name: 'Landscapes', type: 'aerial', filter: 'landscape'},
    {id: 'aerial-earth', name: 'Earth from space', type: 'aerial', filter: 'earth|space'},
    {id: 'aerial-city', name: 'Cityscapes', type: 'aerial', filter: 'city'},
    {id: 'aerial-all', name: 'All Aerials', type: 'aerial', filter: ''},
    {id: 'fireplace', name: 'Fireplace', type: 'youtube', video: 'L_LUpnjgPso', category: 'Fireplace'}
  ],
  // Time-of-day rotation (24h, local time). Each block runs until the next one.
  // Calm's rotation. A block with sun: starts at that day's sunrise or sunset instead of
  // its clock time while calmSun is on (its clock time stays its name and fallback).
  schedule: [
    {from: '06:00', sun: 'sunrise', scenes: ['aerial-ocean', 'aerial-landscape']},
    {from: '12:00', scenes: ['aerial-landscape', 'aerial-earth']},
    {from: '18:00', sun: 'sunset', scenes: ['aerial-city', 'fireplace']},
    {from: '21:00', scenes: ['fireplace']}
  ]
};

// Networks the score feed reports that live in a streaming app rather than on YouTube TV.
const STREAMING_NETWORKS = [
  [/peacock/i, 'peacock'], [/prime|amazon/i, 'prime'], [/apple|mls season pass|friday night baseball/i, 'appletv'],
  [/paramount/i, 'paramount']
];
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9+]/g, '');
const fitLayout = n => n <= 1 ? 'single' : n === 2 ? 'side' : n === 3 ? 'main2' : 'grid';

// Turn a feed broadcast string like "FS1 / Peacock" into something playable.
function resolveBroadcast(broadcast) {
  const names = String(broadcast || '').split(/\s*[\/,|]\s*/).filter(Boolean);
  for (const name of names) {
    const ch = config.channels.find(c => [c.name, ...(c.aliases || [])].some(a => norm(a) === norm(name)));
    if (ch) return {service: 'youtubetv', link: ch.url, label: ch.name};
  }
  for (const name of names) {
    const hit = STREAMING_NETWORKS.find(([re]) => re.test(name));
    if (hit) { const svc = config.services.find(x => x.id === hit[1]); if (svc) return {service: svc.id, link: '', label: svc.name}; }
  }
  return null;
}

export const LAYOUTS = {
  single: {name: 'Single', slots: 1},
  side: {name: '2 side by side', slots: 2},
  three: {name: '3 (2 + 1)', slots: 3},
  grid: {name: '2 × 2', slots: 4},
  main2: {name: '1 big + 2', slots: 3},
  main3: {name: '1 big + 3', slots: 4}
};

// Every game tile is exactly 16:9 so the video fills it edge to edge. Layouts are
// laid out on the largest 16:9 canvas that fits the screen; on a 16:9 canvas a
// tile whose width and height fractions are equal is itself 16:9. The scores
// panel takes the space the games leave over; without it the games are centered.
export function layoutPlan(layout, area, scores = false) {
  const cw = Math.min(area.width, area.height * 16 / 9), ch = cw * 9 / 16;
  const a = {x: area.x + (area.width - cw) / 2, y: area.y + (area.height - ch) / 2, width: cw, height: ch};
  const R = (fx, fy, fw, fh) => ({x: Math.round(a.x + a.width * fx), y: Math.round(a.y + a.height * fy), width: Math.round(a.width * fw), height: Math.round(a.height * fh)});
  const t = 1 / 3, plans = {
    single: () => scores ? {tiles: [R(0, .1, .8, .8)], scores: R(.8, 0, .2, 1)} : {tiles: [R(0, 0, 1, 1)]},
    side: () => ({tiles: [R(0, scores ? 0 : .25, .5, .5), R(.5, scores ? 0 : .25, .5, .5)], scores: scores ? R(0, .5, 1, .5) : null}),
    three: () => ({tiles: [R(0, 0, .5, .5), R(.5, 0, .5, .5), R(scores ? 0 : .25, .5, .5, .5)], scores: scores ? R(.5, .5, .5, .5) : null}),
    grid: () => scores
      ? {tiles: [R(0, .1, .4, .4), R(.4, .1, .4, .4), R(0, .5, .4, .4), R(.4, .5, .4, .4)], scores: R(.8, 0, .2, 1)}
      : {tiles: [R(0, 0, .5, .5), R(.5, 0, .5, .5), R(0, .5, .5, .5), R(.5, .5, .5, .5)]},
    main2: () => { const y = scores ? 0 : 1 / 6; return {tiles: [R(0, y, 2 * t, 2 * t), R(2 * t, y, t, t), R(2 * t, y + t, t, t)], scores: scores ? R(0, 2 * t, 1, t) : null}; },
    main3: () => ({tiles: [R(0, scores ? 0 : 1 / 6, 2 * t, 2 * t), R(2 * t, 0, t, t), R(2 * t, t, t, t), R(2 * t, 2 * t, t, t)], scores: scores ? R(0, 2 * t, 2 * t, t) : null})
  };
  const plan = (plans[layout] || plans.single)();
  return {tiles: plan.tiles, scores: plan.scores || null, canvas: R(0, 0, 1, 1)};
}

const uid = () => Math.random().toString(36).slice(2, 9);
const defaultState = () => ({
  mode: 'off',
  layout: 'side',
  slots: [
    {uid: uid(), service: 'youtubetv', link: ''},
    {uid: uid(), service: 'youtubetv', link: ''},
    {uid: uid(), service: 'peacock', link: ''},
    {uid: uid(), service: 'sportsboard', link: ''}
  ],
  sidebar: false,
  panel: 'scores', // what the scores panel shows on election night: scores, election or both
  clean: true,
  cleanPrev: null,
  display: null, // {id, name} of the screen the wall uses; null = the main display
  audio: null,
  solo: null,
  calm: {pinned: null, clock: true, sound: false, names: false},
  houstonPrev: null, // the mode the Houston view replaced, to go back to
  houstonUntil: null, // when the Houston view goes back by itself (ISO), or null
  windows: {},
  windowUrls: {},
  warnings: [],
  updated: null
});

let config = structuredClone(defaultConfig);
const ODDS_SIZES = {S: 0.18, M: 0.25, L: 0.32}; // win-chance chart width, as a share of the window
const ODDS_CORNERS = ['tl', 'tr', 'bl', 'br', 'off'];
let state = defaultState();
let base = 'http://127.0.0.1:8787';
let lock = Promise.resolve();
let muteTimer = null;

// ---------- sound helper (Chrome extension in ./chrome-extension) ----------
// The extension long-polls /api/wall/audio and uses Chrome's tab mute, which web
// players can't override. Page-level muting is only the fallback without it.
let audioVersion = 0, helperSeen = 0, helperVersion = '';
let zoomReset = {n: 0, at: 0}; // bumped by the remote's Reset zoom; the helper resets Chrome zoom on the wall windows
const audioWaiters = new Set();
const helperActive = () => Date.now() - helperSeen < 90000;
function bumpAudio() { audioVersion++; for (const w of audioWaiters) w(); audioWaiters.clear(); }
function audioPlan() {
  if (state.mode !== 'grid') return {version: audioVersion, active: false, wall: [], zoomReset};
  const rectOf = key => state.actual?.[key] || null;
  const wall = visibleSlots().map(s => ({key: `slot:${s.uid}`, audio: s.uid === state.audio, rect: rectOf(`slot:${s.uid}`)}))
    .concat(state.sidebar ? [{key: 'sidebar', audio: false, rect: rectOf('sidebar')}] : [])
    .filter(w => w.rect);
  return {version: audioVersion, active: true, audio: state.audio, wall, zoomReset};
}

// ---------- persistence: atomic, serialized writes with a last-good copy ----------
const writeChains = new Map();
function writeJsonAtomic(file, data) {
  const run = (writeChains.get(file) || Promise.resolve()).then(async () => {
    const tmp = `${file}.tmp-${process.pid}`;
    await writeFile(tmp, JSON.stringify(data, null, 2));
    await rename(tmp, file); // replaces the old file in one step, so a crash mid-save can't truncate it
  });
  writeChains.set(file, run.catch(() => {}));
  return run;
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
async function loadJson(file) {
  for (const f of [file, `${file}.last-good`]) {
    let text;
    try { text = await readFile(f, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') console.error(`Couldn't read ${f}: ${e.message}`); continue; }
    try {
      const v = JSON.parse(text);
      if (!isObj(v)) throw Error('not an object');
      if (f !== file) console.error(`${path.basename(file)} was unreadable; recovered settings from ${path.basename(f)}`);
      return {value: v, fromBackup: f !== file};
    } catch (e) {
      console.error(`${f} is not valid JSON (${e.message}); keeping a copy as .corrupt`);
      await copyFile(f, `${f}.corrupt`).catch(() => {});
    }
  }
  return null;
}
async function saveConfig() { await writeJsonAtomic(CONFIG_FILE, config); }

// Keep the Mac and its screen awake while the wall shows anything. A sleeping Mac, or just
// its sleeping display, looks like "no signal" to the TV, and some TVs (Samsung's among them)
// don't pick the HDMI input back up when it wakes. A playing video keeps the screen on by
// itself, but a still page (the scoreboard, the Houston view) doesn't. macOS's caffeinate
// needs no password: -d keeps the display on, -i and -s the Mac (-s on power, as a Mini always
// is), and -w ends it if Sportsboard stops. Off mode lets the Mac sleep as usual.
let awake = null;
export const keepingAwake = () => !!awake;
function keepAwake(on) {
  if (TESTING || process.platform !== 'darwin') return;
  if (on && !awake) {
    try {
      awake = spawn('/usr/bin/caffeinate', ['-d', '-i', '-s', '-w', String(process.pid)], {stdio: 'ignore'});
      awake.on('exit', () => { awake = null; });
      awake.on('error', e => { console.error(`Couldn't keep the Mac awake: ${e.message}`); awake = null; });
    } catch (e) { console.error(`Couldn't keep the Mac awake: ${e.message}`); awake = null; }
  } else if (!on && awake) { awake.kill(); awake = null; }
}
setInterval(() => keepAwake(state?.mode !== 'off'), 60e3).unref?.(); // and restart it if something ended it

async function saveState() {
  keepAwake(state.mode !== 'off');
  state.updated = new Date().toISOString();
  try { await writeJsonAtomic(STATE_FILE, state); } catch (e) { console.error(`Couldn't save wall state: ${e.message}`); }
}

// Keep only well-formed entries from a saved config; fall back to defaults otherwise.
function sanitizeConfig(saved) {
  const c = {...structuredClone(defaultConfig), ...saved};
  const keep = (list, ok, what) => { if (!Array.isArray(list)) return null; const good = list.filter(ok); if (good.length !== list.length) console.error(`Dropped ${list.length - good.length} invalid ${what} from wall-config.json`); return good; };
  c.services = keep(c.services, x => isObj(x) && typeof x.id === 'string' && typeof x.name === 'string' && typeof x.url === 'string', 'services') || structuredClone(defaultConfig.services);
  c.channels = keep(c.channels, x => isObj(x) && typeof x.id === 'string' && typeof x.name === 'string' && validUrl(x.url), 'channels') || [];
  c.scenes = keep(c.scenes, x => isObj(x) && typeof x.id === 'string' && typeof x.name === 'string' && (x.type === 'aerial' || (x.type === 'youtube' && /^[\w-]{11}$/.test(x.video || ''))), 'scenes') || structuredClone(defaultConfig.scenes);
  c.schedule = keep(c.schedule, x => isObj(x) && /^\d{2}:\d{2}$/.test(x.from || '') && Array.isArray(x.scenes), 'schedule blocks') || structuredClone(defaultConfig.schedule);
  // Blocks saved before sunrise/sunset existed: morning (06:00) and evening (18:00) follow the sun.
  c.schedule = c.schedule.map(b => {
    const sun = b.sun === 'sunrise' || b.sun === 'sunset' ? b.sun : b.sun === undefined ? {'06:00': 'sunrise', '18:00': 'sunset'}[b.from] : undefined;
    const {sun: _, ...rest} = b;
    return sun ? {...rest, sun} : rest;
  });
  c.calmSun = typeof c.calmSun === 'boolean' ? c.calmSun : true;
  c.election = isObj(c.election) && validUrl(c.election.url) && /^\d{4}-\d{2}-\d{2}$/.test(c.election.until || '')
    ? {name: String(c.election.name || 'Election results').slice(0, 40), url: c.election.url, until: c.election.until,
      ...(/^\d{4}-\d{2}-\d{2}$/.test(c.election.date || '') ? {date: c.election.date} : {})} : null;
  c.place = validPlace(c.place);
  if (!(c.rotateMinutes >= 1 && c.rotateMinutes <= 1440)) c.rotateMinutes = defaultConfig.rotateMinutes;
  if (!(c.titlebar >= 0 && c.titlebar <= 80)) c.titlebar = defaultConfig.titlebar;
  c.odds = {on: typeof c.odds?.on === 'boolean' ? c.odds.on : true, delay: Number.isFinite(c.odds?.delay) && c.odds.delay >= 0 && c.odds.delay <= 120 ? Math.round(c.odds.delay) : 20,
    size: Object.hasOwn(ODDS_SIZES, c.odds?.size ?? '') ? c.odds.size : 'M',
    corners: Object.fromEntries(Object.entries(isObj(c.odds?.corners) ? c.odds.corners : {}).filter(([k, v]) => /^[a-z0-9]{1,12}$/.test(k) && ODDS_CORNERS.includes(v)).slice(0, 16))};
  return c;
}

let todaysGames = async () => ({});
let scoresHealth = () => null; // which leagues' scores failed or are old (server.mjs feedHealth)
export async function initWall({port, games, health}) {
  base = `http://127.0.0.1:${port}`;
  if (games) todaysGames = games;
  if (health) scoresHealth = health;
  const loadedConfig = await loadJson(CONFIG_FILE);
  if (loadedConfig) {
    config = sanitizeConfig(loadedConfig.value);
    // Refresh the backup only from a main file that loaded; after recovering from the
    // backup, rewrite the main file instead (never copy a corrupt file over the backup).
    if (loadedConfig.fromBackup) await saveConfig().catch(e => console.error(`Couldn't rewrite wall-config.json: ${e.message}`));
    else await copyFile(CONFIG_FILE, `${CONFIG_FILE}.last-good`).catch(() => {});
  } else await saveConfig().catch(e => console.error(`Couldn't write wall-config.json: ${e.message}`));
  const loaded = await loadJson(STATE_FILE);
  setTimeout(() => keepAwake(state.mode !== 'off'), 0); // once the saved wall is back
  if (loaded) {
    const saved = loaded.value;
    // Restore field by field: one stale value (say, a pinned scene that was since
    // deleted) is dropped on its own instead of throwing away the whole wall.
    let next = defaultState();
    if (saved.mode === 'election' && !electionOn()) saved.mode = 'sportsboard'; // election night is over
    for (const key of ['mode', 'layout', 'sidebar', 'panel', 'clean', 'display', 'slots', 'audio', 'solo']) {
      if (saved[key] === undefined) continue;
      try { next = buildCandidate({[key]: saved[key]}, next); } catch (e) { console.error(`Ignoring saved ${key}: ${e.message}`); }
    }
    if (isObj(saved.calm)) for (const key of ['pinned', 'clock', 'sound', 'names']) {
      if (saved.calm[key] === undefined) continue;
      try { next = buildCandidate({calm: {[key]: saved.calm[key]}}, next); } catch (e) { console.error(`Ignoring saved calm ${key}: ${e.message}`); }
    }
    state = next;
    if (isObj(saved.windows)) state.windows = saved.windows;
    if (isObj(saved.windowUrls)) state.windowUrls = saved.windowUrls;
    if (isObj(saved.windowOrigins)) state.windowOrigins = saved.windowOrigins;
    if (isObj(saved.cleanPrev) && typeof saved.cleanPrev.dock === 'boolean') state.cleanPrev = saved.cleanPrev;
    state.updated = saved.updated || null;
    state.gridSince = saved.gridSince || null;
    if (MODES.includes(saved.houstonPrev) && saved.houstonPrev !== 'houston') state.houstonPrev = saved.houstonPrev;
    if (state.mode === 'houston' && Number.isFinite(Date.parse(saved.houstonUntil))) state.houstonUntil = saved.houstonUntil;
  }
  // Nothing to recover when the wall is off with no windows and no hidden Dock to restore;
  // don't launch or focus Chrome at every login for no reason.
  const needsRecovery = state.mode !== 'off' || Object.keys(state.windows).length || state.cleanPrev;
  if (needsRecovery && !TESTING && process.platform === 'darwin') setTimeout(() => exclusive(recoverWall).catch(e => console.error(`Startup recovery failed: ${e.message}`)), 4000);
}

// After a server, Chrome or Mac restart: forget windows that are no longer ours,
// put back Dock/menu-bar settings if a previous run left them hidden, and rebuild
// the wall.
async function recoverWall() {
  const entries = Object.entries(state.windows);
  if (entries.length) {
    const info = await osa(`if(!chrome.running())return '[]';return JSON.stringify(arg.map(id=>{try{return {id,url:chrome.windows.byId(id).activeTab.url()}}catch(e){return {id,url:null}}}))`, entries.map(([, id]) => id)).catch(() => []);
    const urlById = Object.fromEntries((Array.isArray(info) ? info : []).map(i => [i.id, i.url]));
    // Compare with the site each window actually landed on last time (pages redirect,
    // e.g. youtu.be → www.youtube.com), falling back to the site we asked for.
    const site = u => { try { return new URL(u).hostname.replace(/^www\./, '').split('.').slice(-2).join('.'); } catch { return null; } };
    for (const [key, id] of entries) {
      const now = site(urlById[id]);
      const expected = [state.windowOrigins?.[key], state.windowUrls[key]].map(site).filter(Boolean);
      if (!now || !expected.includes(now)) { delete state.windows[key]; delete state.windowUrls[key]; delete state.windowOrigins?.[key]; }
    }
  }
  // Game day windows still open (only the server restarted): keep watching. If they're
  // gone (Mac or Chrome restarted), reopen streams only if Game day was set recently.
  const gamesStillOpen = Object.keys(state.windows).some(k => k.startsWith('slot:'));
  const age = Date.now() - Date.parse(state.gridSince || 0);
  if (state.mode === 'grid' && !gamesStillOpen && !(age < 6 * 3600e3)) state.mode = 'off';
  await applyNow();
}

// ---------- macOS automation (JavaScript for Automation via osascript) ----------
function osa(body, arg, {chrome = true} = {}) {
  const head = chrome ? `const chrome=Application(${JSON.stringify(BROWSER)});` : '';
  const script = `function run(argv){const arg=JSON.parse(argv[0]);${head}${body}}`;
  return new Promise((resolve, reject) => execFile('osascript', ['-l', 'JavaScript', '-e', script, JSON.stringify(arg ?? null)], {timeout: 20000}, (err, stdout, stderr) => {
    if (err) return reject(Error((stderr || err.message).trim()));
    const out = stdout.trim();
    try { resolve(out ? JSON.parse(out) : null); } catch { resolve(out); }
  }));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- which screen is the TV ----------
// Every display, in the coordinates Chrome windows use (0,0 = top-left of the main
// display, the one with the menu bar). NSScreen counts from the bottom, so flip y.
const DISPLAYS_JS = `ObjC.import('AppKit');const scr=$.NSScreen.screens,n=scr.count,p=scr.objectAtIndex(0).frame,out=[];
const flip=r=>({x:r.origin.x,y:p.size.height-(r.origin.y+r.size.height),width:r.size.width,height:r.size.height});
for(let i=0;i<n;i++){const s=scr.objectAtIndex(i);let id=i,name='';
  try{id=s.deviceDescription.objectForKey('NSScreenNumber').unsignedIntValue}catch(e){}
  try{name=ObjC.unwrap(s.localizedName)||''}catch(e){}
  out.push({id,name:name||('Display '+(i+1)),primary:i===0,frame:flip(s.frame),area:flip(s.visibleFrame)})}
return JSON.stringify(out);`;
let displayCache = {at: 0, list: []};
async function listDisplays(maxAgeMs = 0) {
  if (process.platform !== 'darwin' || TESTING) return [];
  if (displayCache.list.length && Date.now() - displayCache.at <= maxAgeMs) return displayCache.list;
  try {
    const list = await osa(DISPLAYS_JS, null, {chrome: false});
    if (Array.isArray(list) && list.length) displayCache = {at: Date.now(), list};
  } catch (e) { console.error(`Couldn't list displays: ${e.message}`); }
  return displayCache.list;
}
// The screen the wall uses: the one picked on the remote if it's connected, else the
// main display. wallOnMain decides whether the wall may hide the Dock and menu bar,
// move the pointer and bring Chrome forward: on a second screen it leaves those to
// whoever is working on the main one.
let wallOnMain = true;
async function wallScreen() {
  const list = await listDisplays();
  const want = state.display;
  const picked = want && (list.find(d => d.id === want.id) || list.find(d => d.name === want.name));
  const s = picked || list.find(d => d.primary);
  if (!s) { wallOnMain = true; return {area: await screenArea(), primary: true, missing: false}; } // couldn't list displays: old behaviour
  wallOnMain = s.primary;
  return {area: s.area, primary: s.primary, missing: !!want && !picked};
}
async function screenArea() {
  return osa(`ObjC.import('AppKit');const s=$.NSScreen.mainScreen,f=s.frame,v=s.visibleFrame;
    return JSON.stringify({x:v.origin.x,y:f.size.height-(v.origin.y+v.size.height),width:v.size.width,height:v.size.height});`, null, {chrome: false});
}
async function windowIds() {
  return osa(`if(!chrome.running())return '[]';return JSON.stringify(chrome.windows.id());`) || [];
}
async function openWindow(url) {
  const before = new Set(await windowIds());
  await new Promise((resolve, reject) => execFile('open', ['-na', BROWSER, '--args', `--app=${url}`], err => err ? reject(err) : resolve()));
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const fresh = (await windowIds()).find(id => !before.has(id) && !Object.values(state.windows).includes(id));
    if (fresh) return fresh;
  }
  // Fallback: a normal browser window if the app-window id could not be found.
  return osa(`const w=chrome.Window().make();w.activeTab.url=arg;return JSON.stringify(w.id());`, url);
}
const setBounds = (id, r) => osa(`const w=chrome.windows.byId(arg.id);w.bounds={x:arg.r.x,y:arg.r.y,width:arg.r.width,height:arg.r.height};return 'true';`, {id, r});
const setUrl = (id, url) => osa(`chrome.windows.byId(arg.id).activeTab.url=arg.url;return 'true';`, {id, url});
const closeWindow = id => osa(`chrome.windows.byId(arg).close();return 'true';`, id);
const raise = ids => ids.length ? osa(`for(const id of arg.ids){try{chrome.windows.byId(id).index=1;}catch(e){}}if(arg.front)chrome.activate();return 'true';`, {ids, front: wallOnMain}) : Promise.resolve();
// Re-stack only if something is out of order: the first id (the backdrop) must be
// behind every other wall window. Returns true when it had to fix the order.
const fixStacking = ids => osa(`const idx=id=>{try{return chrome.windows.byId(id).index()}catch(e){return null}};
  const back=idx(arg.ids[0]);if(back===null)return 'false';
  const bad=arg.ids.slice(1).some(id=>{const i=idx(id);return i!==null&&i>back});
  if(!bad)return 'false';
  for(const id of arg.ids){try{chrome.windows.byId(id).index=1;}catch(e){}}if(arg.front)chrome.activate();return 'true';`, {ids, front: wallOnMain});
let stackOrder = [];

// Regular YouTube pages (not YouTube TV) on a wall screen show only the video: the
// page's own player is pinned over the whole window, so the search bar, title, live
// chat and comments stay out of sight while YouTube Premium, sign-in and live streams
// keep working. Escape in that window toggles the normal page back for browsing.
// Ancestors of the player are neutralised so nothing traps the fixed player, and
// everything that isn't the player (or a YouTube dialog) is made invisible: some
// layouts, like theater mode, stack the title and buttons above it otherwise.
const YT_CSS = [
  'html.wall-yt,html.wall-yt body{overflow:hidden!important;background:#000!important}',
  'html.wall-yt #masthead-container,html.wall-yt ytd-masthead{display:none!important}',
  'html.wall-yt .wall-yt-anc>:not(.wall-yt-anc):not(.wall-yt-player):not(ytd-popup-container):not(tp-yt-paper-dialog):not(tp-yt-iron-dropdown):not(tp-yt-iron-overlay-backdrop){visibility:hidden!important}',
  'html.wall-yt .wall-yt-player{visibility:visible!important}',
  'html.wall-yt .wall-yt-player :is(.ytp-ce-element,.ytp-cards-teaser,.ytp-pause-overlay,.branding-img-container,.iv-branding,.ytp-paid-content-overlay,[class*="fullscreen-grid"]){display:none!important}',
  'html.wall-yt .wall-yt-anc{transform:none!important;filter:none!important;backdrop-filter:none!important;perspective:none!important;contain:none!important;container-type:normal!important;will-change:auto!important;z-index:auto!important;isolation:auto!important;opacity:1!important}',
  'html.wall-yt .wall-yt-player{position:fixed!important;left:0!important;top:0!important;right:auto!important;bottom:auto!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;min-width:0!important;min-height:0!important;margin:0!important;border-radius:0!important;z-index:2100!important;background:#000!important}',
  'html.wall-yt .wall-yt-player video.html5-main-video{left:0!important;top:0!important;width:100vw!important;height:100vh!important;object-fit:contain!important}',
  'html.wall-yt tp-yt-paper-dialog,html.wall-yt tp-yt-iron-overlay-backdrop,html.wall-yt tp-yt-iron-dropdown{z-index:2147483000!important}'
].join('');
export const YT_JS = `if(/(^|\\.)youtube\\.com$/.test(location.hostname)&&location.hostname!=='tv.youtube.com'){
let css=document.getElementById('wall-yt-css');if(!css){css=document.createElement('style');css.id='wall-yt-css';document.documentElement.appendChild(css);}
const C=${JSON.stringify(YT_CSS)};if(css.textContent!==C)css.textContent=C;
if(!window.__wallYT){
const w=window.__wallYT={off:false,sync(){const d=document.documentElement,path=location.pathname,watch=path==='/watch'||path.startsWith('/live/');
const p=watch&&!w.off?(document.querySelector('ytd-watch-flexy #movie_player,ytd-watch-grid #movie_player,#player #movie_player')||document.querySelector('#movie_player')):null;
document.querySelectorAll('.wall-yt-player,.wall-yt-anc').forEach(x=>{if(x!==p&&!(p&&x.contains(p)))x.classList.remove('wall-yt-player','wall-yt-anc')});
if(p){p.classList.add('wall-yt-player');for(let a=p.parentElement;a&&a!==d;a=a.parentElement)a.classList.add('wall-yt-anc');}
if(d.classList.contains('wall-yt')!==!!p){d.classList.toggle('wall-yt',!!p);dispatchEvent(new Event('resize'));setTimeout(()=>dispatchEvent(new Event('resize')),600);}}};
document.addEventListener('yt-navigate-finish',()=>setTimeout(()=>w.sync(),300));
addEventListener('keydown',e=>{if(e.key==='Escape'&&!document.fullscreenElement){w.off=!w.off;w.sync();}},true);}
window.__wallYT.sync();}`;

// Runs inside each stream page: mute/unmute its video and paint the window frame black
// (Chrome tints an app window's title bar with the page's theme-color).
export const PAGE_JS = `(()=>{const mute=__MUTED__;if(mute!==null)document.querySelectorAll('video,audio').forEach(m=>{m.muted=mute});
if(__CLEAN__&&!window.__wallTitle){window.__wallTitle=1;const B='\\u2800';const blank=()=>{if(document.title!==B){window.__wallOrigTitle=document.title;document.title=B;}};blank();
new MutationObserver(blank).observe(document.head,{childList:true,subtree:true,characterData:true});}
let t=document.querySelector('meta[name=theme-color][data-wall]');
document.querySelectorAll('meta[name=theme-color]:not([data-wall])').forEach(m=>m.remove());
if(!t){t=document.createElement('meta');t.name='theme-color';t.dataset.wall='1';document.head.appendChild(t);}
t.content='#000000';
${YT_JS}
return 'ok';})()`;
// How live a page's main video is, inside the page: sbLive(video, ctx) gives
// {live: true | false | null (can't tell), behind: seconds behind live or null}. A live stream
// usually reports an endless length. YouTube TV's live channels don't: they report a fixed
// length of many hours, so there it asks YouTube's own player when the page has one, and
// otherwise counts a saved channel (ctx.channel) as live, with the distance unknown. Elsewhere
// a finite length is a recording. Shared by the playback controls and the odds chart.
export const LIVE_FN = `const sbLive=(v,ctx)=>{const h=location.hostname,tv=h==='tv.youtube.com';
const p=/(^|\\.)youtube\\.com$/.test(h)?[...document.querySelectorAll('#movie_player,.html5-video-player')].find(x=>typeof x.getVideoData==='function'||typeof x.getProgressState==='function')||null:null;
let live=v.duration===Infinity?true:null,behind=null,ps=null;
if(live===null&&p&&p.getVideoData){try{const d=p.getVideoData();if(d&&typeof d.isLive==='boolean')live=d.isLive}catch(e){}}
if(live===null)live=tv?(ctx&&ctx.channel?true:null):false;
if(live===true){if(tv&&p&&p.getProgressState){try{ps=p.getProgressState()}catch(e){}}
 if(ps&&isFinite(ps.seekableEnd)&&isFinite(ps.current)&&ps.seekableEnd>0)behind=Math.max(0,Math.round(ps.seekableEnd-ps.current));
 else if(!tv&&v.seekable&&v.seekable.length)behind=Math.max(0,Math.round(v.seekable.end(v.seekable.length-1)-v.currentTime))}
return {live,behind,p}};`;
// Playback controls from the remote, run inside one stream's page. They work on the
// page's own <video>, so seeking, pausing and jumping to live behave the same on every
// service; YouTube's own player API is used when it's there. Captions: the CC button on
// YouTube, the captions button (or its "c" shortcut) on YouTube TV, and the video's own
// caption tracks elsewhere. A service whose captions live in a menu says so instead of
// opening a menu nobody can close from the couch. Returns a small status report.
export const PLAY_ACTIONS = ['back30', 'back10', 'toggle', 'fwd10', 'fwd30', 'live', 'cc', 'status'];
export const PLAY_JS = `(()=>{const act=__ACT__,ctx=__CTX__,diag=__DIAG__;${LIVE_FN}
const host=location.hostname,tvyt=host==='tv.youtube.com',yt=/(^|\\.)youtube\\.com$/.test(host)&&!tvyt?document.querySelector('#movie_player'):null;
const area=x=>{const r=x.getBoundingClientRect();return r.width*r.height};
const v=[...document.querySelectorAll('video')].filter(x=>x.readyState>0||x.currentSrc).sort((a,b)=>area(b)-area(a))[0];
if(!v)return JSON.stringify({ok:false,error:'No video is playing on that screen.'});
const range=()=>{const s=v.seekable;return s&&s.length?[s.start(0),s.end(s.length-1)]:[0,isFinite(v.duration)?v.duration:v.currentTime]};
const play=()=>{if(yt&&yt.playVideo)yt.playVideo();else{const q=v.play();if(q&&q.catch)q.catch(()=>{})}};
const seek=d=>{if(yt&&yt.seekTo&&yt.getCurrentTime){yt.seekTo(Math.max(0,yt.getCurrentTime()+d),true);return}const r=range();v.currentTime=Math.max(r[0],Math.min(r[1]-1,v.currentTime+d))};
const label=e=>(e.getAttribute('aria-label')||'')+' '+(e.getAttribute('title')||'');
const captions=()=>{
 if(yt){const b=document.querySelector('.ytp-subtitles-button');if(!b||b.getAttribute('aria-disabled')==='true')return 'none';b.click();return b.getAttribute('aria-pressed')==='true'?'on':'off'}
 if(tvyt){const b=[...document.querySelectorAll('button,[role=button]')].find(e=>/caption|subtitle/i.test(label(e))&&!/setting|audio|language|menu/i.test(label(e)));
  if(b){b.click();const p=b.getAttribute('aria-pressed');return p==='true'?'on':p==='false'?'off':'switched'}
  const t=document.activeElement||document.body,k={key:'c',code:'KeyC',keyCode:67,which:67,bubbles:true,cancelable:true};
  t.dispatchEvent(new KeyboardEvent('keydown',k));t.dispatchEvent(new KeyboardEvent('keyup',k));return 'switched'}
 const tr=[...v.textTracks].filter(t=>t.kind==='captions'||t.kind==='subtitles');
 if(!tr.length)return 'none';
 const on=tr.some(t=>t.mode==='showing');tr.forEach(t=>{t.mode='disabled'});if(!on)tr[0].mode='showing';return on?'off':'on'};
const out={ok:true};
if(act==='back30')seek(-30);else if(act==='back10')seek(-10);else if(act==='fwd10')seek(10);else if(act==='fwd30')seek(30);
else if(act==='toggle'){if(v.paused)play();else if(yt&&yt.pauseVideo)yt.pauseVideo();else v.pause()}
else if(act==='live'){const L=sbLive(v,ctx),badge=yt&&document.querySelector('.ytp-live-badge');
 // YouTube TV: its player's "Forward to live (SHIFT+n)" button, else that shortcut. Never a
 // control that just says "Live": that is also the Live tab of its menu, which leaves the game.
 const fwd=tvyt&&[...document.querySelectorAll('button,[role=button]')].find(e=>/^\\s*forward to live\\b/i.test(e.getAttribute('aria-label')||e.getAttribute('title')||e.textContent||''));
 if(badge&&L.live)badge.click();else if(tvyt&&L.p&&typeof L.p.seekToLiveHead==='function')L.p.seekToLiveHead();else if(fwd)fwd.click();
 else if(tvyt){const t=document.activeElement||document.body,k={key:'N',code:'KeyN',keyCode:78,which:78,shiftKey:true,bubbles:true,cancelable:true};t.dispatchEvent(new KeyboardEvent('keydown',k));t.dispatchEvent(new KeyboardEvent('keyup',k))}
 else{const r=range();v.currentTime=Math.max(r[0],r[1]-2)}if(v.paused)play()}
else if(act==='cc'){out.cc=captions();if(out.cc==='none'){out.ok=false;out.error="This service's captions can't be switched from the remote. Use its own CC menu."}}
const st=sbLive(v,ctx);out.live=st.live;out.behind=st.behind;out.paused=v.paused;
out.position=Math.round(v.currentTime);out.duration=st.live===false&&isFinite(v.duration)?Math.round(v.duration):null;
// Asked for by the remote's status check only: what this YouTube TV page offers for live state.
if(diag&&tvyt){const ps=st.p&&st.p.getProgressState?(()=>{try{return st.p.getProgressState()}catch(e){return null}})():null;
 out.diag={api:st.p?['getVideoData','getProgressState','isAtLiveHead','seekToLiveHead','getCurrentTime','getDuration'].filter(k=>typeof st.p[k]==='function'):null,
  progress:ps?Object.fromEntries(Object.entries(ps).filter(([k,x])=>typeof x==='number'||typeof x==='boolean')):null,
  seekable:v.seekable&&v.seekable.length?[v.seekable.start(0),v.seekable.end(v.seekable.length-1)].map(Math.round):null,
  buffered:v.buffered&&v.buffered.length?Math.round(v.buffered.end(v.buffered.length-1)):null,
  labels:[...document.querySelectorAll('button,[role=button],[aria-label]')].map(e=>((e.getAttribute('aria-label')||e.textContent||'').replace(/\\s+/g,' ').trim())).filter(t=>t&&t.length<50&&/\\blive\\b/i.test(t)).slice(0,8)}}
return JSON.stringify(out)})()`;

// A screen showing one of the saved channels is a live channel (YouTube TV's watch links
// carry extra settings after "?", so only the address before it counts).
const linkPath = u => String(u || '').split(/[?#]/)[0].replace(/\/+$/, '');
export function isSavedChannel(link, channels = config.channels) { const l = linkPath(link); return !!l && channels.some(c => linkPath(c.url) === l); }
export const playScript = (action, slot, diag = false) => PLAY_JS.replace('__ACT__', JSON.stringify(action))
  .replace('__CTX__', JSON.stringify({channel: isSavedChannel(slot?.link)})).replace('__DIAG__', String(!!diag));

// ---------- odds chart over each game ----------
const oddsLook = uid => ({corner: config.odds.corners?.[uid] || 'tl', size: ODDS_SIZES[config.odds.size] || 0.25});
// Runs inside a stream page: reports what it's playing (the media title the page gives
// Chrome, and how far behind live the video is) and draws or removes the chart. Built
// with DOM calls, not innerHTML, because YouTube's pages only accept trusted HTML.
export const ODDS_JS = `(()=>{const d=__DATA__;${LIVE_FN}
const md=navigator.mediaSession&&navigator.mediaSession.metadata;const title=md?String(md.title||''):'';
const seen=new Set(),cands=[],add=s=>{s=String(s||'').replace(/\\s+/g,' ').trim();if(s&&s.length<=120&&!seen.has(s)){seen.add(s);cands.push(s)}};
if(md){add(md.title);add(md.artist);add(md.album)}add(window.__wallOrigTitle);
const mre=/\\s(?:at|vs\\.?|v\\.?|@)\\s/i;
for(const e of document.querySelectorAll('[class*="title" i],[id*="title" i],[class*="metadata" i],[aria-label],h1,h2,h3')){if(cands.length>=14)break;const a=e.getAttribute('aria-label');const t=a&&!e.children.length?a:(e.children.length>8?'':e.textContent||'');if(t.length<=120&&mre.test(t))add(t)}
const area=x=>{const r=x.getBoundingClientRect();return r.width*r.height};
const v=[...document.querySelectorAll('video')].filter(x=>x.readyState>0||x.currentSrc).sort((a,b)=>area(b)-area(a))[0];
const behind=v?sbLive(v,null).behind:null;
const out=JSON.stringify({title,cands,behind,paused:v?v.paused:null});
let box=document.getElementById('sb-odds');
if(!d){if(box)box.remove();return out}
const NS='http://www.w3.org/2000/svg',el=(n,a,p)=>{const e=document.createElementNS(NS,n);for(const k in a)e.setAttribute(k,a[k]);if(p)p.appendChild(e);return e};
if(!box){box=document.createElement('div');box.id='sb-odds';box.style.cssText='position:fixed;z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .8s;filter:drop-shadow(0 2px 6px #000a)';document.documentElement.appendChild(box);requestAnimationFrame(()=>requestAnimationFrame(()=>{box.style.opacity='1'}))}
// A quarter of the window (220-560 screen points), whatever the zoom. Chrome's own zoom
// for a site (remembered per site, so every YouTube TV window shares it) shrinks the page's
// CSS pixels: outerWidth (screen points) / innerWidth (CSS px) is that zoom. A page that
// zooms itself with CSS zoom scales the chart too, so measure it and undo that as well.
const pz=outerWidth>0&&innerWidth>0&&outerWidth/innerWidth>.2&&outerWidth/innerWidth<10?outerWidth/innerWidth:1;
const f=d.size||.25,want=Math.round(Math.min(560*f/.25,Math.max(220*f/.25,innerWidth*pz*f))/pz);box.style.zoom='';box.style.width=want+'px';
const c=d.corner||'tl';box.style.left=c[1]==='l'?'1.6vw':'auto';box.style.right=c[1]==='r'?'1.6vw':'auto';box.style.top=c[0]==='t'?'2.4vh':'auto';box.style.bottom=c[0]==='b'?'2.4vh':'auto';
const got=box.getBoundingClientRect().width;if(got>0&&Math.abs(got/want-1)>.02)box.style.zoom=String(want/got);
const W=320,H=128,L=8,R=232,T=22,B=118,y=p=>B-(B-T)*p,x=f=>L+(R-L)*f;
const svg=el('svg',{viewBox:'0 0 '+W+' '+H,width:'100%',style:'display:block;overflow:visible'});
const g=el('linearGradient',{id:'sbog',x1:0,x2:1},el('defs',{},svg));el('stop',{offset:0,'stop-color':'#000','stop-opacity':.72},g);el('stop',{offset:1,'stop-color':'#000','stop-opacity':.38},g);
el('rect',{x:0,y:0,width:W,height:H,rx:10,fill:'url(#sbog)'},svg);
const t=el('text',{x:L,y:15,fill:'#cfd3d6','font-size':10.5,'font-weight':700,'letter-spacing':1.2,'font-family':'Helvetica Neue,Arial,sans-serif'},svg);t.textContent='WIN CHANCE'+(d.delay?'  ·  '+d.delay+'s delay':'');
el('line',{x1:L,x2:R,y1:y(.5),y2:y(.5),stroke:'#ffffff',"stroke-opacity":.18,'stroke-dasharray':'3 4'},svg);
const sides=[['away',p=>p],['home',p=>1-p]];
for(const[k,f]of sides){const s=d[k];if(!d.pts.length)continue;
 el('polyline',{points:d.pts.map(q=>x(q[0]).toFixed(1)+','+y(f(q[1])).toFixed(1)).join(' '),fill:'none',stroke:s.color,'stroke-width':2.4,'stroke-linejoin':'round','stroke-linecap':'round'},svg);
 const last=d.pts[d.pts.length-1],cy=y(f(last[1]));el('circle',{cx:x(last[0]),cy,r:3.4,fill:s.color},svg)}
const ya=y(d.away.p),yh=y(d.home.p),gap=26;let la=ya,lh=yh;if(Math.abs(la-lh)<gap){const m=(la+lh)/2,up=la<lh?-1:1;la=m+up*gap/2;lh=m-up*gap/2}
for(const[k,yy]of[['away',la],['home',lh]]){const s=d[k],pc=s.p<.005?'<1':s.p>.995?'>99':String(Math.round(s.p*100));
 const tx=el('text',{x:R+12,y:Math.max(T+8,Math.min(B+4,yy))+6,fill:s.color,'font-size':20,'font-weight':800,'font-family':'SF Pro Display,Helvetica Neue,Arial,sans-serif','font-variant-numeric':'tabular-nums'},svg);
 const a=el('tspan',{'font-size':12,'font-weight':700,dx:0},tx);a.textContent=s.abbr+' ';const b=el('tspan',{},tx);b.textContent=pc+'%'}
box.replaceChildren(svg);return out})()`;

// Every few seconds in Game day: ask each stream what it's showing, find that game and its
// market, and draw the chart with the delay applied. A stream that names no game (or one
// without a market) gets no chart. The game picked from the scoreboard is the fallback
// when a page doesn't say what it's playing.
const slotGame = new Map(); // slot uid -> {league, id} sent from the scoreboard
let oddsStatus = [], oddsBusy = false;
const oddsDraw = new Map(); // window id -> chart data from the last tick
const oddsDrawn = new Set(); // windows that may have a chart on them
// Which game a stream is showing. YouTube TV names the channel ("FOX 26", "NFL ST - CBS")
// rather than the game in its media title, so in order: any text on the page that reads like
// a matchup ("Jets at Patriots"), the game picked from the scoreboard for that screen, then
// the channel's network when exactly one game is live on it.
export function whichGame(report, hint, events) {
  const picked = () => { const e = hint && (events[hint.league] || []).find(ev => ev.id === hint.id); return e ? {found: {league: hint.league, event: e}, via: 'picked'} : null; };
  if (hint?.hand) { const p = picked(); if (p) return p; } // tied by hand on the remote: always wins
  for (const t of [report?.title, ...(Array.isArray(report?.cands) ? report.cands : [])]) {
    if (typeof t !== 'string' || !t) continue;
    const f = findEvent(t, events);
    if (f) return {found: f, via: t === report?.title ? 'title' : 'page'};
  }
  const p = picked(); if (p) return p;
  const nets = networksFor(report?.title);
  if (nets.length) {
    const live = Object.entries(events).flatMap(([league, list]) => (list || []).filter(e => e.state === 'in' && String(e.broadcast || '').split(/\s*[\/,|]\s*/).some(b => nets.includes(norm(b)))).map(event => ({league, event})));
    if (live.length === 1) return {found: live[0], via: 'network'};
  }
  return {found: null, via: null};
}
// Networks a channel title stands for: a saved channel's name and aliases ("FOX 26" → FOX),
// or the network after a dash ("NFL ST - CBS" → CBS).
function networksFor(title) {
  const t = String(title || '');
  if (!t) return [];
  const out = new Set([norm(t)]);
  const ch = config.channels.find(c => [c.name, ...(c.aliases || [])].some(a => norm(a) === norm(t)));
  if (ch) [ch.name, ...(ch.aliases || [])].forEach(a => out.add(norm(a)));
  const dash = t.split(/\s+-\s+/);
  if (dash.length > 1) out.add(norm(dash.at(-1)));
  return [...out].filter(Boolean);
}

// A game that runs past its time slot: YouTube TV's page moves on to the next scheduled
// program, so the matchup text vanishes or names the next game. Each screen keeps the game
// it was showing while that game is still live and the channel hasn't changed; a different
// game that is also live (a real channel change) still takes over.
const screenGame = new Map(); // slot uid -> {league, id, channel}
export function stickyGame(picked, memory, channel, events) {
  const was = memory && (events[memory.league] || []).find(e => e.id === memory.id);
  const keep = was && was.state === 'in' && memory.channel === channel;
  if (!keep) return picked;
  if (picked.found && picked.found.event.id !== was.id && (picked.found.event.state === 'in' || picked.via === 'picked')) return picked;
  return {found: {league: memory.league, event: was}, via: picked.found?.event.id === was.id ? picked.via : 'kept'};
}

async function oddsTick() {
  if (oddsBusy || process.platform !== 'darwin' || TESTING) return;
  oddsBusy = true;
  try {
    const on = config.odds.on && state.mode === 'grid';
    const shown = state.mode === 'grid' ? visibleSlots().filter(isGame) : [];
    const list = shown.map(s => ({uid: s.uid, id: state.windows[`slot:${s.uid}`]})).filter(x => x.id);
    const run = items => osa(`return JSON.stringify(arg.map(it=>{try{return chrome.windows.byId(it.id).activeTab.execute({javascript:it.js})}catch(e){return null}}))`, items).catch(() => []);
    if (!on) { // take any charts down once, then leave the pages alone
      oddsDraw.clear(); oddsStatus = [];
      if (oddsDrawn.size) { await run([...oddsDrawn].map(id => ({id, js: ODDS_JS.replace('__DATA__', 'null')}))); oddsDrawn.clear(); }
      return;
    }
    if (!list.length) { oddsStatus = []; return; }
    const payload = list.map(x => ({id: x.id, js: ODDS_JS.replace('__DATA__', JSON.stringify(oddsDraw.get(x.id) || null))}));
    list.forEach(x => oddsDrawn.add(x.id));
    const reports = await run(payload);
    const events = await todaysGames().catch(() => ({}));
    const status = [];
    await Promise.all(list.map(async (x, i) => {
      let r = null; try { r = JSON.parse(reports?.[i] || 'null'); } catch {}
      const screen = shown.findIndex(s => s.uid === x.uid) + 1;
      const picked = whichGame(r, slotGame.get(x.uid), events);
      const {found, via} = stickyGame(picked, screenGame.get(x.uid), r?.title || '', events);
      if (found) screenGame.set(x.uid, {league: found.league, id: found.event.id, channel: r?.title || ''});
      else screenGame.delete(x.uid);
      const uid = x.uid;
      if (!found) { oddsDraw.delete(x.id); status.push({screen, uid: x.uid, corner: oddsLook(x.uid).corner, hand: null, title: r?.title || '', seen: (r?.cands || []).slice(0, 4), game: null}); return; }
      const game = await liveGame(found.league, found.event).catch(() => null);
      const delay = config.odds.delay + (r?.behind > 3 ? r.behind : 0);
      const look = oddsLook(x.uid), base = game && chartData(game, delay);
      const data = base && {...base, ...look};
      if (data && look.corner !== 'off') oddsDraw.set(x.id, data); else oddsDraw.delete(x.id);
      const hintNow = slotGame.get(x.uid);
      status.push({screen, uid, corner: look.corner, hand: hintNow?.hand ? `${hintNow.league}:${hintNow.id}` : null, title: r?.title || '', via, game: found.event.teams.map(t => t.abbr).join(' @ '), league: found.league, chance: data ? {away: data.away.p, home: data.home.p} : null, behind: r?.behind ?? null, market: !!game});
    }));
    for (const id of [...oddsDraw.keys()]) if (!list.some(x => x.id === id)) oddsDraw.delete(id);
    for (const id of [...oddsDrawn]) if (!list.some(x => x.id === id)) oddsDrawn.delete(id);
    oddsStatus = status.sort((a, b) => a.screen - b.screen);
  } finally { oddsBusy = false; }
}

async function setMutes(list) {
  if (!list.length) return [];
  return osa(`const errs=[];for(const it of arg.list){try{chrome.windows.byId(it.id).activeTab.execute({javascript:arg.js.replace('__MUTED__',String(it.muted)).replace('__CLEAN__',String(arg.clean))});}catch(e){errs.push(String(e))}}return JSON.stringify(errs);`, {list, js: PAGE_JS, clean: state.clean && state.mode !== 'off'});
}

// ---------- clean screen: hide Dock + menu bar, park the pointer ----------
// Remember the user's own Dock/menu-bar settings before the first change and only
// ever restore exactly what was captured. If they can't be read, leave them alone.
const setDock = want => osa(`const d=Application('System Events').dockPreferences;const errs=[];if(arg.dock!==null){try{d.autohide=arg.dock}catch(e){errs.push(String(e))}}if(arg.menu!==null){try{d.autohideMenuBar=arg.menu}catch(e){errs.push(String(e))}}return JSON.stringify(errs);`, want, {chrome: false}).then(r => r || []);
async function setClean(on) {
  if (on) {
    if (!state.cleanPrev) {
      const prev = await osa(`const d=Application('System Events').dockPreferences;let menu=null;try{menu=d.autohideMenuBar()}catch(e){}return JSON.stringify({dock:d.autohide(),menu});`, null, {chrome: false}).catch(() => null);
      if (!isObj(prev) || typeof prev.dock !== 'boolean') return ['Could not read your Dock settings, so they were left alone. Allow control of System Events when macOS asks.'];
      state.cleanPrev = prev;
      await saveState(); // saved first, so a crash can still restore them on the next start
    }
    return setDock({dock: true, menu: state.cleanPrev.menu === null ? null : true});
  }
  if (!state.cleanPrev) return []; // nothing was changed, so nothing to restore
  const errs = await setDock(state.cleanPrev);
  if (!errs.length) state.cleanPrev = null;
  return errs;
}
const parkPointer = area => osa(`ObjC.import('CoreGraphics');$.CGWarpMouseCursorPosition({x:arg.x,y:arg.y});return 'true';`, {x: area.x + area.width - 2, y: Math.round(area.y + area.height / 2)}, {chrome: false});
let cleanApplied = null;

// ---------- applying state to the screen ----------
// The scoreboard on the TV runs in TV mode: no controls, sized to fill its window.
const resolveUrl = u => u.startsWith('local:') ? base + (u === 'local:/' ? '/?tv=1' : u.slice(6)) : u;
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const electionOn = () => !!config.election && localDay() <= config.election.until;
// Streaming services, plus the election page while it's offered.
// (A screen still set to it afterwards keeps the choice, showing the scores instead.)
const allServices = () => electionOn() ? [...config.services, {id: 'election', name: config.election.name, url: config.election.url}]
  : state.slots.some(s => s.service === 'election') ? [...config.services, {id: 'election', name: 'Election results (over)', url: 'local:/'}] : config.services;
const isGame = s => s.service !== 'sportsboard' && s.service !== 'election'; // screens with sound, odds and playback
const serviceUrl = s => s.link || (s.service === 'election' && !electionOn() ? 'local:/' : allServices().find(x => x.id === s.service)?.url) || 'about:blank';
const visibleSlots = () => state.slots.slice(0, LAYOUTS[state.layout]?.slots || 1);

function desiredWindows(area) {
  const want = [];
  if (state.mode === 'grid') {
    const plan = layoutPlan(state.layout, area, state.sidebar);
    // A black window behind the games hides the desktop and other apps in any spare space.
    want.push({key: 'backdrop', url: `${base}/backdrop`, rect: area});
    const show = electionOn() && state.panel !== 'scores' ? `?show=${state.panel}` : ''; // election results in the panel
    if (plan.scores) want.push({key: 'sidebar', url: `${base}/sidebar${show}`, rect: plan.scores});
    visibleSlots().forEach((s, i) => want.push({key: `slot:${s.uid}`, slot: s, url: resolveUrl(serviceUrl(s)), rect: state.solo === s.uid ? plan.canvas : plan.tiles[i]}));
  } else if (state.mode === 'sportsboard' || state.mode === 'election' || state.mode === 'houston') {
    // One window for all three, so switching between them is quick, and the Houston page
    // stays in a visible wall window, where Chrome never throttles it.
    want.push({key: 'main', url: state.mode === 'houston' ? `${base}/houston?tv=1` : state.mode === 'election' && electionOn() ? config.election.url : `${base}/?tv=1`, rect: area});
  } else if (state.mode === 'calm') {
    want.push({key: 'calm', url: `${base}/calm`, rect: area});
  }
  return want;
}

async function applyNow() {
  const warnings = [];
  if (process.platform !== 'darwin' || TESTING) { state.warnings = ['Window control only works on the Mac mini.']; await saveState(); return; }
  const clean = state.clean && state.mode !== 'off';
  let screen = await wallScreen();
  if (screen.missing) warnings.push(`The TV screen you picked (${state.display.name}) isn't connected, so the wall is on the main screen.`);
  const bars = clean && screen.primary; // the Dock and menu bar are only hidden for a wall on the main display
  if (bars !== cleanApplied) {
    let errs;
    try { errs = await setClean(bars); } catch (e) { errs = [e.message]; }
    if (errs.length) {
      warnings.push(errs.find(e => e.startsWith('Could not read')) || `Couldn't ${bars ? 'hide' : 'restore'} the Dock/menu bar: ${errs[0]}`);
      cleanApplied = null; // not applied: try again on the next change
    } else {
      cleanApplied = bars;
      await sleep(1200); // let macOS finish sliding the Dock/menu bar
      screen = await wallScreen(); // the usable area changed
    }
  }
  const area = screen.area;
  const live = new Set(await windowIds());
  // In clean mode the top row's title bars sit in a thin strip at the top of the
  // screen (macOS won't place windows above it), so lay the games out below that
  // strip; lower rows tuck their title bars under the window above.
  const tb = config.titlebar ?? 28;
  const want = desiredWindows(clean ? {...area, y: area.y + tb, height: area.height - tb} : area);
  if (clean) {
    for (const w of want) w.rect = {...w.rect, y: w.rect.y - tb, height: w.rect.height + tb};
    want.sort((a, b) => (a.key === 'backdrop' ? -1 : b.key === 'backdrop' ? 1 : b.rect.y - a.rect.y));
  }
  const wantKeys = new Set(want.map(w => w.key));
  for (const [key, id] of Object.entries(state.windows)) {
    if (!wantKeys.has(key) || !live.has(id)) {
      if (live.has(id)) await closeWindow(id).catch(() => {});
      delete state.windows[key]; delete state.windowUrls[key];
    }
  }
  for (const w of want) {
    try {
      let id = state.windows[w.key];
      if (id && state.windowUrls[w.key] !== w.url) { await setUrl(id, w.url); state.windowUrls[w.key] = w.url; }
      if (!id) { id = await openWindow(w.url); state.windows[w.key] = id; state.windowUrls[w.key] = w.url; }
      await setBounds(id, w.rect);
    } catch (e) { warnings.push(`Couldn't place ${w.key.replace('slot:', 'slot ')}: ${e.message}`); }
  }
  const order = want.map(w => state.windows[w.key]).filter(Boolean);
  const solo = state.solo && state.windows[`slot:${state.solo}`];
  stackOrder = solo ? [...order.filter(id => id !== solo), solo] : order;
  await raise(stackOrder).catch(() => {});
  // Streams that finish loading late can pop their window forward, and need the page
  // script (mutes, black frame, video-only YouTube); run both again shortly.
  for (const ms of [3000, 8000]) setTimeout(() => { lock = lock.then(applyAudio).then(keepStacking).catch(() => {}); }, ms);
  if (electionWindows().length) for (const ms of [4000, 12000]) setTimeout(() => { electionTick().catch(() => {}); }, ms); // size it for the TV once it has loaded
  if (bars) await parkPointer(area).catch(() => {});
  state.debug = {area, want: want.map(w => ({key: w.key, id: state.windows[w.key], rect: w.rect})),
    got: await osa(`return JSON.stringify(arg.map(id=>{try{const w=chrome.windows.byId(id);return {id,index:w.index(),b:w.bounds(),title:w.name(),url:w.activeTab.url()}}catch(e){return {id,err:String(e)}}}))`, order).catch(e => String(e))};
  // Where each wall window actually ended up (macOS may clamp what we asked for).
  const gotById = Object.fromEntries((Array.isArray(state.debug.got) ? state.debug.got : []).filter(g => g.b).map(g => [g.id, g.b]));
  state.actual = Object.fromEntries(want.map(w => [w.key, gotById[state.windows[w.key]] || w.rect]));
  const urlById = Object.fromEntries((Array.isArray(state.debug.got) ? state.debug.got : []).filter(g => g.url).map(g => [g.id, g.url]));
  state.windowOrigins = Object.fromEntries(want.filter(w => urlById[state.windows[w.key]]).map(w => [w.key, urlById[state.windows[w.key]]]));
  warnings.push(...await applyAudio());
  state.warnings = warnings;
  await saveState();
  scheduleMuteRefresh();
}

async function applyAudio() {
  bumpAudio(); // wakes the sound helper so it re-applies tab mutes right away
  if (state.mode === 'off') return [];
  const visible = state.mode === 'grid' ? visibleSlots().filter(isGame) : [];
  if (state.mode === 'grid' && state.audio !== 'none' && !visible.some(s => s.uid === state.audio)) state.audio = visible[0]?.uid || null;
  // With the helper, keep every page's own video unmuted and let Chrome's tab mute decide.
  const helper = helperActive();
  const list = Object.entries(state.windows).map(([key, id]) => {
    const slot = visible.find(s => `slot:${s.uid}` === key);
    return {id, muted: slot ? (helper ? false : slot.uid !== state.audio) : null};
  }).filter(x => x.id);
  try {
    const errs = await setMutes(list);
    if (errs?.some(e => /JavaScript|Apple ?Events|not allowed/i.test(e))) return ['To switch audio between games, turn on Chrome › View › Developer › Allow JavaScript from Apple Events (one time).'];
  } catch (e) { return [`Audio switching unavailable: ${e.message}`]; }
  return [];
}

// Streams sometimes recreate their video element, so re-apply mutes periodically.
async function keepStacking() {
  if (state.mode !== 'grid' || !state.windows.backdrop || stackOrder[0] !== state.windows.backdrop) return;
  await fixStacking(stackOrder).catch(() => {});
}

function scheduleMuteRefresh() {
  clearInterval(muteTimer);
  let tick = 0; // every 5s: check stacking; every 15s: also re-apply page mutes/titles
  if (state.mode !== 'off') muteTimer = setInterval(() => { lock = lock.then(() => (++tick % 3 ? null : applyAudio())).then(keepStacking).catch(() => {}); oddsTick().catch(e => console.error(`Odds chart: ${e.message}`)); }, 5000);
  else { oddsDraw.clear(); oddsDrawn.clear(); oddsStatus = []; }
}

// Every change to the wall (validate → commit → put it on screen → save) runs one at
// a time, so two phones can't interleave half-applied commands.
function exclusive(fn) {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}
const apply = () => exclusive(applyNow);

// ---------- sunrise & sunset (Calm's morning and evening) ----------
// Worked out here from latitude and longitude (the usual solar-position approximation,
// within a few minutes), so it needs no weather service.
const RAD = Math.PI / 180, DAY_MS = 86400000, J1970 = 2440588, J2000 = 2451545;
export function sunTimes(date, lat, lon) {
  const d = date.getTime() / DAY_MS - 0.5 + J1970 - J2000, lw = -lon * RAD, phi = lat * RAD;
  const n = Math.round(d - 0.0009 - lw / (2 * Math.PI));
  const ds = 0.0009 + lw / (2 * Math.PI) + n; // solar noon, approximately
  const M = RAD * (357.5291 + 0.98560028 * ds);
  const L = M + RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M)) + RAD * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(RAD * 23.4397) * Math.sin(L));
  const noon = J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  const cosW = (Math.sin(-0.833 * RAD) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (!(cosW > -1 && cosW < 1)) return null; // midnight sun or polar night: no sunrise that day
  const half = Math.acos(cosW) / (2 * Math.PI), at = j => new Date((j + 0.5 - J1970) * DAY_MS);
  return {rise: at(noon - half), set: at(noon + half)};
}
function validPlace(p) {
  if (!isObj(p) || typeof p.name !== 'string' || !Number.isFinite(p.lat) || !Number.isFinite(p.lon) || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) return null;
  return {name: p.name.trim().slice(0, 60) || 'Here', lat: Math.round(p.lat * 1e4) / 1e4, lon: Math.round(p.lon * 1e4) / 1e4};
}
// Without a city set on the remote: the main city of the Mac's time zone, from the tz
// database's zone.tab (macOS ships it). Close enough to set the rotation by.
let zonePlace = null;
const zoneReady = (async () => {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const row = (await readFile('/usr/share/zoneinfo/zone.tab', 'utf8')).split('\n').map(l => l.split('\t')).find(f => f[2] === tz);
    const m = row && /^([+-])(\d\d)(\d\d)(\d\d)?([+-])(\d{3})(\d\d)(\d\d)?$/.exec(row[1]);
    if (m) {
      const deg = (sign, d, mi, se) => (sign === '-' ? -1 : 1) * (Number(d) + Number(mi) / 60 + Number(se || 0) / 3600);
      zonePlace = validPlace({name: tz.split('/').pop().replace(/_/g, ' '), lat: deg(m[1], m[2], m[3], m[4]), lon: deg(m[5], m[6], m[7], m[8])});
    }
  } catch {}
})();
const placeNow = () => config.place ? {...config.place, auto: false} : zonePlace && {...zonePlace, auto: true};
// Look up a city or ZIP (Open-Meteo's free geocoder, no key), or take "lat, lon" as typed.
async function findPlace(q) {
  const ll = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(q);
  if (ll) return validPlace({name: `${Number(ll[1]).toFixed(2)}, ${Number(ll[2]).toFixed(2)}`, lat: Number(ll[1]), lon: Number(ll[2])});
  const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name=${encodeURIComponent(q)}`, {signal: AbortSignal.timeout(8000)});
  if (!r.ok) throw Error(`lookup failed (${r.status})`);
  const hit = (await r.json())?.results?.[0];
  return hit ? validPlace({name: [...new Set([hit.name, hit.admin1 || hit.country].filter(Boolean))].join(', '), lat: hit.latitude, lon: hit.longitude}) : null;
}

// Each rotation block and the minute of the day it starts today. Morning and evening move
// with sunrise and sunset, but always stay at least half an hour clear of their neighbors.
function calmBlocks(now = new Date()) {
  const toMin = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
  const blocks = [...(config.schedule || [])].map(b => ({...b, start: toMin(b.from)})).sort((a, b) => a.start - b.start);
  const place = placeNow();
  const noon = new Date(now); noon.setHours(12, 0, 0, 0);
  const sun = config.calmSun && place && sunTimes(noon, place.lat, place.lon);
  if (!sun) return {blocks, sun: null, place};
  const local = d => d.getHours() * 60 + d.getMinutes();
  const want = {sunrise: local(sun.rise), sunset: local(sun.set)};
  blocks.forEach((b, i) => {
    if (!b.sun) return;
    const lo = i > 0 ? blocks[i - 1].start + 30 : 0, hi = i < blocks.length - 1 ? blocks[i + 1].start - 30 : 1439;
    b.start = Math.max(lo, Math.min(hi, want[b.sun]));
  });
  return {blocks, sun: want, place};
}
const calmInfo = () => { const {blocks, sun, place} = calmBlocks(); return {on: config.calmSun, place, sunrise: sun?.sunrise ?? null, sunset: sun?.sunset ?? null, blocks: blocks.map(b => ({from: b.from, sun: b.sun || null, start: b.start}))}; };

// ---------- election results on the TV ----------
// Runs in a window showing the election page: lays it out 1280 wide and scales it to
// fill the window (readable from the couch), hides the scrollbar, and scrolls it slowly
// top to bottom and back, since nobody can scroll the TV. Safe to run again.
export const ELECTION_JS = `(()=>{const z=Math.max(.6,Math.min(3,innerWidth/1280));
document.documentElement.style.zoom=String(z);
if(window.__sbElection)return 'ok';window.__sbElection=1;
const st=document.createElement('style');st.textContent='html{scrollbar-width:none}html::-webkit-scrollbar{display:none}body{cursor:none}';document.head.appendChild(st);
const PAUSE_TOP=25000,PAUSE_END=12000,SPEED=45;let phase='top',t0=performance.now(),y0=0;
const max=()=>Math.max(0,document.documentElement.scrollHeight-innerHeight);
const step=now=>{const m=max();
if(phase==='top'){if(now-t0>PAUSE_TOP&&m>4){phase='down';t0=now;}}
else if(phase==='down'){const y=Math.min(m,(now-t0)/1000*SPEED);scrollTo(0,y);if(y>=m){phase='end';t0=now;}}
else if(now-t0>PAUSE_END){scrollTo({top:0,behavior:'smooth'});phase='top';t0=now;}
requestAnimationFrame(step)};
requestAnimationFrame(step);return 'ok';})()`;
const ELECTION_RELOAD = 5 * 60e3; // the tracker only loads its data when the page opens
let electionLoaded = new Map(); // window id -> when it was last (re)loaded by us
function electionWindows() {
  if (!electionOn()) return [];
  const keys = state.mode === 'election' ? ['main'] : state.mode === 'grid' ? visibleSlots().filter(s => s.service === 'election' && !s.link).map(s => `slot:${s.uid}`) : [];
  return keys.map(k => state.windows[k]).filter(Boolean);
}
let electionBusy = false;
async function electionTick() {
  if (process.platform !== 'darwin' || TESTING || electionBusy) return;
  electionBusy = true;
  try {
    const ids = electionWindows(), now = Date.now();
    for (const id of [...electionLoaded.keys()]) if (!ids.includes(id)) electionLoaded.delete(id);
    if (!ids.length) return;
    // A window that just started showing the page is fresh; reload the others every few minutes.
    const stale = ids.filter(id => electionLoaded.has(id) && now - electionLoaded.get(id) > ELECTION_RELOAD);
    for (const id of ids) if (!electionLoaded.has(id) || stale.includes(id)) electionLoaded.set(id, now);
    if (stale.length) {
      await osa(`for(const id of arg){try{chrome.windows.byId(id).activeTab.reload()}catch(e){}}return 'ok'`, stale).catch(() => {});
      await sleep(5000); // let the page load and fetch its data
    }
    await osa(`return JSON.stringify(arg.ids.map(id=>{try{return chrome.windows.byId(id).activeTab.execute({javascript:arg.js})}catch(e){return null}}))`, {ids, js: ELECTION_JS}).catch(() => {});
  } finally { electionBusy = false; }
}
setInterval(() => { electionTick().catch(() => {}); }, 30000).unref?.();

// The Houston view's optional timer: back to the mode it replaced once `minutes` are up.
export function houstonReturn(st, now = Date.now()) {
  if (st.mode !== 'houston' || !st.houstonUntil || now < Date.parse(st.houstonUntil)) return null;
  const prev = st.houstonPrev;
  return MODES.includes(prev) && prev !== 'houston' && (prev !== 'election' || electionOn()) ? prev : 'sportsboard';
}
setInterval(() => {
  if (!houstonReturn(state)) return;
  exclusive(async () => {
    const back = houstonReturn(state);
    if (!back) return;
    state = buildCandidate({mode: back});
    await applyNow().catch(async e => { state.warnings = [`The TV couldn't be updated: ${e.message}`]; await saveState(); });
  }).catch(e => console.error(`Houston timer: ${e.message}`));
}, 15000).unref?.();

// Election results for the scores panel: the races the tracker's results table shows, from
// its own data files (checked at most once a minute), with live counts from civicAPI laid
// over them whenever civicAPI's numbers are newer than the tracker's.
let electionCache = {at: 0, raw: null, stale: false};
const lastName = n => String(n || '').replace(/\([^)]*\)/g, ' ').replace(/,?\s+(jr|sr|ii|iii|iv)\.?\s*$/i, '').trim().split(/\s+/).pop() || '';
const pct = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
const STATE_NAMES = {AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia',
  FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina',
  SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming'};
const raceKey = s => String(s || '').toLowerCase().replace(/\./g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const partyOf = p => /^dem/i.test(p) ? 'D' : /^rep/i.test(p) ? 'R' : /^ind/i.test(p) ? 'I' : 'O';
// civicAPI's races, slimmed to what the panel needs and stamped with when we fetched them.
export function civicMerge(map, races, at) {
  for (const x of Array.isArray(races) ? races : []) {
    if (!isObj(x) || x.id == null || !Array.isArray(x.candidates)) continue;
    const cands = x.candidates.filter(isObj).map(c => ({name: String(c.name || ''), party: partyOf(c.party || ''), pct: Number(c.percent) || 0, votes: Number(c.votes) || 0, winner: c.winner === true}))
      .sort((a, b) => b.votes - a.votes || b.pct - a.pct).slice(0, 6);
    map.set(x.id, {id: x.id, key: raceKey(x.election_name), province: x.province || null, type: raceKey(x.type), reporting: Number(x.percent_reporting) || 0, cands, at});
  }
  return map;
}
// The civicAPI race for a tracker row: by its name, else the one race of that kind in the
// state (a "special" Senate race, say), else the race in the state with the same candidates.
function civicFind(index, want) {
  if (!index) return null;
  const hit = index.byKey.get(raceKey(want.name));
  if (hit) return hit;
  const inState = index.list.filter(x => x.province === want.province), names = want.names.map(n => lastName(n).toLowerCase()).filter(Boolean);
  const same = want.type ? inState.filter(x => x.type === raceKey(want.type)) : [];
  if (same.length === 1) return same[0];
  const has = x => names.length && names.every(n => x.cands.some(c => lastName(c.name).toLowerCase() === n));
  return (same.length ? same : inState).find(has) || null;
}
function withLive(row, live, since) {
  if (!live || !(live.at > since)) return [row, 0];
  const ln = n => lastName(n).toLowerCase();
  // By name first (Alaska lists its Republican senator as nonpartisan), then the party's leader.
  const named = name => ln(name) ? live.cands.filter(c => ln(c.name) === ln(name)) : [];
  const pick = (party, name) => named(name).find(c => c.party === party) || named(name)[0] || live.cands.find(c => c.party === party) || null;
  const d = pick(row.other === 'I' ? 'I' : 'D', row.dem), r = pick('R', row.rep);
  if (!d && !r) return [row, 0];
  const win = live.cands.find(c => c.winner), counted = live.cands.some(c => c.votes > 0);
  const call = win && win === d ? (row.other === 'I' ? 'I' : 'D') : win && win === r ? 'R' : null;
  return [{...row, dem: d?.name || row.dem, rep: r?.name || row.rep,
    ...(counted ? {res_d: d ? d.pct : null, res_r: r ? r.pct : null, reporting: live.reporting} : {}),
    call: call || row.call}, live.at];
}
export function electionBoard(d, live = null) {
  const arr = x => Array.isArray(x) ? x.filter(isObj) : [];
  const updated = Object.entries(isObj(d.sources) ? d.sources : {}).filter(([k]) => ['control', 'senate', 'governors', 'tx_statewide', 'harris'].includes(k))
    .map(([, v]) => Date.parse(v?.updated)).filter(Number.isFinite).sort((a, b) => b - a)[0] || 0;
  const list = Array.isArray(live) ? live : [], index = list.length ? {list, byKey: new Map(list.map(x => [x.key, x]))} : null;
  let liveAt = 0;
  const lay = (row, name, province, type) => {
    const [out, at] = withLive(row, civicFind(index, {name, province, type, names: [row.dem, row.rep]}), updated);
    liveAt = Math.max(liveAt, at);
    return out;
  };
  const state = r => STATE_NAMES[r.state] || r.state;
  const senateRows = arr(d.senate).map(r => lay(r, `${state(r)} US Senate`, r.state, 'US Senate'));
  const race = (kind, where, r, close) => ({kind, where, close: close || '',
    d: {name: lastName(r.dem), party: r.other === 'I' ? 'I' : 'D', pct: pct(r.res_d)},
    r: {name: lastName(r.rep), party: 'R', pct: pct(r.res_r)},
    reporting: Number.isFinite(r.reporting) ? Math.round(r.reporting) : null, call: ['D', 'R', 'I'].includes(r.call) ? r.call : null});
  const races = [
    ...senateRows.filter(senateShown).map(r => race('Senate', r.state, r, r.close_ct)),
    ...arr(d.governors).filter(govShown).map(r => race('Gov', r.state, lay(r, `${state(r)} Governor`, r.state, 'Governor'), r.close_ct)),
    ...arr(d.tx_statewide).filter(r => !['U.S. Senate', 'Governor'].includes(r.office))
      .map(r => race('TX', r.office, lay(r, `Texas ${String(r.office || '').replace(/^Lt\.\s*/, 'Lieutenant ')}`, 'TX'), '7:00 PM')),
    ...arr(d.harris).filter(r => !/Senate/.test(r.race || ''))
      .map(r => race('Harris', r.race, lay(r, `Harris ${/^County\b/.test(r.race || '') ? '' : 'County '}${String(r.race || '').replace(/\bPct\.?/, 'Precinct')}`, 'TX'), '7:00 PM'))
  ];
  const sen = arr(d.control).find(r => r.chamber === 'Senate') || {};
  const calls = c => senateRows.filter(r => r.call === c).length, called = calls('D') + calls('R') + calls('I');
  const senate = Number.isFinite(sen.d_not_up) ? {d: sen.d_not_up + calls('D'), r: sen.r_not_up + calls('R'), i: calls('I'), called, pending: senateRows.length - called, majority: sen.majority || 51} : null;
  const newest = Math.max(updated, liveAt);
  return {updated: newest ? new Date(newest).toISOString() : null, liveAt: liveAt ? new Date(liveAt).toISOString() : null, senate, races};
}

// civicAPI (civicapi.org): free, no key, every race's count and call as they come in. One
// search covers the U.S. Senate races, one per state the governor and statewide offices
// (a single nationwide one is too big to get through on election night), one Harris County.
// Each takes 10–60 s tonight and about half fail (502), often instantly, so they run two at
// a time in the background (60 s at most each), only while a panel is showing them: a search that worked runs
// again in 2 minutes, one that failed is retried in 30 s, and the panel keeps what it has.
const CIVIC = 'https://civicapi.org/api/v2/race/search';
const CIVIC_AGAIN = 120e3, CIVIC_RETRY = 30e3;
const senateShown = r => !/^Solid/.test(r.cook || ''), govShown = r => !/^(Solid|Likely)/.test(r.cook || '');
export function civicSearches(raw = {}) {
  const arr = x => Array.isArray(x) ? x.filter(isObj) : [];
  const states = [...new Set([...(arr(raw.tx_statewide).length ? ['TX'] : []), ...arr(raw.governors).filter(govShown).map(r => r.state)])].filter(st => /^[A-Z]{2}$/.test(st || ''));
  return [{what: 'Senate', election_type: 'General', district: 'null', limit: '200'}, // federal races with no district: the Senate
    ...states.map(st => ({what: st, province: st, election_type: 'Statewide', limit: '300'})),
    ...(arr(raw.harris).length ? [{what: 'Harris County', query: 'Harris County', province: 'TX', limit: '100'}] : [])];
}
let civic = {races: new Map(), ok: 0, searches: {}, due: {}, failing: new Set(), busy: new Set()}, electionAsked = 0;
const electionDay = () => config.election.date || localDay(new Date(Date.parse(`${config.election.until}T12:00:00`) - 864e5));
async function civicCycle() {
  if (TESTING || civic.busy.size >= 2 || !electionOn() || Date.now() - electionAsked > 10 * 60e3) return; // two at a time, so one stuck search doesn't hold up the rest
  const {what, ...s} = civicSearches(electionCache.raw || {}).find(x => !civic.busy.has(x.what) && !(civic.due[x.what] > Date.now())) || {};
  if (!what) return;
  civic.busy.add(what);
  const t0 = Date.now(), day = electionDay();
  try {
    const q = new URLSearchParams({country: 'US', ...s, startDate: day, endDate: day});
    const r = await fetch(`${CIVIC}?${q}`, {headers: {Accept: 'application/json'}, signal: AbortSignal.timeout(60e3)});
    if (!r.ok) throw Error(`answered ${r.status}`);
    const races = (await r.json()).races;
    civicMerge(civic.races, races, Date.now());
    civic.ok = Date.now(); civic.due[what] = Date.now() + CIVIC_AGAIN;
    civic.searches[what] = `${Array.isArray(races) ? races.length : 0} races in ${Math.round((Date.now() - t0) / 1000)} s`;
    if (civic.failing.delete(what)) console.log(`civicAPI ${what}: answering again`);
  } catch (e) {
    civic.due[what] = Date.now() + CIVIC_RETRY;
    civic.searches[what] = `failed after ${Math.round((Date.now() - t0) / 1000)} s: ${e.message}`;
    if (!civic.failing.has(what)) console.error(`civicAPI ${what}: ${e.message}; retrying every ${CIVIC_RETRY / 1000} s`);
    civic.failing.add(what);
  } finally { civic.busy.delete(what); }
}
setInterval(() => { civicCycle().catch(() => {}); }, 5e3).unref?.();

async function electionData() {
  electionAsked = Date.now();
  civicCycle().catch(() => {});
  const dir = new URL('data/', config.election.url);
  if (!electionCache.raw || Date.now() - electionCache.at >= 60000) {
    try {
      const out = {};
      await Promise.all(['control', 'senate', 'governors', 'tx_statewide', 'harris', 'sources'].map(async id => {
        const r = await fetch(new URL(`${id}.json?v=${Date.now()}`, dir), {signal: AbortSignal.timeout(8000)});
        if (!r.ok) throw Error(`${id}: ${r.status}`);
        out[id] = await r.json();
      }));
      electionCache = {at: Date.now(), raw: out, stale: false};
    } catch (e) {
      if (!electionCache.raw) throw e;
      electionCache = {...electionCache, at: Date.now() - 30000, stale: true}; // keep the last good, retry soon
    }
  }
  return {...electionBoard(electionCache.raw, [...civic.races.values()]), source: dir.hostname, stale: electionCache.stale,
    live: {source: 'civicAPI', ok: civic.ok ? new Date(civic.ok).toISOString() : null, retrying: [...civic.failing], races: civic.races.size, searches: civic.searches}};
}

// ---------- calm scenes ----------
export const sceneCategory = s => s.category || (s.type === 'aerial' ? 'Apple Aerials' : 'My scenes');

// YouTube scenes the TV couldn't play (the player's error code), so the remote can say
// why and "Now showing" tells the truth. Forgotten after two hours, like on the TV.
const calmBroken = new Map(); // scene id -> {code, at}
const BROKEN_FOR = 2 * 3600e3;
function brokenIds() {
  for (const [id, b] of calmBroken) if (Date.now() - b.at > BROKEN_FOR) calmBroken.delete(id);
  return new Set(calmBroken.keys());
}
export const brokenReason = code => code === 101 || code === 150 ? 'its owner only lets it play on YouTube itself'
  : code === 100 ? 'it’s private, removed or doesn’t exist' : code === 2 ? 'the link isn’t a valid video' : 'YouTube’s player couldn’t play it here';
// The last YouTube scene that loaded but wouldn't start by itself (see calm.js).
let calmStuck = null; // {id, name, state, fixed, hidden, at}
const stuckNow = () => calmStuck && Date.now() - calmStuck.at < 30 * 60e3 && calmStuck.fixed !== 'nudged' ? calmStuck : null;
const brokenList = () => [...brokenIds()].map(id => ({id, name: config.scenes.find(s => s.id === id)?.name?.trim() || id, code: calmBroken.get(id).code, reason: brokenReason(calmBroken.get(id).code)}));
// Ask YouTube before adding a scene. oEmbed answers 401 when the owner blocks playing the
// video on other sites and 404 when it's private or gone; anything else (or no answer) lets
// it through, and the TV still reports a scene that won't play.
export async function checkVideo(video, get = fetch) {
  try {
    const r = await get(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${video}`)}`, {signal: AbortSignal.timeout(6000)});
    if (r.status === 401 || r.status === 403) return {ok: false, error: 'That video’s owner only lets it play on YouTube itself, so Calm can’t show it. Try another video.'};
    if (r.status === 404 || r.status === 400) return {ok: false, error: 'That video is private, removed or doesn’t exist.'};
    if (r.ok) { const d = await r.json().catch(() => ({})); return {ok: true, title: typeof d.title === 'string' ? d.title : ''}; }
  } catch {}
  return {ok: true};
}

// Pick the scene to show now: a pinned scene, a pinned category ("cat:<name>"),
// or the time-of-day schedule. Scenes the TV reported as unplayable are skipped; if
// that leaves a pin with nothing to play, the time-of-day rotation stands in for it.
function sceneNow(now = new Date(), skip = brokenIds()) {
  const scenes = config.scenes;
  const pin = state.calm.pinned;
  let pool;
  const rotation = () => {
    const mins = now.getHours() * 60 + now.getMinutes();
    const {blocks} = calmBlocks(now);
    const block = blocks.filter(b => b.start <= mins).pop() || blocks[blocks.length - 1];
    return (block?.scenes || []).filter(id => scenes.some(s => s.id === id));
  };
  if (pin?.startsWith('cat:')) pool = scenes.filter(s => sceneCategory(s) === pin.slice(4)).map(s => s.id);
  else if (pin && scenes.some(s => s.id === pin)) pool = [pin];
  else pool = rotation();
  let playable = pool.filter(id => !skip.has(id));
  if (!playable.length && pin) playable = rotation().filter(id => !skip.has(id));
  if (!playable.length) return scenes.find(s => s.type === 'aerial' && !s.filter) || scenes.find(s => !skip.has(s.id)) || null;
  const slot = Math.floor(now.getTime() / 60000 / (config.rotateMinutes || 20));
  return scenes.find(s => s.id === playable[slot % playable.length]);
}

let aerialCache = null;
async function aerials() {
  const AERIAL_ROOT = aerialRoot();
  if (aerialCache && aerialCache.root === AERIAL_ROOT && Date.now() - aerialCache.at < 300000) return aerialCache.list;
  let entries = {};
  try { entries = JSON.parse(await readFile(path.join(AERIAL_ROOT, 'entries.json'), 'utf8')); } catch {}
  const catNames = {};
  const walk = cats => (cats || []).forEach(c => { catNames[c.id] = [c.localizedNameKey, c.name, c.localizedDescriptionKey].filter(Boolean).join(' '); walk(c.subcategories); });
  walk(entries.categories);
  const list = [];
  for (const a of entries.assets || []) {
    for (const dir of ['4KSDR240FPS', '4KSDR', '4KHDR', '2KSDR240FPS']) {
      const file = path.join(AERIAL_ROOT, dir, `${a.id}.mov`);
      try { await stat(file); } catch { continue; }
      const tags = [a.accessibilityLabel, a.localizedNameKey, ...(a.categories || []).map(c => catNames[c] || ''), ...(a.subcategories || []).map(c => catNames[c] || '')].join(' ');
      list.push({id: a.id, label: a.accessibilityLabel || a.localizedNameKey || 'Aerial', tags, file});
      break;
    }
  }
  aerialCache = {at: Date.now(), root: AERIAL_ROOT, list};
  return list;
}

function youtubeId(input) {
  const s = String(input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1, 12);
    if (/youtube\.com$/.test(u.hostname)) return u.searchParams.get('v') || u.pathname.match(/\/(?:live|embed|shorts)\/([\w-]{11})/)?.[1] || null;
  } catch {}
  return null;
}

// ---------- update & restart ----------
const APP_DIR = fileURLToPath(new URL('.', import.meta.url));
// Running under the autostart LaunchAgent (it sets SPORTSBOARD_NODE; launchd names the job)?
// Only then does exiting mean "restart": launchd starts it again right away.
const underService = () => !!process.env.SPORTSBOARD_NODE || /sportsboard/i.test(process.env.XPC_SERVICE_NAME || '');
let restarting = false;
const BOOT = Date.now(); // tells the remote a restart has finished
function runUpdate() {
  return new Promise(resolve => execFile('/bin/zsh', ['./update.sh'], {cwd: APP_DIR, timeout: 180000}, async (err, stdout) => {
    await writeFile(path.join(APP_DIR, '.last-update-check'), '').catch(() => {}); // start.sh needn't check again
    const text = String(stdout || '').trim().split('\n').filter(Boolean).pop() || (err ? `Update check failed: ${err.message}` : '');
    resolve(text.slice(0, 300));
  }));
}
const versionBelow = (v, min) => { const a = v.split('.').map(Number), b = min.split('.').map(Number); for (let i = 0; i < 2; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); } return false; };

// ---------- HTTP ----------
function lanAddresses(port) {
  try { return Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => `http://${i.address}:${port}/remote`); }
  catch { return []; } // only used to suggest a phone URL; never worth failing the request
}
class BadRequest extends Error { constructor(m, status = 400) { super(m); this.status = status; } }
const bad = (m, status) => { throw new BadRequest(m, status); };
const MAX_SLOTS = 4;
const GAME_LEAGUES = {NFL: 1, NCAAF: 1, MLB: 1, NBA: 1, NHL: 1};
const privateIp = ip => /^(::1|127\.|::ffff:127\.|10\.|::ffff:10\.|192\.168\.|::ffff:192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:172\.(1[6-9]|2\d|3[01])\.|fe80:|fc|fd|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/i.test(ip || '');
// Changes only from the home network, and only from pages served by this server.
export function localWrite(req) {
  const origin = req.headers.origin;
  let sameOrigin = !origin;
  if (origin) { try { sameOrigin = new URL(origin).host === req.headers.host; } catch { sameOrigin = false; } }
  return privateIp(req.socket.remoteAddress) && sameOrigin;
}
const publicState = () => { const {windows, windowUrls, windowOrigins, cleanPrev, ...rest} = state; return rest; };
function send(res, code, body) { res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(body)); }
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 20000) bad('Request too large', 413); chunks.push(c); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { bad('Invalid JSON'); }
  if (!isObj(body)) bad('Expected a JSON object');
  return body;
}
const validUrl = u => { try { const x = new URL(u); return ['http:', 'https:'].includes(x.protocol); } catch { return false; } };

// Build the complete next state from a change request without touching the live
// state. Anything invalid throws, so a rejected request changes nothing.
const PATCH_KEYS = new Set(['mode', 'layout', 'sidebar', 'panel', 'clean', 'display', 'slots', 'audio', 'solo', 'calm', 'minutes']);
const MODES = ['off', 'grid', 'sportsboard', 'calm', 'election', 'houston'];
function buildCandidate(p, from = state) {
  if (!isObj(p)) bad('Expected a JSON object');
  for (const k of Object.keys(p)) if (!PATCH_KEYS.has(k)) bad(`Unknown setting: ${k}`);
  const next = {...from, calm: {...from.calm}, slots: from.slots.map(s => ({...s}))};
  if (p.mode !== undefined) {
    if (!MODES.includes(p.mode)) bad('Bad mode');
    if (p.mode === 'election' && !electionOn()) bad('Election results are only offered on election night.');
    if (p.mode === 'grid' && from.mode !== 'grid') next.gridSince = new Date().toISOString();
    // The Houston view remembers the mode it replaced, to go back to it (by hand or after
    // `minutes`); any other mode ends its timer.
    if (p.mode === 'houston' && from.mode !== 'houston') next.houstonPrev = from.mode;
    if (p.mode !== 'houston') next.houstonUntil = null;
    next.mode = p.mode;
  }
  if (p.minutes !== undefined) {
    if (next.mode !== 'houston') bad('minutes goes with the Houston view');
    if (p.minutes === null || p.minutes === 0) next.houstonUntil = null;
    else if (!Number.isInteger(p.minutes) || p.minutes < 1 || p.minutes > 720) bad('minutes must be a whole number from 1 to 720');
    else next.houstonUntil = new Date(Date.now() + p.minutes * 60e3).toISOString();
  }
  if (p.layout !== undefined) { if (typeof p.layout !== 'string' || !Object.hasOwn(LAYOUTS, p.layout)) bad('Bad layout'); next.layout = p.layout; }
  for (const k of ['sidebar', 'clean']) if (p[k] !== undefined) { if (typeof p[k] !== 'boolean') bad(`${k} must be true or false`); next[k] = p[k]; }
  if (p.panel !== undefined) { if (!['scores', 'election', 'both'].includes(p.panel)) bad('The panel shows scores, election or both'); next.panel = p.panel; }
  if (p.display !== undefined) {
    const d = p.display;
    if (d === null) next.display = null;
    else if (!isObj(d) || !Number.isInteger(d.id) || d.id < 0 || d.id > 0xFFFFFFFF || typeof d.name !== 'string' || d.name.length > 80) bad('Bad screen choice');
    else next.display = {id: d.id, name: d.name.trim()};
  }
  if (p.slots !== undefined) {
    if (!Array.isArray(p.slots) || p.slots.length > MAX_SLOTS) bad(`Use up to ${MAX_SLOTS} screens`);
    const given = new Set(p.slots.map(s => s?.uid).filter(Boolean)), seen = new Set();
    next.slots = p.slots.map(s => {
      if (!isObj(s)) bad('Bad screen');
      if (typeof s.service !== 'string' || !allServices().some(x => x.id === s.service)) bad('Unknown service');
      if (s.link != null && typeof s.link !== 'string') bad('Bad link');
      const link = (s.link || '').trim();
      if (link && !validUrl(link)) bad('Links must start with http:// or https://');
      let id = s.uid;
      if (id == null || id === '') { do id = uid(); while (given.has(id) || seen.has(id)); }
      else if (typeof id !== 'string' || !/^[a-z0-9]{1,12}$/.test(id)) bad('Bad screen id');
      if (seen.has(id)) bad('Two screens have the same id');
      seen.add(id);
      return {uid: id, service: s.service, link};
    });
  }
  const uids = new Set(next.slots.map(s => s.uid));
  if (p.audio !== undefined) { if (p.audio === null || p.audio === 'none' || uids.has(p.audio)) next.audio = p.audio; else bad('Unknown screen for sound'); }
  if (p.solo !== undefined) { if (p.solo === null || uids.has(p.solo)) next.solo = p.solo; else bad('Unknown screen'); }
  const visible = new Set(next.slots.slice(0, LAYOUTS[next.layout].slots).map(s => s.uid));
  if (next.solo && !visible.has(next.solo)) next.solo = null;
  if (next.audio && next.audio !== 'none' && !uids.has(next.audio)) next.audio = null;
  if (p.calm !== undefined) {
    if (!isObj(p.calm)) bad('Bad calm settings');
    for (const k of Object.keys(p.calm)) if (!['pinned', 'clock', 'sound', 'names'].includes(k)) bad(`Unknown calm setting: ${k}`);
    if (p.calm.pinned !== undefined) {
      const pin = p.calm.pinned;
      if (pin === null || pin === '') next.calm.pinned = null;
      else if (typeof pin !== 'string') bad('Bad scene');
      else {
        const ok = pin.startsWith('cat:') ? config.scenes.some(sc => sceneCategory(sc) === pin.slice(4)) : config.scenes.some(sc => sc.id === pin);
        if (!ok) bad('Unknown scene');
        next.calm.pinned = pin;
      }
    }
    for (const k of ['clock', 'sound', 'names']) if (p.calm[k] !== undefined) { if (typeof p.calm[k] !== 'boolean') bad(`${k} must be true or false`); next.calm[k] = p.calm[k]; }
  }
  return next;
}

export async function handleWall(req, res, url, port) {
  const p = url.pathname;
  if (!(p.startsWith('/api/wall') || p.startsWith('/aerial/'))) return false;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  await zoneReady;
  try {
    const getOnly = p === '/api/wall/audio' || p === '/api/wall/calm' || p === '/api/wall/election' || p.startsWith('/aerial/');
    const allowed = p === '/api/wall' ? ['GET', 'POST'] : getOnly ? ['GET', 'HEAD'] : ['POST'];
    if (!allowed.includes(req.method)) { res.setHeader('Allow', allowed.join(', ')); send(res, 405, {error: 'Method not allowed'}); return true; }
    if (req.method === 'POST') {
      if (!localWrite(req)) { send(res, 403, {error: 'Forbidden'}); return true; }
    }
    if (p === '/api/wall' && req.method === 'GET') {
      send(res, 200, {keptAwake: keepingAwake(), odds: {...config.odds, screens: oddsStatus, scores: config.odds.on ? scoresHealth() : null}, state: publicState(), soundHelper: helperActive(), helperVersion, canRestart: underService(), started: BOOT, calmTimes: calmInfo(), calmBroken: brokenList(), calmStuck: stuckNow(), election: electionOn() ? {name: config.election.name, url: config.election.url} : null, services: allServices(), channels: config.channels, scenes: config.scenes, layouts: LAYOUTS, scene: sceneNow(), remoteUrls: lanAddresses(port), aerialCount: (await aerials()).length,
        displays: (await listDisplays(20000)).map(({id, name, primary, frame}) => ({id, name, primary, width: Math.round(frame.width), height: Math.round(frame.height)}))});
    } else if (p === '/api/wall/audio') {
      // Only the Sportsboard Sound extension counts as "the helper is running".
      if (req.headers['x-sportsboard-helper'] === '1' || /^chrome-extension:\/\//.test(req.headers.origin || '')) {
        helperSeen = Date.now();
        helperVersion = String(req.headers['x-sportsboard-helper-version'] || '').slice(0, 12);
      }
      const since = Number(url.searchParams.get('v'));
      if (url.searchParams.has('wait') && since === audioVersion && audioWaiters.size < 16) {
        await new Promise(resolve => { const done = () => { clearTimeout(t); audioWaiters.delete(done); resolve(); }; const t = setTimeout(done, 25000); audioWaiters.add(done); req.on('close', done); });
      }
      if (!res.writableEnded && !res.destroyed) send(res, 200, audioPlan());
    } else if (p === '/api/wall' && req.method === 'POST') {
      const body = await readBody(req);
      await exclusive(async () => {
        const next = buildCandidate(body); // throws (and changes nothing) if invalid
        for (const sl of next.slots) { const was = state.slots.find(x => x.uid === sl.uid); if (!was || was.link !== sl.link || was.service !== sl.service) slotGame.delete(sl.uid); }
        const moved = JSON.stringify(next.display ?? null) !== JSON.stringify(state.display ?? null);
        state = next;
        const calmOnly = !moved && state.mode === 'calm' && state.windows.calm && (state.clean && state.mode !== 'off' && wallOnMain) === cleanApplied;
        if (calmOnly) await saveState();
        else await applyNow().catch(async e => { state.warnings = [`The TV couldn't be updated: ${e.message}`]; await saveState(); });
      });
      send(res, 200, {state: publicState(), scene: sceneNow()});
    } else if (p === '/api/wall/channel' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.remove) {
        config.channels = config.channels.filter(c => c.id !== b.remove);
      } else {
        const name = String(b.name || '').trim().slice(0, 30);
        if (!name) return send(res, 400, {error: 'Give the channel a name, e.g. FS1.'}), true;
        let link = String(b.url || '').trim();
        if (!link && b.slot) {
          const id = state.windows[`slot:${b.slot}`];
          if (!id) return send(res, 400, {error: 'That screen isn\'t open on the TV right now.'}), true;
          link = await osa(`return JSON.stringify(chrome.windows.byId(arg).activeTab.url())`, id);
        }
        if (!validUrl(link)) return send(res, 400, {error: 'Couldn\'t read a channel link from that screen.'}), true;
        const aliases = String(b.aliases || '').split(',').map(a => a.trim()).filter(Boolean).slice(0, 8);
        const id = norm(name).toLowerCase().slice(0, 20) || uid();
        config.channels = config.channels.filter(c => c.id !== id).concat({id, name, aliases, url: link});
      }
      await saveConfig();
      send(res, 200, {channels: config.channels});
    } else if (p === '/api/wall/playback' && req.method === 'POST') {
      // Rewind, fast-forward, pause, live and captions for one screen: the one you're
      // listening to unless the remote names another (its playback target).
      const b = await readBody(req);
      if (!PLAY_ACTIONS.includes(b.action)) return send(res, 400, {error: 'Unknown playback control.'}), true;
      if (b.screen != null && typeof b.screen !== 'string') return send(res, 400, {error: 'Bad screen.'}), true;
      if (state.mode !== 'grid') return send(res, 409, {error: 'Playback controls work in Game day.'}), true;
      const shown = visibleSlots(), uid = b.screen ?? state.audio, slot = shown.find(s => s.uid === uid);
      if (!slot || !isGame(slot)) return send(res, 409, {error: b.screen != null ? 'That screen isn\'t showing a game right now.' : 'Pick a screen to control: one with sound (🔊), or a screen number under Playback.'}), true;
      const id = state.windows[`slot:${uid}`];
      if (!id || process.platform !== 'darwin' || TESTING) return send(res, 409, {error: 'That screen isn\'t open on the TV right now.'}), true;
      let d;
      try { d = await osa(`return chrome.windows.byId(arg.id).activeTab.execute({javascript: arg.js});`, {id, js: playScript(b.action, slot, b.diag === true && b.action === 'status')}); }
      catch (e) {
        return send(res, 502, {error: /JavaScript|Apple ?Events|not allowed/i.test(e.message) ? 'Turn on Chrome › View › Developer › Allow JavaScript from Apple Events on the Mini.' : 'That screen didn\'t respond.'}), true;
      }
      if (!isObj(d)) return send(res, 502, {error: 'That screen didn\'t respond.'}), true;
      send(res, d.ok ? 200 : 422, {...d, screen: shown.indexOf(slot) + 1});
    } else if (p === '/api/wall/wake' && req.method === 'POST') {
      // Wake the screen from the remote, as moving the mouse would (caffeinate -u reports user
      // activity), for a TV that lost the picture while the display slept.
      if (TESTING || process.platform !== 'darwin') return send(res, 200, {ok: true}), true;
      execFile('/usr/bin/caffeinate', ['-u', '-t', '5'], () => {});
      keepAwake(state.mode !== 'off');
      send(res, 200, {ok: true, keptAwake: keepingAwake()});
    } else if (p === '/api/wall/zoom' && req.method === 'POST') {
      // ⌘0 for the wall: the Sound helper resets Chrome's zoom on the game windows. Chrome
      // keeps zoom per site, so this fixes every window of that site.
      if (state.mode !== 'grid') return send(res, 409, {error: 'Reset zoom works in Game day.'}), true;
      if (!helperActive()) return send(res, 409, {error: 'This needs the Sportsboard Sound helper in Chrome on the Mini (see the manual). Until then: click a game window and press ⌘0.'}), true;
      if (!/^(\d+)\.(\d+)/.test(helperVersion) || versionBelow(helperVersion, '1.2')) return send(res, 409, {error: 'Update the Sound helper first: on the Mini open chrome://extensions and click ⟳ on the Sportsboard Sound card, then try again.'}), true;
      zoomReset = {n: zoomReset.n + 1, at: Date.now()};
      bumpAudio();
      send(res, 200, {ok: true});
    } else if (p === '/api/wall/restart' && req.method === 'POST') {
      // Restart Sportsboard.command from the remote: update (kept only if its tests pass),
      // then exit; the autostart service starts the new version. Wall windows stay open.
      if (TESTING || process.platform !== 'darwin' || !underService()) return send(res, 409, {error: 'Restart from the remote only works when Sportsboard runs as the autostart service. On the Mini, double-click Restart Sportsboard.command.'}), true;
      if (restarting) return send(res, 409, {error: 'Already restarting…'}), true;
      restarting = true;
      const update = await runUpdate();
      send(res, 200, {ok: true, update});
      setTimeout(async () => { await Promise.all([...writeChains.values()]).catch(() => {}); process.exit(0); }, 800);
    } else if (p === '/api/wall/sun' && req.method === 'POST') {
      // Calm by sunrise and sunset: on/off, and the city it's for (null: the time zone's).
      const b = await readBody(req);
      if (b.on !== undefined && typeof b.on !== 'boolean') return send(res, 400, {error: 'on must be true or false'}), true;
      let place = config.place;
      if (b.place === null) place = null;
      else if (b.place !== undefined) {
        const q = typeof b.place === 'string' ? b.place.trim() : '';
        if (q.length < 2 || q.length > 80) return send(res, 400, {error: 'Type a city or ZIP code.'}), true;
        try { place = await findPlace(q); } catch { return send(res, 502, {error: 'Couldn’t look that up right now. Try again, or type latitude, longitude.'}), true; }
        if (!place) return send(res, 404, {error: `Couldn’t find “${q}”. Try a city name, a ZIP code, or latitude, longitude.`}), true;
      }
      if (b.on !== undefined) config.calmSun = b.on;
      config.place = place;
      await saveConfig();
      send(res, 200, {calmTimes: calmInfo(), scene: sceneNow()});
    } else if (p === '/api/wall/odds' && req.method === 'POST') {
      // Chart on/off and its delay, from the remote.
      const b = await readBody(req);
      const next = {...config.odds};
      if (b.on !== undefined) { if (typeof b.on !== 'boolean') return send(res, 400, {error: 'on must be true or false'}), true; next.on = b.on; }
      if (b.delay !== undefined) { if (!Number.isFinite(b.delay)) return send(res, 400, {error: 'Bad delay'}), true; next.delay = b.delay; }
      if (b.nudge !== undefined) { if (!Number.isFinite(b.nudge) || Math.abs(b.nudge) > 60) return send(res, 400, {error: 'Bad delay'}), true; next.delay += b.nudge; }
      if (b.link !== undefined) { // tie a screen to a game by hand (null unties it)
        if (!isObj(b.link) || typeof b.link.screen !== 'string' || !state.slots.some(sl => sl.uid === b.link.screen)) return send(res, 400, {error: 'Unknown screen'}), true;
        const g = b.link.game;
        if (g === null) slotGame.delete(b.link.screen);
        else if (isObj(g) && Object.hasOwn(GAME_LEAGUES, g.league) && /^\d{1,15}$/.test(String(g.id || ''))) slotGame.set(b.link.screen, {league: g.league, id: String(g.id), hand: true});
        else return send(res, 400, {error: 'Bad game'}), true;
      }
      if (b.size !== undefined) { if (!Object.hasOwn(ODDS_SIZES, b.size)) return send(res, 400, {error: 'Size must be S, M or L'}), true; next.size = b.size; }
      if (b.corner !== undefined) { // move (or hide) the chart on one screen
        if (!isObj(b.corner) || typeof b.corner.screen !== 'string' || !state.slots.some(sl => sl.uid === b.corner.screen)) return send(res, 400, {error: 'Unknown screen'}), true;
        if (!ODDS_CORNERS.includes(b.corner.corner)) return send(res, 400, {error: 'Pick a corner'}), true;
        const live = new Set(state.slots.map(sl => sl.uid));
        next.corners = Object.fromEntries(Object.entries({...next.corners, [b.corner.screen]: b.corner.corner}).filter(([k, v]) => live.has(k) && v !== 'tl'));
      }
      next.delay = Math.max(0, Math.min(120, Math.round(next.delay)));
      config.odds = next;
      // Redraw what's already up with the new place and size now, not on the next price tick.
      for (const sl of state.slots) {
        const id = state.windows[`slot:${sl.uid}`], d = id && oddsDraw.get(id);
        if (!d) continue;
        const look = oddsLook(sl.uid);
        if (look.corner === 'off') oddsDraw.delete(id); else oddsDraw.set(id, {...d, ...look});
      }
      await saveConfig();
      if (!next.on) oddsDraw.clear();
      oddsTick().catch(() => {});
      send(res, 200, {odds: {...config.odds, screens: oddsStatus, scores: config.odds.on ? scoresHealth() : null}});
    } else if (p === '/api/wall/watch' && req.method === 'POST') {
      const b = await readBody(req);
      const slotIndex = Number(b.slot);
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex > 3) return send(res, 400, {error: 'Pick screen 1–4.'}), true;
      let target = null;
      // What a game's chip opens is the network the listing gives (a saved channel) or the
      // streaming app, never the game itself: `kind` lets the remote say so.
      if (b.channel) { const ch = config.channels.find(c => c.id === b.channel); if (ch) target = {service: 'youtubetv', link: ch.url, label: ch.name, kind: 'channel'}; }
      else if (b.broadcast) { target = resolveBroadcast(b.broadcast); if (target) target.kind = target.link ? 'network' : 'service'; }
      if (!target) return send(res, 404, {error: `No saved channel for ${String(b.broadcast || 'that').slice(0, 40)}. Tune a screen to it in YouTube TV, then tap 💾 on that screen in the remote.`}), true;
      await exclusive(async () => {
        const slots = state.slots.map(s => ({...s}));
        while (slots.length <= slotIndex) slots.push({service: 'youtubetv', link: ''});
        slots[slotIndex] = {...slots[slotIndex], service: target.service, link: target.link};
        const layout = LAYOUTS[state.layout].slots <= slotIndex ? fitLayout(slotIndex + 1) : state.layout;
        const next = buildCandidate({slots, layout, mode: 'grid'});
        const picked = next.slots[slotIndex].uid;
        next.audio = picked;
        // Remember which game this was, for the odds chart (if the page doesn't say).
        if (isObj(b.game) && Object.hasOwn(GAME_LEAGUES, b.game.league) && /^\d{1,15}$/.test(String(b.game.id || ''))) slotGame.set(picked, {league: b.game.league, id: String(b.game.id)});
        else slotGame.delete(picked);
        if (next.solo && next.solo !== picked) next.solo = null;
        state = next;
        await applyNow().catch(async e => { state.warnings = [`The TV couldn't be updated: ${e.message}`]; await saveState(); });
      });
      send(res, 200, {state: publicState(), label: target.label, kind: target.kind, screen: slotIndex + 1});
    } else if (p === '/api/wall/scene' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.remove) {
        config.scenes = config.scenes.filter(s => s.id !== b.remove || s.type === 'aerial');
        const pin = state.calm.pinned;
        if (pin && (pin.startsWith('cat:') ? !config.scenes.some(sc => sceneCategory(sc) === pin.slice(4)) : !config.scenes.some(sc => sc.id === pin))) {
          state = {...state, calm: {...state.calm, pinned: null}};
          await saveState();
        }
      } else {
        const video = youtubeId(b.url);
        if (!video) return send(res, 400, {error: 'Paste a YouTube video or live-stream link.'}), true;
        const check = TESTING ? {ok: true} : await checkVideo(video);
        if (!check.ok) return send(res, 422, {error: check.error}), true;
        const name = (String(b.name || '').trim() || check.title || 'My scene').slice(0, 40).trim();
        const id = `yt-${video}`;
        calmBroken.delete(id); // added again: give it another try
        config.scenes = config.scenes.filter(s => s.id !== id).concat({id, name, type: 'youtube', video, category: 'My scenes'});
        if (b.when && config.schedule) {
          const block = config.schedule.find(x => x.from === b.when);
          if (block && !block.scenes.includes(id)) block.scenes.push(id);
        }
      }
      let added = null;
      if (!b.remove) {
        added = config.scenes[config.scenes.length - 1];
        // "Pin only" while Calm is up: play it now, which is what adding it was for.
        if (!b.when && state.mode === 'calm') { state = {...state, calm: {...state.calm, pinned: added.id}}; await saveState(); }
      }
      await saveConfig();
      send(res, 200, {scenes: config.scenes, added: added && {id: added.id, name: added.name, playing: state.calm.pinned === added.id}});
    } else if (p === '/api/wall/calm/broken' && req.method === 'POST') {
      // The Calm page reports a YouTube scene its player refused (error code from the player).
      const b = await readBody(req);
      const scene = config.scenes.find(s => s.id === b.scene && s.type === 'youtube');
      if (!scene || !Number.isInteger(b.code) || b.code < 0 || b.code > 9999) return send(res, 400, {error: 'Bad report'}), true;
      if (!calmBroken.has(scene.id)) console.error(`Calm: "${scene.name.trim()}" (${scene.video}) won't play: YouTube error ${b.code}`);
      calmBroken.set(scene.id, {code: b.code, at: Date.now()});
      send(res, 200, {ok: true});
    } else if (p === '/api/wall/election') {
      if (!electionOn()) return send(res, 404, {error: 'Election results are only offered on election night.'}), true;
      try { send(res, 200, await electionData()); } catch (e) { send(res, 502, {error: `Couldn't load the election results (${e.message}).`}); }
    } else if (p === '/api/wall/calm/stuck' && req.method === 'POST') {
      // The Calm page reports a video that sat paused: whether a nudge or muting got it going,
      // and whether its window was covered (Chrome pauses video it can't see).
      const b = await readBody(req);
      const scene = config.scenes.find(s => s.id === b.scene && s.type === 'youtube');
      if (!scene || !Number.isInteger(b.state) || b.state < -2 || b.state > 9 || ![null, 'nudged', 'muted'].includes(b.fixed ?? null) || typeof (b.hidden ?? false) !== 'boolean') return send(res, 400, {error: 'Bad report'}), true;
      calmStuck = {id: scene.id, name: scene.name.trim(), state: b.state, fixed: b.fixed ?? null, hidden: !!b.hidden, at: Date.now()};
      console.error(`Calm: "${calmStuck.name}" sat paused (player state ${b.state}${b.hidden ? ', window covered' : ''}); ${b.fixed === 'nudged' ? 'started after a nudge' : b.fixed === 'muted' ? 'playing muted' : 'still not playing'}`);
      send(res, 200, {ok: true});
    } else if (p === '/api/wall/calm') {
      const skip = new Set([...String(url.searchParams.get('skip') || '').split(',').filter(Boolean).slice(0, 300), ...brokenIds()]);
      const scene = sceneNow(new Date(), skip);
      const out = {scene, clock: state.calm.clock, sound: state.calm.sound, names: state.calm.names, mode: state.mode};
      if (scene?.type === 'aerial' || url.searchParams.has('aerials')) {
        const re = scene?.type === 'aerial' && scene.filter ? new RegExp(scene.filter, 'i') : null;
        const all = await aerials();
        const picked = re ? all.filter(a => re.test(a.tags)) : all;
        out.aerials = (picked.length ? picked : all).map(({id, label}) => ({id, label}));
      }
      send(res, 200, out);
    } else if (p.startsWith('/aerial/')) {
      const id = p.slice(8).replace(/\.mov$/, '');
      const item = /^[A-F0-9-]{36}$/i.test(id) && (await aerials()).find(a => a.id === id);
      let size;
      try { if (item) ({size} = await stat(item.file)); } catch {}
      if (!item || size === undefined) { send(res, 404, {error: 'Not found'}); return true; }
      const headers = {'Content-Type': 'video/quicktime', 'Accept-Ranges': 'bytes'};
      let start = 0, end = size - 1, status = 200;
      const header = req.headers.range;
      if (header) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
        if (m && (m[1] || m[2])) {
          if (!m[1]) start = Math.max(0, size - Number(m[2]));        // last N bytes
          else { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), size - 1); }
          if (start >= size || start > end || (!m[1] && Number(m[2]) === 0)) {
            res.writeHead(416, {...headers, 'Content-Range': `bytes */${size}`}); res.end(); return true;
          }
          status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
        } // anything else (e.g. multiple ranges) is ignored and the whole file is sent
      }
      res.writeHead(status, {...headers, 'Content-Length': end - start + 1});
      if (req.method === 'HEAD' || size === 0) { res.end(); return true; }
      const stream = createReadStream(item.file, {start, end});
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } else send(res, 404, {error: 'Not found'});
  } catch (e) {
    if (!(e instanceof BadRequest)) console.error(new Date().toISOString(), 'wall request failed', req.method, p, e?.stack || e);
    if (!res.headersSent) send(res, e instanceof BadRequest ? e.status : 500, {error: e instanceof BadRequest ? e.message : 'Something went wrong on the Mini'});
    else res.destroy();
  }
  return true;
}
