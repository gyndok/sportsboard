// Alexa: a custom skill ("Alexa, tell Sportsboard to switch to game day") that talks to this
// server through one public address, Tailscale Funnel on the path /alexa. Nothing else of
// Sportsboard is reachable from the internet, and /alexa answers only requests that Amazon
// signed for this skill (its ID is saved from the remote's keys box), sent in the last 150
// seconds. Commands go through Sportsboard's own API on 127.0.0.1, so they get the same checks
// as the remote. Node built-ins only.
import crypto, {X509Certificate} from 'node:crypto';
import tls from 'node:tls';
import {secret} from './houston.mjs';
import {LAYOUTS, isSavedChannel} from './wall.mjs';

const TESTING = !!process.env.NODE_TEST_CONTEXT;
export const isAlexaPath = p => p === '/alexa' || p.startsWith('/alexa/');

// ---------- the one door to the internet ----------
// Tailscale Funnel hands requests to Sportsboard from 127.0.0.1, so they would pass the
// "home network only" checks everywhere else. Funnel marks them (Tailscale-Funnel-Request) and
// says where they came from (X-Forwarded-For): any such request is turned away unless it's for
// /alexa, even if the Funnel was set up wider than that.
const privateIp = ip => /^(::1|127\.|::ffff:127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fe80:|fc|fd|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/i.test(String(ip || '').trim());
export function fromInternet(req) {
  if (req.headers['tailscale-funnel-request']) return true;
  const fwd = req.headers['x-forwarded-for'];
  return !!fwd && String(fwd).split(',').some(ip => !privateIp(ip));
}

// ---------- is this really Alexa? ----------
// Amazon's rules for a skill on your own server: the certificate chain comes from
// https://s3.amazonaws.com/echo.api/…, is valid now, names echo-api.amazon.com and leads to a
// trusted root; its key signed the exact request body (Signature-256, SHA-256); and the
// request's timestamp is within 150 seconds. Tests swap in their own root and clock.
export const trust = {roots: null, now: () => Date.now(), fetchChain: async url => {
  const r = await fetch(url, {signal: AbortSignal.timeout(5000)});
  if (!r.ok) throw Error(`certificate download answered ${r.status}`);
  return r.text();
}};
export function certUrlOk(u) {
  let url;
  try { url = new URL(u); } catch { return false; }
  return url.protocol === 'https:' && url.hostname.toLowerCase() === 's3.amazonaws.com' && (url.port === '' || url.port === '443') && url.pathname.startsWith('/echo.api/');
}
const chains = new Map(); // certificate URL -> {certs, at}
let rootSet = null;
function roots() {
  if (trust.roots) return trust.roots.map(p => new X509Certificate(p));
  return (rootSet ||= tls.rootCertificates.map(p => { try { return new X509Certificate(p); } catch { return null; } }).filter(Boolean));
}
export function checkChain(pem, now = trust.now()) {
  const certs = (String(pem).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || []).map(p => new X509Certificate(p));
  if (!certs.length) throw Error('no certificate');
  const valid = c => Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo);
  const leaf = certs[0];
  if (!valid(leaf)) throw Error('certificate expired or not yet valid');
  if (!String(leaf.subjectAltName || '').split(/,\s*/).includes('DNS:echo-api.amazon.com')) throw Error('certificate is not for echo-api.amazon.com');
  // A trusted root may appear in the chain as a cross-signed copy (Amazon's does: "Amazon Root
  // CA 1" signed by an older Starfield root that Node no longer trusts). The same name and key
  // as a trusted root is that root.
  const key = c => c.publicKey.export({type: 'spki', format: 'der'}).toString('base64');
  const anchors = roots(), trusted = c => anchors.some(r => r.fingerprint256 === c.fingerprint256 || (r.subject === c.subject && key(r) === key(c)));
  for (let i = 0; i < certs.length; i++) {
    const c = certs[i];
    if (i > 0 && (!c.ca || !valid(c))) throw Error('bad intermediate certificate');
    if (trusted(c)) return leaf;
    const up = certs[i + 1];
    if (up) { if (!c.checkIssued(up) || !c.verify(up.publicKey)) throw Error('broken certificate chain'); continue; }
    if (anchors.some(r => c.checkIssued(r) && c.verify(r.publicKey) && valid(r))) return leaf;
  }
  throw Error('certificate chain does not lead to a trusted root');
}
export async function verifyAlexa(headers, raw, now = trust.now()) {
  const url = headers['signaturecertchainurl'], sig = headers['signature-256'];
  if (!url || !sig) throw Error('unsigned request');
  if (!certUrlOk(url)) throw Error('certificate is not Amazon\'s');
  let hit = chains.get(url);
  if (!hit || now - hit.at > 86400e3) { hit = {pem: await trust.fetchChain(url), at: now}; chains.set(url, hit); }
  const leaf = checkChain(hit.pem, now);
  if (!crypto.verify('sha256', raw, leaf.publicKey, Buffer.from(String(sig), 'base64'))) throw Error('signature does not match');
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { throw Error('not JSON'); }
  const at = Date.parse(body?.request?.timestamp);
  if (!Number.isFinite(at) || Math.abs(now - at) > 150e3) throw Error('request too old');
  return body;
}

// ---------- what Alexa can do ----------
// Words for each mode, and for playback, as the skill's model lists them (their ids are what
// the API takes). Saved channels become the channel words, from the remote's list.
export const MODE_WORDS = {
  grid: ['game day', 'games', 'the games', 'game mode', 'the wall'],
  sportsboard: ['scoreboard', 'the scoreboard', 'scores', 'the board', 'the scores'],
  houston: ['Houston view', 'Houston', 'the Houston view', 'the dashboard', 'dashboard', 'the Houston dashboard'],
  calm: ['calm', 'calm mode', 'scenery', 'relax mode', 'the screensaver', 'aerials']
};
const MODE_NAMES = {grid: 'Game day', sportsboard: 'The scoreboard', houston: 'The Houston view', calm: 'Calm'};
export const PLAY_WORDS = {
  pause: ['pause', 'pause it', 'hold on', 'freeze'], play: ['play', 'resume', 'unpause', 'keep playing'],
  back30: ['rewind', 'go back', 'rewind thirty seconds', 'back thirty seconds', 'go back thirty seconds'],
  back10: ['back ten seconds', 'rewind ten seconds', 'go back ten seconds', 'back a little'],
  fwd10: ['skip ahead', 'forward ten seconds', 'skip ten seconds'], fwd30: ['fast forward', 'skip thirty seconds', 'forward thirty seconds'],
  live: ['go to live', 'jump to live', 'go live', 'catch up', 'back to live'], cc: ['captions', 'subtitles', 'closed captions', 'turn captions on or off']
};
const speakable = s => String(s || '').replace(/\+/g, ' plus').replace(/&/g, ' and ').replace(/\([^)]*\)/g, ' ').replace(/[^\p{L}\p{N}' .]/gu, ' ').replace(/\s+/g, ' ').trim();
// Words for a saved channel: "CBS (KHOU 11)" → CBS, plus "KHOU 11" and the channel's aliases.
export function channelWords(c) {
  const main = speakable(c.name) || speakable(c.id);
  const inside = [...String(c.name || '').matchAll(/\(([^)]*)\)/g)].map(m => speakable(m[1]));
  const seen = new Set([main.toLowerCase()]), syn = [];
  for (const w of [...inside, ...(c.aliases || []).map(speakable)]) if (w && !seen.has(w.toLowerCase())) { seen.add(w.toLowerCase()); syn.push(w); } // "GOLF" and "Golf" are one word to Alexa
  return {main, syn};
}
const norm = s => speakable(s).toLowerCase().replace(/^the /, '');

// The interaction model to paste into the Alexa developer console (Build › JSON Editor).
export function skillModel(channels = []) {
  const slotType = (name, entries) => ({name, values: entries.map(([id, words]) => ({id, name: {value: words[0], synonyms: words.slice(1)}}))});
  // Each word belongs to one channel only: a word an earlier channel already uses is left out.
  const used = new Set(), chan = [];
  for (const c of channels.filter(c => c && c.id && c.name)) {
    const w = channelWords(c);
    if (used.has(w.main.toLowerCase())) continue;
    const words = [w.main, ...w.syn.filter(x => !used.has(x.toLowerCase()))];
    words.forEach(x => used.add(x.toLowerCase()));
    chan.push([c.id, words]);
  }
  const model = {interactionModel: {languageModel: {
    invocationName: 'sports board',
    intents: [
      {name: 'ModeIntent', slots: [{name: 'mode', type: 'MODE'}], samples: ['switch to {mode}', 'show {mode}', 'put on {mode}', 'go to {mode}', 'turn on {mode}', 'change to {mode}', '{mode}', 'start {mode}']},
      {name: 'OffIntent', slots: [], samples: ['turn off', 'turn it off', 'turn off the wall', 'turn the wall off', 'shut it off', 'shut down the wall', 'go dark']},
      {name: 'ChannelIntent', slots: [{name: 'channel', type: 'CHANNEL'}, {name: 'screen', type: 'AMAZON.NUMBER'}],
        samples: ['put {channel} on screen {screen}', 'show {channel} on screen {screen}', 'tune screen {screen} to {channel}', 'switch screen {screen} to {channel}', 'put screen {screen} on {channel}',
          '{channel} on screen {screen}', 'put on {channel}', 'watch {channel}', 'put {channel} on', 'switch to the {channel} channel', 'turn on {channel}']},
      {name: 'SoundIntent', slots: [{name: 'screen', type: 'AMAZON.NUMBER'}],
        samples: ['give screen {screen} the sound', 'sound on screen {screen}', 'switch the sound to screen {screen}', 'listen to screen {screen}', 'play the sound from screen {screen}', 'unmute screen {screen}', 'audio on screen {screen}']},
      {name: 'PlaybackIntent', slots: [{name: 'action', type: 'PLAYBACK'}, {name: 'screen', type: 'AMAZON.NUMBER'}],
        samples: ['{action}', '{action} screen {screen}', '{action} on screen {screen}', '{action} the game', 'to {action}']},
      {name: 'OddsOnIntent', slots: [], samples: ['turn on the odds', 'show the odds', 'show the odds chart', 'turn on the odds chart', 'show the win chances']},
      {name: 'OddsOffIntent', slots: [], samples: ['turn off the odds', 'hide the odds', 'hide the odds chart', 'turn off the odds chart', 'hide the win chances']},
      {name: 'WakeIntent', slots: [], samples: ['wake the screen', 'wake up', 'wake up the TV', 'wake the TV', 'the TV says no signal', 'fix the picture']},
      {name: 'ScoreIntent', slots: [{name: 'team', type: 'AMAZON.SportsTeam'}],
        samples: ["what's the {team} score", 'what is the {team} score', 'how are the {team} doing', "what's the score of the {team} game", 'score of the {team} game', 'did the {team} win', 'when do the {team} play', 'how did the {team} do']},
      {name: 'GamesIntent', slots: [], samples: ['what games are on', 'what games are live', "what's live", 'what games are on today', 'who is playing', 'what are the scores']},
      {name: 'StatusIntent', slots: [], samples: ["what's on the TV", "what's showing", 'what is on the TV', "what's on the screens", "what's on"]},
      {name: 'AMAZON.PauseIntent', samples: []}, {name: 'AMAZON.ResumeIntent', samples: []},
      {name: 'AMAZON.HelpIntent', samples: []}, {name: 'AMAZON.CancelIntent', samples: []}, {name: 'AMAZON.StopIntent', samples: []},
      {name: 'AMAZON.NavigateHomeIntent', samples: []}, {name: 'AMAZON.FallbackIntent', samples: []}
    ],
    types: [slotType('MODE', Object.entries(MODE_WORDS)), slotType('PLAYBACK', Object.entries(PLAY_WORDS)),
      slotType('CHANNEL', chan.length ? chan : [['none', ['no saved channels']]])]
  }}};
  for (const i of model.interactionModel.languageModel.intents) i.samples = (i.samples || []).map(x => x.toLowerCase()); // Alexa's safest form
  return model;
}

// A slot's meaning: the id Alexa matched from the model, else the words spoken.
function slot(intent, name) {
  const s = intent?.slots?.[name];
  if (!s) return {};
  const res = (s.resolutions?.resolutionsPerAuthority || []).find(a => a?.status?.code === 'ER_SUCCESS_MATCH');
  return {id: res?.values?.[0]?.value?.id || null, said: typeof s.value === 'string' ? s.value : null};
}
const pickId = (said, table) => { const n = norm(said); return Object.entries(table).find(([, words]) => words.some(w => norm(w) === n))?.[0] || null; };

// A game in a sentence, for "what's the Rockets score".
const clock = d => new Date(d).toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'});
function inPlay(status) { const m = String(status || '').match(/^(\d{1,2}:\d{2})\s*-\s*(.+)$/); return m ? `${m[1]} left in the ${m[2].replace(/ (quarter|qtr)$/i, '').trim()}` : String(status || '').trim(); }
export function gameLine(e) {
  const [a, h] = e.teams || [];
  if (!a || !h) return null;
  const an = a.short || a.name, hn = h.short || h.name, as = Number(a.score), hs = Number(h.score);
  if (e.state === 'pre') return `The ${an} play the ${hn} at ${clock(e.date)}.`;
  if (e.state === 'in') {
    if (as === hs) return `The ${an} and the ${hn} are tied at ${as}, ${inPlay(e.status)}.`;
    const [lead, trail, ls, ts] = as > hs ? [an, hn, as, hs] : [hn, an, hs, as];
    return `The ${lead} lead the ${trail} ${ls} to ${ts}, ${inPlay(e.status)}.`;
  }
  if (as === hs) return `The ${an} and the ${hn} finished tied at ${as}.`;
  const [win, lose, ws, lsc] = as > hs ? [an, hn, as, hs] : [hn, an, hs, as];
  return `Final: the ${win} beat the ${lose} ${ws} to ${lsc}.`;
}
export function findTeamGame(events, team) {
  const t = norm(team);
  if (!t) return null;
  const all = Object.values(events || {}).flat().filter(Boolean);
  const hits = all.filter(e => (e.teams || []).some(x => [x.name, x.short, x.abbr].some(n => n && (norm(n) === t || norm(x.name).endsWith(' ' + t) || norm(x.name).startsWith(t + ' ')))));
  const rank = {in: 0, pre: 1, post: 2};
  return hits.sort((x, y) => (rank[x.state] ?? 3) - (rank[y.state] ?? 3))[0] || null;
}

// Last request, for the remote's Alexa line.
let lastHeard = null;
export const alexaHeard = () => lastHeard;

// ---------- answering ----------
const speak = (text, end = true, reprompt) => ({version: '1.0', response: {outputSpeech: {type: 'PlainText', text},
  ...(reprompt ? {reprompt: {outputSpeech: {type: 'PlainText', text: reprompt}}} : {}), shouldEndSession: end}});
const HELP = 'You can say: switch to game day, the Houston view, calm, or turn off. Put ESPN on screen two. Give screen one the sound. Pause, rewind, or go to live. Or ask for a team\'s score.';

export async function answer(body, {port, games, skillId}) {
  const req = body?.request || {};
  const appId = body?.context?.System?.application?.applicationId || body?.session?.application?.applicationId;
  if (!skillId) return speak('Sportsboard doesn\'t know this skill yet. On the remote, paste the skill ID under keys, then try again.');
  if (appId !== skillId) return null; // not his skill: refused by the caller
  if (req.type === 'LaunchRequest') return speak('Sportsboard here. What should I put on?', false, HELP);
  if (req.type === 'SessionEndedRequest') return {version: '1.0', response: {}};
  if (req.type !== 'IntentRequest') return speak('Sorry, I can\'t do that.');
  const intent = req.intent || {}, name = intent.name;
  // Sportsboard's own API, as the remote uses it (only on 127.0.0.1). A change that takes
  // longer than Alexa will wait is still made; Alexa just says it's on it.
  const api = async (path, payload) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, payload === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(d.error || 'That didn\'t work.');
    return d;
  };
  const soon = (p, said) => Promise.race([p.then(() => said), new Promise(r => setTimeout(() => r('On it.'), 5000))]);
  const wall = () => api('/api/wall');
  const screenUid = async n => {
    const w = await wall(), shown = w.state.slots.slice(0, LAYOUTS[w.state.layout]?.slots || 1);
    if (!Number.isInteger(n) || n < 1 || n > shown.length) throw Error(`There's no screen ${Number.isFinite(n) ? n : ''} right now.`.replace('  ', ' '));
    return {uid: shown[n - 1].uid, w};
  };
  const num = v => (v == null || v === '?' ? null : Number.parseInt(v, 10));
  try {
    switch (name) {
      case 'ModeIntent': {
        const s = slot(intent, 'mode'), mode = s.id || pickId(s.said, MODE_WORDS);
        if (!mode) return speak('Which one? Game day, the scoreboard, the Houston view, or calm.', false, 'Say game day, scoreboard, Houston view, or calm.');
        return speak(await soon(api('/api/wall', {mode}), `${MODE_NAMES[mode]}.`));
      }
      case 'OffIntent': case 'AMAZON.NavigateHomeIntent':
        if (name === 'AMAZON.NavigateHomeIntent') return speak('Okay.');
        return speak(await soon(api('/api/wall', {mode: 'off'}), 'The wall is off.'));
      case 'ChannelIntent': {
        const s = slot(intent, 'channel'), w = await wall();
        const ch = w.channels.find(c => c.id === s.id) || w.channels.find(c => { const cw = channelWords(c); return [cw.main, ...cw.syn].some(x => norm(x) === norm(s.said)); });
        if (!ch) return speak(`I don't have a saved channel called ${speakable(s.said) || 'that'}. Save it from the remote first.`);
        let n = num(intent.slots?.screen?.value);
        if (n == null) { // the screen with the sound, else screen 1
          const shown = w.state.mode === 'grid' ? w.state.slots.slice(0, LAYOUTS[w.state.layout]?.slots || 1) : [];
          n = Math.max(1, shown.findIndex(x => x.uid === w.state.audio) + 1);
        }
        if (n < 1 || n > 4) return speak('Pick screen one to four.');
        return speak(await soon(api('/api/wall/watch', {channel: ch.id, slot: n - 1}), `${channelWords(ch).main} on screen ${n}.`));
      }
      case 'SoundIntent': {
        const n = num(intent.slots?.screen?.value), {uid} = await screenUid(n);
        await api('/api/wall', {audio: uid});
        return speak(`Sound on screen ${n}.`);
      }
      case 'PlaybackIntent': case 'AMAZON.PauseIntent': case 'AMAZON.ResumeIntent': {
        const s = slot(intent, 'action');
        const act = name === 'AMAZON.PauseIntent' ? 'pause' : name === 'AMAZON.ResumeIntent' ? 'play' : s.id || pickId(s.said, PLAY_WORDS);
        if (!act) return speak('Say pause, play, rewind, skip ahead, or go to live.');
        const n = num(intent.slots?.screen?.value), screen = n == null ? undefined : (await screenUid(n)).uid;
        const pb = action => api('/api/wall/playback', screen ? {action, screen} : {action});
        if (act === 'pause' || act === 'play') {
          const st = await pb('status');
          if (st.paused === (act === 'pause')) return speak(act === 'pause' ? 'It\'s already paused.' : 'It\'s already playing.');
          await pb('toggle');
          return speak(act === 'pause' ? 'Paused.' : 'Playing.');
        }
        const d = await pb(act);
        return speak({back30: 'Back thirty seconds.', back10: 'Back ten seconds.', fwd10: 'Ahead ten seconds.', fwd30: 'Ahead thirty seconds.', live: 'Back to live.', cc: d.cc === 'on' ? 'Captions on.' : d.cc === 'off' ? 'Captions off.' : 'Captions switched.'}[act] || 'Done.');
      }
      case 'OddsOnIntent': case 'OddsOffIntent':
        await api('/api/wall/odds', {on: name === 'OddsOnIntent'});
        return speak(name === 'OddsOnIntent' ? 'Odds chart on.' : 'Odds chart off.');
      case 'WakeIntent':
        await api('/api/wall/wake', {});
        return speak('I woke the screen. If the TV still says no signal, switch the TV to another input and back.');
      case 'ScoreIntent': {
        const s = slot(intent, 'team');
        if (!s.said) return speak('Which team?', false, 'Say a team, like the Rockets.');
        const e = findTeamGame(await games(), s.said);
        return speak(e ? gameLine(e) : `I don't see a ${speakable(s.said)} game today.`);
      }
      case 'GamesIntent': {
        const all = Object.values(await games()).flat().filter(Boolean);
        const live = all.filter(e => e.state === 'in'), next = all.filter(e => e.state === 'pre').sort((x, y) => Date.parse(x.date) - Date.parse(y.date));
        if (live.length) return speak(`${live.length === 1 ? 'One game is' : `${live.length} games are`} live. ${live.slice(0, 4).map(gameLine).join(' ')}${live.length > 4 ? ' And more on the scoreboard.' : ''}`);
        if (next.length) return speak(`Nothing's live right now. Next up: ${next.slice(0, 3).map(gameLine).join(' ')}`);
        return speak('No more games today.');
      }
      case 'StatusIntent': {
        const w = await wall(), m = w.state.mode;
        if (m === 'off') return speak('The wall is off.');
        if (m !== 'grid') return speak(`${MODE_NAMES[m] || 'Sportsboard'} is on the TV.`);
        const shown = w.state.slots.slice(0, LAYOUTS[w.state.layout]?.slots || 1);
        const named = shown.map((x, i) => { const ch = w.channels.find(c => isSavedChannel(x.link, [c])); return `screen ${i + 1}, ${ch ? channelWords(ch).main : x.service === 'sportsboard' ? 'the scoreboard' : 'a game'}${x.uid === w.state.audio ? ', with the sound' : ''}`; });
        return speak(`Game day: ${named.join('; ')}.`);
      }
      case 'AMAZON.HelpIntent': return speak(HELP, false, 'What should I put on?');
      case 'AMAZON.CancelIntent': case 'AMAZON.StopIntent': return speak('Okay.');
      default: return speak('Sorry, I didn\'t catch that. ' + HELP);
    }
  } catch (e) { return speak(String(e.message || 'That didn\'t work.')); }
}

// ---------- the route ----------
// POST /alexa from Amazon (through Tailscale Funnel); GET /api/alexa/model and
// /api/alexa/status for the remote (home network only).
export async function handleAlexa(req, res, url, {port, games}) {
  const send = (code, body) => { res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(body)); };
  const p = url.pathname;
  if (p === '/api/alexa/model' || p === '/api/alexa/status') {
    if (!privateIp(req.socket.remoteAddress) || fromInternet(req)) return send(403, {error: 'Forbidden'}), true;
    if (p === '/api/alexa/status') return send(200, {skillId: !!(await secret('ALEXA_SKILL_ID')), lastHeard}), true;
    const channels = (await (await fetch(`http://127.0.0.1:${port}/api/wall`)).json().catch(() => ({}))).channels || [];
    res.writeHead(200, {'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="sportsboard-alexa-model.json"', 'Cache-Control': 'no-store'});
    res.end(JSON.stringify(skillModel(channels), null, 2));
    return true;
  }
  if (!isAlexaPath(p)) return false;
  if (req.method !== 'POST') return send(405, {error: 'Method not allowed'}), true;
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 100000) return send(413, {error: 'Too large'}), true; chunks.push(c); }
  const raw = Buffer.concat(chunks);
  let body;
  try { body = await verifyAlexa(req.headers, raw); }
  catch (e) { if (!TESTING) console.error(`Alexa request refused: ${e.message}`); return send(400, {error: 'Bad request'}), true; }
  const out = await answer(body, {port, games, skillId: await secret('ALEXA_SKILL_ID')});
  if (!out) return send(400, {error: 'Bad request'}), true; // signed by Amazon, but for someone else's skill
  const it = body.request?.intent;
  lastHeard = {at: new Date().toISOString(), heard: it?.name || body.request?.type, said: out.response?.outputSpeech?.text || ''};
  return send(200, out), true;
}
