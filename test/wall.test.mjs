import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from '../server.mjs';
import {PAGE_JS, YT_JS, PLAY_JS, PLAY_ACTIONS, ODDS_JS, LIVE_FN, playScript, isSavedChannel} from '../wall.mjs';
import os from 'node:os';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

async function withServer(fn) {
  const server = createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(r => server.close(r)); }
}

test('wall pages and state are served', () => withServer(async base => {
  for (const path of ['/remote', '/calm', '/sidebar', '/wall.css', '/remote.js']) assert.equal((await fetch(base + path)).status, 200, path);
  for (const path of ['/', '/?tv=1', '/app.js', '/style.css']) assert.equal((await fetch(base + path)).status, 200, path);
  const font = await fetch(base + '/fonts/roboto-condensed-700.woff2');
  assert.equal(font.status, 200); assert.equal(font.headers.get('content-type'), 'font/woff2');
  const d = await (await fetch(`${base}/api/wall`)).json();
  assert.ok(d.layouts.grid && d.layouts.main3);
  assert.ok(Array.isArray(d.services) && d.services.some(s => s.id === 'sportsboard'));
  assert.equal(d.state.windows, undefined, 'window ids stay private');
}));

test('wall rejects cross-site and malformed changes', () => withServer(async base => {
  const post = (body, headers = {}) => fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body)});
  assert.equal((await post({mode: 'off'}, {Origin: 'http://evil.example'})).status, 403);
  assert.equal((await post({layout: 'nope'})).status, 400);
  assert.equal((await post({mode: 'party'})).status, 400);
  assert.equal((await post({slots: [{service: 'youtubetv', link: 'javascript:alert(1)'}]})).status, 400);
}));

test('aerial route only accepts asset ids', () => withServer(async base => {
  assert.equal((await fetch(`${base}/aerial/..%2F..%2Fetc%2Fpasswd`)).status, 404);
}));

test('games route to saved channels or streaming apps', () => withServer(async base => {
  const post = (path, body) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  let r = await post('/api/wall/watch', {broadcast: 'Some Regional Net', slot: 0});
  assert.equal(r.status, 404);
  assert.match((await r.json()).error, /No saved channel/);
  r = await post('/api/wall/watch', {broadcast: 'FS1 / Peacock', slot: 1});
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.equal(d.label, 'Peacock'); assert.equal(d.kind, 'service', 'a streaming app opens at its home screen, not at the game');
  r = await post('/api/wall/channel', {name: 'FS1', aliases: 'Fox Sports 1', url: 'https://tv.youtube.com/watch/example'});
  assert.equal(r.status, 200);
  r = await post('/api/wall/watch', {broadcast: 'FOX SPORTS 1', slot: 2});
  d = await r.json();
  assert.equal(d.label, 'FS1'); assert.equal(d.kind, 'network', 'the network the listing names, which may be on another game locally');
  assert.equal(d.state.slots[2].link, 'https://tv.youtube.com/watch/example');
  assert.equal(d.state.audio, d.state.slots[2].uid);
  assert.equal((await post('/api/wall/watch', {broadcast: 'FS1', slot: 9})).status, 400);
  assert.equal((await (await post('/api/wall/watch', {channel: 'fs1', slot: 0})).json()).kind, 'channel', 'a channel picked by name');
  assert.equal((await post('/api/wall/channel', {name: 'Bad', url: 'javascript:alert(1)'})).status, 400);
  await post('/api/wall/channel', {remove: 'fs1'});
}));

test('calm rotates a pinned category and skips unplayable scenes', () => withServer(async base => {
  const post = (path, body) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  await post('/api/wall/scene', {name: 'Test A', url: 'https://youtu.be/aaaaaaaaaaa'});
  await post('/api/wall/scene', {name: 'Test B', url: 'https://youtu.be/bbbbbbbbbbb'});
  assert.equal((await post('/api/wall', {calm: {pinned: 'cat:My scenes'}})).status, 200);
  const first = (await (await fetch(`${base}/api/wall/calm`)).json()).scene;
  assert.equal(first.category, 'My scenes');
  const next = (await (await fetch(`${base}/api/wall/calm?skip=${first.id}`)).json()).scene;
  assert.equal(next.category, 'My scenes');
  assert.notEqual(next.id, first.id);
  const none = (await (await fetch(`${base}/api/wall/calm?skip=yt-aaaaaaaaaaa,yt-bbbbbbbbbbb`)).json()).scene;
  assert.ok(none && !['yt-aaaaaaaaaaa', 'yt-bbbbbbbbbbb'].includes(none.id), 'a pinned category with nothing playable falls back to the time-of-day rotation');
  assert.equal((await post('/api/wall', {calm: {pinned: 'cat:Nope'}})).status, 400);
  assert.equal((await (await fetch(`${base}/api/wall`)).json()).state.calm.pinned, 'cat:My scenes', 'a rejected change leaves the pin alone');
  await post('/api/wall', {calm: {pinned: null}});
  for (const id of ['yt-aaaaaaaaaaa', 'yt-bbbbbbbbbbb']) await post('/api/wall/scene', {remove: id});
}));

test('scene names stay off the TV unless turned on', () => withServer(async base => {
  const post = body => fetch(base + '/api/wall', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const calm = async () => (await fetch(`${base}/api/wall/calm`)).json();
  assert.equal((await calm()).names, false, 'off by default');
  assert.equal((await post({calm: {names: true}})).status, 200);
  assert.equal((await calm()).names, true);
  assert.equal((await post({calm: {names: 'yes'}})).status, 400);
  assert.equal((await post({calm: {names: false}})).status, 200);
  assert.equal((await calm()).names, false);
}));

test('sound helper gets a plan and long-polls for changes', () => withServer(async base => {
  const plan = await (await fetch(`${base}/api/wall/audio`)).json();
  assert.equal(typeof plan.version, 'number');
  assert.ok(Array.isArray(plan.wall));
  const t = Date.now();
  const waited = await (await fetch(`${base}/api/wall/audio?wait=1&v=${plan.version + 999}`)).json();
  assert.ok(Date.now() - t < 2000, 'a stale version returns immediately');
  assert.equal(waited.version, plan.version);
  assert.equal((await (await fetch(`${base}/api/wall`)).json()).soundHelper, false, 'a plain request is not the helper');
  await fetch(`${base}/api/wall/audio`, {headers: {'X-Sportsboard-Helper': '1'}});
  assert.equal((await (await fetch(`${base}/api/wall`)).json()).soundHelper, true);
  assert.equal((await fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({audio: 'none'})})).status, 200);
}));

test('every layout keeps game tiles 16:9 and inside the screen', async () => {
  const {layoutPlan, LAYOUTS} = await import('../wall.mjs');
  for (const area of [{x: 0, y: 0, width: 2560, height: 1440}, {x: 0, y: 28, width: 1920, height: 1052}]) {
    for (const layout of Object.keys(LAYOUTS)) for (const scores of [false, true]) {
      const {tiles, scores: panel} = layoutPlan(layout, area, scores);
      assert.equal(tiles.length, LAYOUTS[layout].slots, layout);
      const boxes = [...tiles, ...(panel ? [panel] : [])];
      for (const t of tiles) assert.ok(Math.abs(t.width / t.height - 16 / 9) < 0.01, `${layout} tile is 16:9`);
      for (const b of boxes) assert.ok(b.x >= area.x - 1 && b.y >= area.y - 1 && b.x + b.width <= area.x + area.width + 1 && b.y + b.height <= area.y + area.height + 1, `${layout} fits`);
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const [p, q] = [boxes[i], boxes[j]];
        const overlap = Math.min(p.x + p.width, q.x + q.width) - Math.max(p.x, q.x) > 2 && Math.min(p.y + p.height, q.y + q.height) - Math.max(p.y, q.y) > 2;
        assert.ok(!overlap, `${layout}${scores ? '+scores' : ''} boxes ${i},${j} don't overlap`);
      }
      assert.equal(!!panel, scores, `${layout} scores panel only when asked`);
    }
  }
});

test('swapping a small screen to big keeps window identities and moves the sound', () => withServer(async base => {
  const post = body => fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}).then(r => r.json());
  let {state} = await post({mode: 'grid', layout: 'main2'});
  const [big, small] = [state.slots[0], state.slots[2]];
  const slots = state.slots.map(s => ({...s}));
  [slots[0], slots[2]] = [slots[2], slots[0]];
  ({state} = await post({slots, audio: small.uid}));
  assert.equal(state.slots[0].uid, small.uid);
  assert.equal(state.slots[2].uid, big.uid);
  assert.equal(state.audio, small.uid);
}));

test('malformed requests are refused without taking the server down', () => withServer(async base => {
  const raw = (body, headers = {}, method = 'POST') => fetch(`${base}/api/wall`, {method, headers: {'Content-Type': 'application/json', ...headers}, body});
  assert.equal((await raw('{}', {Origin: 'null'})).status, 403);
  assert.equal((await raw('{}', {Origin: 'not a url'})).status, 403);
  assert.equal((await raw('{"mode":')).status, 400);
  assert.equal((await raw('[1,2]')).status, 400);
  assert.equal((await raw('null')).status, 400);
  assert.equal((await raw('{"surprise":1}')).status, 400);
  assert.equal((await raw('x'.repeat(30000))).status, 413);
  assert.equal((await raw('{}', {}, 'PUT')).status, 405);
  assert.equal((await fetch(`${base}/api/wall/channel`)).status, 405);
  assert.equal((await fetch(`${base}/api/scores?league=NFL&date=20261340`)).status, 400, 'impossible dates are rejected');
  assert.equal((await fetch(`${base}/api/scores?league=toString&date=20261009`)).status, 400);
  assert.equal((await fetch(`${base}/api/wall`)).status, 200, 'still serving after all of that');
}));

test('a rejected change leaves the whole state untouched', () => withServer(async base => {
  const post = body => fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const before = (await (await fetch(`${base}/api/wall`)).json()).state;
  for (const body of [
    {mode: 'calm', layout: 'nope'},
    {mode: 'calm', layout: 'toString'},
    {mode: 'calm', layout: 'constructor'},
    {mode: 'calm', slots: [{uid: 'aaa', service: 'youtubetv'}, {uid: 'aaa', service: 'peacock'}]},
    {mode: 'calm', slots: Array.from({length: 5}, () => ({service: 'youtubetv'}))},
    {mode: 'calm', slots: [{uid: 'BAD ID!', service: 'youtubetv'}]},
    {mode: 'calm', sidebar: 'yes'},
    {mode: 'calm', audio: 'nobody'},
    {mode: 'calm', calm: {pinned: 42}}
  ]) assert.equal((await post(body)).status, 400, JSON.stringify(body));
  const after = (await (await fetch(`${base}/api/wall`)).json()).state;
  for (const k of ['mode', 'layout', 'slots', 'sidebar', 'audio', 'calm']) assert.deepEqual(after[k], before[k], k);
  const ok = await post({layout: 'grid', slots: [{service: 'youtubetv'}, {service: 'peacock'}, {service: 'youtubetv'}, {service: 'sportsboard'}]});
  assert.equal(ok.status, 200, 'a valid four-screen layout still works');
  const ids = (await ok.json()).state.slots.map(s => s.uid);
  assert.equal(new Set(ids).size, 4, 'missing ids are generated and unique');
}));

test('phone links still work when network-interface lookup fails', () => withServer(async base => {
  const real = os.networkInterfaces;
  os.networkInterfaces = () => { throw Error('denied'); };
  try {
    const r = await fetch(`${base}/api/wall`);
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).remoteUrls, []);
  } finally { os.networkInterfaces = real; }
}));

test('aerial video ranges are validated and served safely', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aerials-'));
  const id = '12345678-1234-1234-1234-123456789ABC';
  await mkdir(path.join(root, '4KSDR240FPS'));
  await writeFile(path.join(root, 'entries.json'), JSON.stringify({assets: [{id, accessibilityLabel: 'Test'}]}));
  await writeFile(path.join(root, '4KSDR240FPS', `${id}.mov`), Buffer.alloc(1000, 7));
  process.env.WALL_AERIAL_ROOT = root;
  try {
    await withServer(async base => {
      const get = (range, method = 'GET') => fetch(`${base}/aerial/${id}.mov`, {method, headers: range ? {Range: range} : {}});
      let r = await get('bytes=0-99');
      assert.equal(r.status, 206); assert.equal((await r.arrayBuffer()).byteLength, 100);
      r = await get('bytes=-10');
      assert.equal(r.status, 206); assert.equal(r.headers.get('content-range'), 'bytes 990-999/1000'); await r.arrayBuffer();
      r = await get('bytes=900-5000');
      assert.equal(r.headers.get('content-range'), 'bytes 900-999/1000'); await r.arrayBuffer();
      for (const bad of ['bytes=2000-', 'bytes=5-2', 'bytes=-0']) {
        r = await get(bad);
        assert.equal(r.status, 416, bad); assert.equal(r.headers.get('content-range'), 'bytes */1000'); await r.arrayBuffer();
      }
      r = await get(null, 'HEAD');
      assert.equal(r.status, 200); assert.equal(r.headers.get('content-length'), '1000');
      r = await get('bytes=abc');
      assert.equal(r.status, 200, 'unparseable ranges fall back to the whole file'); await r.arrayBuffer();
      assert.equal((await fetch(`${base}/aerial/not-an-id.mov`)).status, 404);
      assert.equal((await fetch(`${base}/api/wall`)).status, 200);
    });
  } finally { delete process.env.WALL_AERIAL_ROOT; }
});

test('restart keeps the wall when one saved value is stale, and never clobbers the config backup', async () => {
  const {initWall} = await import('../wall.mjs');
  const cfg = path.join(os.tmpdir(), `wall-config-test-${process.pid}.json`);
  const st = path.join(os.tmpdir(), `wall-state-test-${process.pid}.json`);
  const {readFile} = await import('node:fs/promises');
  const good = {channels: [{id: 'fs1', name: 'FS1', aliases: [], url: 'https://tv.youtube.com/watch/example'}]};
  await writeFile(`${cfg}.last-good`, JSON.stringify(good));
  await writeFile(cfg, '{"channels": [ truncated');
  await writeFile(st, JSON.stringify({mode: 'grid', layout: 'main3', sidebar: true, calm: {pinned: 'yt-deleted-scene', clock: false, names: true}, display: {id: 4, name: 'VX2458 Series'},
    slots: [{uid: 'aaa', service: 'youtubetv', link: ''}, {uid: 'bbb', service: 'peacock', link: ''}]}));
  await initWall({port: 0});
  await withServer(async base => {
    const d = await (await fetch(`${base}/api/wall`)).json();
    assert.equal(d.channels[0]?.id, 'fs1', 'channels recovered from the backup');
    assert.equal(d.state.layout, 'main3', 'layout kept');
    assert.equal(d.state.sidebar, true);
    assert.equal(d.state.calm.pinned, null, 'only the stale pin is dropped');
    assert.equal(d.state.calm.clock, false);
    assert.equal(d.state.calm.names, true, 'scene-name setting kept across a restart');
    assert.deepEqual(d.state.display, {id: 4, name: 'VX2458 Series'}, 'TV screen choice kept across a restart');
    assert.deepEqual(d.state.slots.map(s => s.uid), ['aaa', 'bbb']);
  });
  assert.equal(JSON.parse(await readFile(`${cfg}.last-good`, 'utf8')).channels[0].id, 'fs1', 'backup untouched');
  assert.equal(JSON.parse(await readFile(cfg, 'utf8')).channels[0].id, 'fs1', 'main file rewritten from the recovered settings');
  assert.ok((await readFile(`${cfg}.corrupt`, 'utf8')).includes('truncated'), 'the corrupt file is kept for inspection');
});

test('deleting the pinned scene clears the pin', () => withServer(async base => {
  const post = (p, body) => fetch(base + p, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  await post('/api/wall/scene', {name: 'Gone soon', url: 'https://youtu.be/ccccccccccc'});
  assert.equal((await post('/api/wall', {calm: {pinned: 'yt-ccccccccccc'}})).status, 200);
  await post('/api/wall/scene', {remove: 'yt-ccccccccccc'});
  assert.equal((await (await fetch(`${base}/api/wall`)).json()).state.calm.pinned, null);
}));

test('the page script compiles and only reshapes regular YouTube pages', () => {
  const js = PAGE_JS.replace('__MUTED__', 'null').replace('__CLEAN__', 'true');
  assert.doesNotThrow(() => new Function('return ' + js), 'page script is valid JavaScript');
  assert.ok(js.includes(YT_JS), 'video-only YouTube is part of the page script');
  const host = YT_JS.match(/^if\(\/(.+?)\/\.test/)[1];
  const re = new RegExp(host);
  for (const h of ['www.youtube.com', 'youtube.com', 'm.youtube.com']) assert.ok(re.test(h) && h !== 'tv.youtube.com', h);
  assert.ok(YT_JS.includes("location.hostname!=='tv.youtube.com'"), 'YouTube TV is left alone');
  for (const h of ['notyoutube.com', 'youtube.com.evil.net', 'peacocktv.com']) assert.ok(!re.test(h), h);
});

test('playback controls: valid actions only, and only for a Game day screen', () => withServer(async base => {
  const post = (path, body) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  for (const a of PLAY_ACTIONS) assert.doesNotThrow(() => new Function('return ' + playScript(a, {link: ''}, true)), a);
  assert.equal((await fetch(base + '/api/wall/playback')).status, 405);
  assert.equal((await post('/api/wall/playback', {action: 'explode'})).status, 400);
  assert.equal((await post('/api/wall/playback', {action: 'toString'})).status, 400);
  assert.equal((await post('/api/wall/playback', {action: 'toggle', screen: 5})).status, 400);
  const before = (await (await fetch(base + '/api/wall')).json()).state.mode;
  await post('/api/wall', {mode: 'calm'});
  const r = await post('/api/wall/playback', {action: 'toggle'});
  assert.equal(r.status, 409); assert.match((await r.json()).error, /Game day/);
  await post('/api/wall', {mode: 'grid'});
  assert.equal((await post('/api/wall/playback', {action: 'live', screen: 'nosuchscreen'})).status, 409, 'unknown screen');
  assert.equal((await post('/api/wall/playback', {action: 'live'})).status, 409, 'no window on the TV in tests');
  await post('/api/wall', {mode: before});
}));

test('the TV screen choice is validated, saved and survives a restart', () => withServer(async base => {
  const post = body => fetch(base + '/api/wall', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const get = async () => (await fetch(base + '/api/wall')).json();
  assert.deepEqual((await get()).displays, [], 'no displays are listed off the Mac');
  for (const bad of ['tv', 3, {id: -1, name: 'x'}, {id: 1.5, name: 'x'}, {id: 2}, {id: 2, name: 'x'.repeat(81)}, {id: 2 ** 33, name: 'x'}]) {
    assert.equal((await post({display: bad})).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post({display: {id: 4, name: ' VX2458 Series '}})).status, 200);
  assert.deepEqual((await get()).state.display, {id: 4, name: 'VX2458 Series'});
  assert.equal((await post({display: null})).status, 200);
  assert.equal((await get()).state.display, null);
}));

test('odds chart settings: validated, clamped and saved', () => withServer(async base => {
  const post = body => fetch(`${base}/api/wall/odds`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const first = await (await fetch(`${base}/api/wall`)).json();
  assert.equal(typeof first.odds.on, 'boolean'); assert.ok(Array.isArray(first.odds.screens));
  let d = await (await post({delay: 20, on: true})).json();
  assert.deepEqual([d.odds.on, d.odds.delay], [true, 20]);
  d = await (await post({nudge: 5})).json(); assert.equal(d.odds.delay, 25);
  d = await (await post({nudge: -60})).json(); assert.equal(d.odds.delay, 0, 'never below zero');
  assert.equal((await post({on: 'yes'})).status, 400);
  assert.equal((await post({nudge: 500})).status, 400);
  assert.equal((await post({delay: 'soon'})).status, 400);
  d = await (await post({on: false, delay: 20})).json(); assert.equal(d.odds.on, false);
  assert.equal((await (await fetch(`${base}/api/wall`)).json()).odds.on, false, 'kept');
  await post({on: true});
}));

test('a stream finds its game from page text, the picked game, or its network', async () => {
  const {whichGame} = await import('../wall.mjs');
  const ev = (id, away, home, broadcast, state = 'in') => ({id, state, broadcast, teams: [{name: away[0], short: away[1], abbr: away[2]}, {name: home[0], short: home[1], abbr: home[2]}]});
  const events = {NFL: [
    ev('1', ['New York Jets', 'Jets', 'NYJ'], ['New England Patriots', 'Patriots', 'NE'], 'CBS'),
    ev('2', ['Chicago Bears', 'Bears', 'CHI'], ['Atlanta Falcons', 'Falcons', 'ATL'], 'FOX'),
    ev('3', ['Baltimore Ravens', 'Ravens', 'BAL'], ['Cleveland Browns', 'Browns', 'CLE'], 'FOX'),
    ev('4', ['Dallas Cowboys', 'Cowboys', 'DAL'], ['Green Bay Packers', 'Packers', 'GB'], 'NBC', 'pre')
  ]};
  let r = whichGame({title: 'NFL ST - CBS', cands: ['NFL ST - CBS', 'New York Jets at New England Patriots']}, null, events);
  assert.equal(r.found.event.id, '1'); assert.equal(r.via, 'page');
  r = whichGame({title: 'FOX 26', cands: []}, {league: 'NFL', id: '3'}, events);
  assert.equal(r.found.event.id, '3'); assert.equal(r.via, 'picked');
  r = whichGame({title: 'NFL ST - CBS', cands: []}, null, events);
  assert.equal(r.found.event.id, '1', 'the only live CBS game'); assert.equal(r.via, 'network');
  assert.equal(whichGame({title: 'FOX', cands: []}, null, events).found, null, 'two FOX games: no guess');
  assert.equal(whichGame({title: 'NBC', cands: []}, null, events).found, null, 'only live games count');
  assert.equal(whichGame({title: 'NFL RedZone', cands: []}, null, events).found, null);
  assert.equal(whichGame(null, null, events).found, null);
});

test('a screen can be tied to a game by hand from the remote', () => withServer(async base => {
  const post = body => fetch(`${base}/api/wall/odds`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const uid = (await (await fetch(`${base}/api/wall`)).json()).state.slots[0].uid;
  assert.equal((await post({link: {screen: uid, game: {league: 'NFL', id: '401'}}})).status, 200);
  assert.equal((await post({link: {screen: uid, game: null}})).status, 200);
  assert.equal((await post({link: {screen: 'nope', game: null}})).status, 400);
  assert.equal((await post({link: {screen: uid, game: {league: 'XFL', id: '1'}}})).status, 400);
  assert.equal((await post({link: {screen: uid, game: {league: 'NFL', id: 'x; drop'}}})).status, 400);
}));

test('a game tied by hand beats what the page says', async () => {
  const {whichGame} = await import('../wall.mjs');
  const t = (n, s, a) => ({name: n, short: s, abbr: a});
  const events = {NFL: [{id: '1', state: 'in', teams: [t('New York Jets', 'Jets', 'NYJ'), t('New England Patriots', 'Patriots', 'NE')]}, {id: '2', state: 'in', teams: [t('Chicago Bears', 'Bears', 'CHI'), t('Atlanta Falcons', 'Falcons', 'ATL')]}]};
  const report = {title: 'x', cands: ['Bears at Falcons']};
  assert.equal(whichGame(report, {league: 'NFL', id: '1'}, events).found.event.id, '2', 'a 📺 pick yields to the page');
  assert.equal(whichGame(report, {league: 'NFL', id: '1', hand: true}, events).found.event.id, '1');
});

test('a game that runs past its time slot keeps its chart until the channel changes', async () => {
  const {stickyGame} = await import('../wall.mjs');
  const t = (n, s, a) => ({name: n, short: s, abbr: a});
  const nyjNe = {id: '1', state: 'in', teams: [t('New York Jets', 'Jets', 'NYJ'), t('New England Patriots', 'Patriots', 'NE')]};
  const bufLv = {id: '2', state: 'pre', teams: [t('Buffalo Bills', 'Bills', 'BUF'), t('Las Vegas Raiders', 'Raiders', 'LV')]};
  const chiAtl = {id: '3', state: 'in', teams: [t('Chicago Bears', 'Bears', 'CHI'), t('Atlanta Falcons', 'Falcons', 'ATL')]};
  const events = {NFL: [nyjNe, bufLv, chiAtl]};
  const mem = {league: 'NFL', id: '1', channel: 'NFL ST - CBS'};
  const none = {found: null, via: null};
  // The page shows the next program (no matchup, or the next game's): stay on the live game.
  assert.equal(stickyGame(none, mem, 'NFL ST - CBS', events).found.event.id, '1');
  assert.equal(stickyGame(none, mem, 'NFL ST - CBS', events).via, 'kept');
  assert.equal(stickyGame({found: {league: 'NFL', event: bufLv}, via: 'page'}, mem, 'NFL ST - CBS', events).found.event.id, '1');
  // Another live game on the page, or a different channel: switch.
  assert.equal(stickyGame({found: {league: 'NFL', event: chiAtl}, via: 'page'}, mem, 'NFL ST - CBS', events).found.event.id, '3');
  assert.equal(stickyGame(none, mem, 'NFL RedZone', events).found, null);
  // Once the game is over, nothing is held.
  assert.equal(stickyGame(none, mem, 'NFL ST - CBS', {NFL: [{...nyjNe, state: 'post'}]}).found, null);
  assert.equal(stickyGame(none, null, 'FOX 26', events).found, null);
});

test('chart corner and size: validated, saved, and the chart script takes them', () => withServer(async base => {
  const post = body => fetch(`${base}/api/wall/odds`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const get = async () => (await fetch(`${base}/api/wall`)).json();
  const uid = (await get()).state.slots[0].uid;
  let d = await (await post({size: 'L'})).json(); assert.equal(d.odds.size, 'L');
  for (const bad of ['XL', 'constructor', '__proto__', 3, null]) assert.equal((await post({size: bad})).status, 400, String(bad));
  d = await (await post({corner: {screen: uid, corner: 'br'}})).json(); assert.equal(d.odds.corners[uid], 'br');
  d = await (await post({corner: {screen: uid, corner: 'off'}})).json(); assert.equal(d.odds.corners[uid], 'off', 'hidden on that screen');
  assert.equal((await get()).odds.corners[uid], 'off', 'kept');
  d = await (await post({corner: {screen: uid, corner: 'tl'}})).json(); assert.equal(d.odds.corners[uid], undefined, 'top left is the default');
  for (const bad of [{screen: uid, corner: 'middle'}, {screen: 'nope', corner: 'tr'}, 'tr', {screen: uid}]) assert.equal((await post({corner: bad})).status, 400, JSON.stringify(bad));
  await post({size: 'M'});
  const data = {delay: 20, pts: [[0, 0.5], [1, 0.6]], away: {abbr: 'BUF', p: 0.4, color: '#00338d'}, home: {abbr: 'KC', p: 0.6, color: '#e31837'}};
  for (const look of [{}, {corner: 'br', size: 0.32}, {corner: 'tr', size: 0.18}]) assert.doesNotThrow(() => new Function(ODDS_JS.replace('__DATA__', JSON.stringify({...data, ...look}))), JSON.stringify(look));
}));

test('reset zoom needs Game day and an up-to-date Sound helper; restart only runs as the service', () => withServer(async base => {
  const post = (path, body = {}) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const before = (await (await fetch(`${base}/api/wall`)).json()).state.mode;
  assert.equal((await fetch(`${base}/api/wall/zoom`)).status, 405);
  await post('/api/wall', {mode: 'calm'});
  let r = await post('/api/wall/zoom'); assert.equal(r.status, 409); assert.match((await r.json()).error, /Game day/);
  await post('/api/wall', {mode: 'grid'});
  await fetch(`${base}/api/wall/audio`, {headers: {'X-Sportsboard-Helper': '1'}}); // an older helper sends no version
  r = await post('/api/wall/zoom'); assert.equal(r.status, 409); assert.match((await r.json()).error, /Update the Sound helper/);
  const plan0 = await (await fetch(`${base}/api/wall/audio`, {headers: {'X-Sportsboard-Helper': '1', 'X-Sportsboard-Helper-Version': '1.2'}})).json();
  assert.equal((await post('/api/wall/zoom')).status, 200);
  const plan = await (await fetch(`${base}/api/wall/audio?wait=1&v=${plan0.version}`, {headers: {'X-Sportsboard-Helper': '1', 'X-Sportsboard-Helper-Version': '1.2'}})).json();
  assert.ok(plan.version > plan0.version, 'the helper hears about it straight away');
  assert.equal(plan.zoomReset.n, plan0.zoomReset.n + 1);
  assert.ok(Date.now() - plan.zoomReset.at < 5000);
  r = await post('/api/wall/restart'); assert.equal(r.status, 409); assert.match((await r.json()).error, /Restart Sportsboard\.command/);
  assert.equal((await fetch(`${base}/api/wall/restart`)).status, 405);
  assert.equal((await fetch(`${base}/api/wall/restart`, {method: 'POST', headers: {Origin: 'http://evil.example'}})).status, 403);
  assert.equal(typeof (await (await fetch(`${base}/api/wall`)).json()).started, 'number');
  await post('/api/wall', {mode: before});
}));

test('sunrise and sunset come out right, and polar days have none', async () => {
  const {sunTimes} = await import('../wall.mjs');
  const near = (d, iso) => assert.ok(Math.abs(d - Date.parse(iso)) < 4 * 60000, `${d.toISOString()} vs ${iso}`);
  let t = sunTimes(new Date('2026-10-20T17:00:00Z'), 29.76, -95.37); // Houston: 7:26 AM and 6:45 PM CDT
  near(t.rise, '2026-10-20T12:26:00Z'); near(t.set, '2026-10-20T23:45:00Z');
  t = sunTimes(new Date('2026-12-21T01:00:00Z'), -33.87, 151.21); // Sydney, its summer: 5:41 AM and 8:05 PM AEDT
  near(t.rise, '2026-12-20T18:41:00Z'); near(t.set, '2026-12-21T09:05:00Z');
  assert.equal(sunTimes(new Date('2026-12-21T11:00:00Z'), 69.65, 18.96), null, 'polar night in Tromsø');
  assert.equal(sunTimes(new Date('2026-06-21T11:00:00Z'), 69.65, 18.96), null, 'midnight sun');
});

test('Calm follows the sun: city, on/off, and a saved rotation from before is moved over', async () => {
  const {initWall, sunTimes} = await import('../wall.mjs');
  const cfg = path.join(os.tmpdir(), `wall-config-test-${process.pid}.json`);
  await writeFile(cfg, JSON.stringify({place: {name: 'Nowhere', lat: 400, lon: 0}, calmSun: 'yes', schedule: [
    {from: '06:00', scenes: ['aerial-ocean']}, {from: '12:00', scenes: ['aerial-earth']}, {from: '18:00', scenes: ['fireplace']}, {from: '21:00', scenes: ['fireplace']}]}));
  await initWall({port: 0});
  await withServer(async base => {
    const post = body => fetch(`${base}/api/wall/sun`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    let c = (await (await fetch(`${base}/api/wall`)).json()).calmTimes;
    assert.equal(c.on, true, 'a bad saved value falls back to on');
    assert.deepEqual(c.blocks.map(b => b.sun), ['sunrise', null, 'sunset', null], 'old rotation: morning and evening now follow the sun');
    assert.ok(!c.place || c.place.auto, 'a bad saved city is dropped for the time zone’s');
    let d = await (await post({place: ' 29.76, -95.37 '})).json();
    c = d.calmTimes;
    assert.deepEqual([c.place.name, c.place.lat, c.place.lon, c.place.auto], ['29.76, -95.37', 29.76, -95.37, false]);
    // Morning starts at sunrise and evening at sunset (local time), kept half an hour clear of the fixed blocks.
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    const sun = sunTimes(noon, 29.76, -95.37), local = x => x.getHours() * 60 + x.getMinutes();
    assert.equal(c.sunrise, local(sun.rise)); assert.equal(c.sunset, local(sun.set));
    const [morning, afternoon, evening, night] = c.blocks.map(b => b.start);
    assert.equal(morning, Math.min(11 * 60 + 30, c.sunrise)); assert.equal(afternoon, 720);
    assert.equal(evening, Math.max(750, Math.min(20 * 60 + 30, c.sunset))); assert.equal(night, 1260);
    d = await (await post({on: false})).json();
    assert.deepEqual(d.calmTimes.blocks.map(b => b.start), [360, 720, 1080, 1260], 'off: clock times');
    assert.equal(d.calmTimes.place.name, '29.76, -95.37', 'the city is kept');
    assert.ok(d.scene, 'a scene is still picked');
    for (const bad of [{on: 'yes'}, {place: 'x'}, {place: 'y'.repeat(81)}, {place: 42}]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    d = await (await post({on: true, place: null})).json();
    assert.ok(!d.calmTimes.place || d.calmTimes.place.auto, 'back to the time zone’s city');
    assert.equal((await fetch(`${base}/api/wall/sun`, {method: 'POST', headers: {Origin: 'http://evil.example'}})).status, 403);
  });
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(cfg, 'utf8'));
  assert.deepEqual([saved.calmSun, saved.place], [true, null]);
  assert.equal(saved.schedule[0].sun, 'sunrise', 'the moved-over rotation is saved');
});

test('a Calm video the TV can’t play is reported, explained on the remote, and skipped', () => withServer(async base => {
  const post = (path, body) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const get = async () => (await fetch(`${base}/api/wall`)).json();
  assert.equal((await post('/api/wall/scene', {name: '  Forest Window ', url: 'https://www.youtube.com/watch?v=ccccccccccc'})).status, 200);
  assert.equal((await get()).scenes.find(s => s.id === 'yt-ccccccccccc').name, 'Forest Window', 'names are trimmed');
  await post('/api/wall', {calm: {pinned: 'yt-ccccccccccc'}});
  assert.equal((await get()).scene.id, 'yt-ccccccccccc');
  for (const bad of [{scene: 'yt-ccccccccccc', code: 'x'}, {scene: 'nope', code: 150}, {scene: 'aerial-all', code: 150}]) assert.equal((await post('/api/wall/calm/broken', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await fetch(`${base}/api/wall/calm/broken`, {method: 'POST', headers: {'Content-Type': 'application/json', Origin: 'http://evil.example'}, body: '{}'})).status, 403);
  assert.equal((await post('/api/wall/calm/broken', {scene: 'yt-ccccccccccc', code: 150})).status, 200);
  const d = await get();
  assert.deepEqual(d.calmBroken.map(b => [b.id, b.name, b.code]), [['yt-ccccccccccc', 'Forest Window', 150]]);
  assert.match(d.calmBroken[0].reason, /only lets it play on YouTube/);
  assert.notEqual(d.scene?.id, 'yt-ccccccccccc', '"Now showing" is what the TV really shows');
  assert.equal(d.state.calm.pinned, 'yt-ccccccccccc', 'the pin is kept');
  assert.notEqual((await (await fetch(`${base}/api/wall/calm`)).json()).scene?.id, 'yt-ccccccccccc', 'the TV skips it too, even after a reload');
  await post('/api/wall/scene', {name: 'Forest Window', url: 'https://youtu.be/ccccccccccc'});
  assert.deepEqual((await get()).calmBroken, [], 'adding it again gives it another try');
  const before = (await get()).state.mode;
  await post('/api/wall', {mode: 'calm', calm: {pinned: null}});
  const added = (await (await post('/api/wall/scene', {url: 'https://youtu.be/eeeeeeeeeee'})).json()).added;
  assert.deepEqual(added, {id: 'yt-eeeeeeeeeee', name: 'My scene', playing: true}, 'added as "Pin only" while Calm is up: it plays right away');
  assert.equal((await get()).state.calm.pinned, 'yt-eeeeeeeeeee');
  await post('/api/wall', {mode: before, calm: {pinned: null}});
  for (const id of ['yt-ccccccccccc', 'yt-eeeeeeeeeee']) await post('/api/wall/scene', {remove: id});
}));

test('videos are checked with YouTube before they become scenes', async () => {
  const {checkVideo, brokenReason} = await import('../wall.mjs');
  const answer = (status, body = {}) => async url => { assert.match(url, /^https:\/\/www\.youtube\.com\/oembed\?format=json&url=https%3A%2F%2Fwww\.youtube\.com%2Fwatch%3Fv%3Dddddddddddd$/); return new Response(JSON.stringify(body), {status}); };
  assert.deepEqual(await checkVideo('ddddddddddd', answer(200, {title: 'Forest Window 4K'})), {ok: true, title: 'Forest Window 4K'});
  assert.match((await checkVideo('ddddddddddd', answer(401))).error, /only lets it play on YouTube/);
  assert.match((await checkVideo('ddddddddddd', answer(404))).error, /private, removed/);
  assert.deepEqual(await checkVideo('ddddddddddd', answer(500)), {ok: true}, 'YouTube trouble doesn’t block adding');
  assert.deepEqual(await checkVideo('ddddddddddd', async () => { throw Error('offline'); }), {ok: true});
  assert.match(brokenReason(101), /only lets it play/); assert.match(brokenReason(100), /private/); assert.match(brokenReason(5), /couldn’t play/);
});

test('a Calm video that sat paused is reported and explained', () => withServer(async base => {
  const post = (path, body) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const get = async () => (await fetch(`${base}/api/wall`)).json();
  await post('/api/wall/scene', {name: 'Bora Bora', url: 'https://youtu.be/fffffffffff'});
  await post('/api/wall', {calm: {pinned: 'yt-fffffffffff'}});
  for (const bad of [{scene: 'nope', state: 2}, {scene: 'yt-fffffffffff', state: 'x'}, {scene: 'yt-fffffffffff', state: 2, fixed: 'kicked'}, {scene: 'yt-fffffffffff', state: 2, hidden: 'yes'}]) {
    assert.equal((await post('/api/wall/calm/stuck', bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post('/api/wall/calm/stuck', {scene: 'yt-fffffffffff', state: 1, fixed: 'nudged', hidden: false})).status, 200);
  assert.equal((await get()).calmStuck, null, 'one that started after a nudge needs no warning');
  assert.equal((await post('/api/wall/calm/stuck', {scene: 'yt-fffffffffff', state: 1, fixed: 'muted', hidden: false})).status, 200);
  assert.deepEqual((({id, name, fixed, hidden}) => ({id, name, fixed, hidden}))((await get()).calmStuck), {id: 'yt-fffffffffff', name: 'Bora Bora', fixed: 'muted', hidden: false});
  assert.equal((await post('/api/wall/calm/stuck', {scene: 'yt-fffffffffff', state: 2, fixed: null, hidden: true})).status, 200);
  assert.equal((await get()).calmStuck.hidden, true);
  await post('/api/wall', {calm: {pinned: null}});
  await post('/api/wall/scene', {remove: 'yt-fffffffffff'});
}));

test('election night: its own TV mode and a Game day screen choice, only until its last day', async () => {
  const {initWall, ELECTION_JS} = await import('../wall.mjs');
  const cfg = path.join(os.tmpdir(), `wall-config-test-${process.pid}.json`);
  const url = 'https://tracker.example/#election-night';
  assert.doesNotThrow(() => new Function('return ' + ELECTION_JS), 'the page script compiles');
  await writeFile(cfg, JSON.stringify({election: {name: 'Election results', url, until: '2999-12-31'}}));
  await initWall({port: 0});
  await withServer(async base => {
    const post = body => fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const get = async () => (await fetch(`${base}/api/wall`)).json();
    let d = await get();
    assert.deepEqual(d.election, {name: 'Election results', url});
    assert.ok(d.services.some(s => s.id === 'election' && s.url === url), 'offered as a screen choice');
    assert.equal((await post({mode: 'election'})).status, 200);
    assert.equal((await get()).state.mode, 'election');
    const slots = d.state.slots.map(s => ({...s}));
    slots[1].service = 'election';
    assert.equal((await post({mode: 'grid', slots})).status, 200);
    assert.equal((await post({mode: 'sportsboard'})).status, 200);
    const pb = await fetch(`${base}/api/wall/playback`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action: 'toggle', screen: slots[1].uid})});
    assert.equal(pb.status, 409, 'the election screen has no playback');
  });
  await writeFile(cfg, JSON.stringify({election: {name: 'Election results', url, until: '2000-01-01'}}));
  await initWall({port: 0});
  await withServer(async base => {
    const d = await (await fetch(`${base}/api/wall`)).json();
    assert.equal(d.election, null, 'gone after its last day');
    const r = await fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({mode: 'election'})});
    assert.equal(r.status, 400); assert.match((await r.json()).error, /election night/);
    // A screen left on the election page still saves (it shows the scores now).
    assert.ok(d.services.some(s => s.id === 'election' && s.url === 'local:/') || !d.state.slots.some(s => s.service === 'election'));
    const again = await fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({slots: d.state.slots})});
    assert.equal(again.status, 200, 'saving the screens still works');
  });
  for (const bad of [{url: 'javascript:alert(1)', until: '2999-12-31'}, {url, until: 'tonight'}, 'yes']) {
    await writeFile(cfg, JSON.stringify({election: bad}));
    await initWall({port: 0});
    await withServer(async base => assert.equal((await (await fetch(`${base}/api/wall`)).json()).election, null, JSON.stringify(bad)));
  }
});

test('election results for the scores panel: the tracker’s races, the Senate count, and the panel setting', async () => {
  const {initWall, electionBoard} = await import('../wall.mjs');
  const data = {
    control: [{chamber: 'Senate', d_not_up: 34, r_not_up: 31, majority: 51}, {chamber: 'House'}],
    senate: [
      {state: 'TX', cook: 'Toss-up', dem: 'James Talarico', rep: 'Ken Paxton', close_ct: '7:00 PM', res_d: 51.24, res_r: 47.9, reporting: 63.4},
      {state: 'NE', cook: 'Lean R', dem: 'Dan Osborn (I)', rep: 'Pete Ricketts (inc.)', other: 'I', close_ct: '8:00 PM'},
      {state: 'GA', cook: 'Likely D', dem: 'Jon Ossoff (inc.)', rep: 'Mike Collins', close_ct: '6:00 PM', res_d: 54, res_r: 45, reporting: 90, call: 'D'},
      {state: 'WY', cook: 'Solid R', dem: 'A', rep: 'B', call: 'R'}],
    governors: [{state: 'GA', cook: 'Toss-up', dem: 'Bottoms', rep: 'Jackson', close_ct: '6:00 PM'}, {state: 'NY', cook: 'Likely D', dem: 'X', rep: 'Y'}],
    tx_statewide: [{office: 'U.S. Senate'}, {office: 'Lt. Governor', dem: 'Vikki Goodwin', rep: 'Dan Patrick (inc.)'}],
    harris: [{race: 'County Judge', dem: 'Letitia Plummer', rep: 'Orlando Sanchez'}, {race: 'U.S. Senate (Harris voters)'}],
    sources: {senate: {updated: '2026-11-03T19:05:00-06:00'}, control: {updated: '2026-11-02T06:55:00-06:00'}, dates: {updated: '2026-11-04T00:00:00Z'}}
  };
  const b = electionBoard(data);
  assert.deepEqual(b.senate, {d: 35, r: 32, i: 0, called: 2, pending: 2, majority: 51}, 'seats not up plus calls');
  assert.deepEqual(b.races.map(r => `${r.kind} ${r.where}`), ['Senate TX', 'Senate NE', 'Senate GA', 'Gov GA', 'TX Lt. Governor', 'Harris County Judge'], 'the same races as the tracker’s results table');
  assert.deepEqual(b.races[0], {kind: 'Senate', where: 'TX', close: '7:00 PM', d: {name: 'Talarico', party: 'D', pct: 51.2}, r: {name: 'Paxton', party: 'R', pct: 47.9}, reporting: 63, call: null});
  assert.deepEqual([b.races[1].d, b.races[1].r.name], [{name: 'Osborn', party: 'I', pct: null}, 'Ricketts']);
  assert.equal(b.races[2].call, 'D');
  assert.equal(b.updated, '2026-11-04T01:05:00.000Z', 'newest update among the races’ own files');
  assert.equal(b.liveAt, null, 'no live counts');
  assert.deepEqual(electionBoard({}), {updated: null, liveAt: null, senate: null, races: []}, 'missing files give an empty board');

  const cfg = path.join(os.tmpdir(), `wall-config-test-${process.pid}.json`);
  await writeFile(cfg, JSON.stringify({election: {name: 'Election results', url: 'https://tracker.example/#election-night', until: '2999-12-31'}}));
  await initWall({port: 0});
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname !== 'tracker.example') return realFetch(url, opts);
    const id = u.pathname.replace(/^\/data\/|\.json$/g, '');
    return Object.hasOwn(data, id) ? new Response(JSON.stringify(data[id])) : new Response('nope', {status: 404});
  };
  try {
    await withServer(async base => {
      const r = await fetch(`${base}/api/wall/election`);
      assert.equal(r.status, 200);
      const d = await r.json();
      assert.equal(d.source, 'tracker.example'); assert.equal(d.races.length, 6); assert.equal(d.senate.d, 35);
      assert.equal(d.liveAt, null, 'civicAPI is never asked under tests'); assert.equal(d.live.source, 'civicAPI');
      const post = body => fetch(`${base}/api/wall`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      assert.equal((await post({panel: 'both', sidebar: true})).status, 200);
      assert.equal((await (await fetch(`${base}/api/wall`)).json()).state.panel, 'both');
      assert.equal((await post({panel: 'news'})).status, 400);
      assert.equal((await fetch(`${base}/api/wall/election`, {method: 'POST'})).status, 405);
    });
  } finally { globalThis.fetch = realFetch; }
  await writeFile(cfg, JSON.stringify({election: {name: 'Election results', url: 'https://tracker.example/', until: '2000-01-01'}}));
  await initWall({port: 0});
  await withServer(async base => assert.equal((await fetch(`${base}/api/wall/election`)).status, 404, 'only on election night'));
});

test('election results: civicAPI’s live counts over the tracker’s races, when they’re newer', async () => {
  const {electionBoard, civicMerge} = await import('../wall.mjs');
  const data = {
    control: [{chamber: 'Senate', d_not_up: 34, r_not_up: 31, majority: 51}],
    senate: [
      {state: 'TX', cook: 'Toss-up', dem: 'James Talarico', rep: 'Ken Paxton', close_ct: '7:00 PM'},
      {state: 'NE', cook: 'Lean R', dem: 'Dan Osborn (I)', rep: 'Pete Ricketts (inc.)', other: 'I', close_ct: '8:00 PM'},
      {state: 'AK', cook: 'Toss-up', dem: 'Mary Peltola', rep: 'Dan Sullivan (inc.)', close_ct: '11:00 PM'},
      {state: 'GA', cook: 'Likely D', dem: 'Jon Ossoff (inc.)', rep: 'Mike Collins', close_ct: '6:00 PM', res_d: 54, res_r: 45, reporting: 90, call: 'D'},
      {state: 'WY', cook: 'Solid R', dem: 'A', rep: 'B'}],
    governors: [{state: 'GA', cook: 'Toss-up', dem: 'Bottoms', rep: 'Jackson', close_ct: '6:00 PM'}],
    tx_statewide: [{office: 'Lt. Governor', dem: 'Vikki Goodwin', rep: 'Dan Patrick (inc.)'}],
    harris: [{race: 'County Judge', dem: 'Letitia Plummer', rep: 'Orlando Sanchez'}, {race: 'Commissioner, Pct. 4', dem: 'Lesley Briones (inc.)', rep: 'Steve Radack'}],
    sources: {senate: {updated: '2026-11-04T01:05:00Z'}}
  };
  const c = (name, party, votes, percent, winner) => ({name, party, votes, percent, ...(winner ? {winner} : {})});
  const civic = [
    {id: 1, election_name: 'Texas US Senate', type: 'US Senate', province: 'TX', percent_reporting: 71, candidates: [c('Ted Brown', 'Libertarian', 3, 0.26), c('Ken Paxton', 'Republican', 550, 47.7), c('James Talarico', 'Democratic', 600, 52.04)]},
    {id: 2, election_name: 'Nebraska US Senate Special', type: 'US Senate', province: 'NE', percent_reporting: 99, candidates: [c('Pete  Ricketts', 'Republican', 10, 40), c('Dan Osborn', 'Independent', 15, 60, true)]},
    {id: 3, election_name: 'Alaska US Senate', type: 'US Senate', province: 'AK', percent_reporting: 5, candidates: [c('Gerald L. Heikes', 'Republican', 9, 1), c('Mary Peltola', 'Democratic', 500, 50), c('Daniel J. Jr. Sullivan', 'Nonpartisan', 480, 49)]},
    {id: 4, election_name: 'Wyoming US Senate', type: 'US Senate', province: 'WY', percent_reporting: 60, candidates: [c('Harriet Hageman', 'Republican', 70, 70, true), c('James W. Byrd', 'Democratic', 30, 30)]},
    {id: 5, election_name: 'Georgia Governor', type: 'Governor', province: 'GA', percent_reporting: 0, candidates: [c('Keisha Lance Bottoms', 'Democratic', 0, 0), c('Burt Jones', 'Republican', 0, 0)]},
    {id: 6, election_name: 'Texas Lieutenant Governor', type: 'Lieutenant Governor', province: 'TX', percent_reporting: 12, candidates: [c('Dan Patrick', 'Republican', 80, 55.5), c('Vikki Goodwin', 'Democratic', 64, 44.5)]},
    {id: 7, election_name: 'Harris County Commissioner, Precinct 4', type: 'Commissioner', province: 'TX', percent_reporting: 30, candidates: [c('Steve Radack', 'Republican', 40, 40), c('Lesley Briones', 'Democratic', 60, 60)]},
    {id: 8, election_name: 'Harrison County Commissioner Precinct 2', type: 'Commissioner', province: 'TX', percent_reporting: 50, candidates: [c('Graff', 'Republican', 5, 50), c('Timmins', 'Democratic', 5, 50)]},
    {id: 9, election_name: 'bad'}, null];
  const at = Date.parse('2026-11-04T01:20:00Z'), live = [...civicMerge(new Map(), civic, at).values()];
  assert.equal(live.length, 8, 'races without candidates are skipped');
  assert.deepEqual(live[0].cands.map(x => x.party), ['D', 'R', 'O'], 'candidates sorted by votes, parties as letters');

  const b = electionBoard(data, live), by = w => b.races.find(r => `${r.kind} ${r.where}` === w);
  assert.equal(b.liveAt, '2026-11-04T01:20:00.000Z'); assert.equal(b.updated, b.liveAt);
  assert.deepEqual(by('Senate TX'), {kind: 'Senate', where: 'TX', close: '7:00 PM', d: {name: 'Talarico', party: 'D', pct: 52}, r: {name: 'Paxton', party: 'R', pct: 47.7}, reporting: 71, call: null});
  assert.deepEqual([by('Senate NE').d, by('Senate NE').r.name, by('Senate NE').call], [{name: 'Osborn', party: 'I', pct: 60}, 'Ricketts', 'I'], 'a “special” race found by state and kind; an independent’s win');
  assert.deepEqual([by('Senate AK').r.name, by('Senate AK').r.pct], ['Sullivan', 49], 'the candidate by name before party');
  assert.deepEqual([by('Senate GA').call, by('Senate GA').reporting], ['D', 90], 'tracker numbers stay where civicAPI has none');
  assert.deepEqual([by('Gov GA').r.name, by('Gov GA').r.pct, by('Gov GA').reporting], ['Jones', null, null], 'no votes yet: names only, still waiting for polls to close');
  assert.deepEqual([by('TX Lt. Governor').d.pct, by('TX Lt. Governor').r.pct], [44.5, 55.5]);
  assert.equal(by('Harris Commissioner, Pct. 4').d.pct, 60, 'Pct. means Precinct');
  assert.equal(by('Harris County Judge').d.pct, null, 'not in civicAPI, and no near-namesake taken for it');
  assert.deepEqual(b.senate, {d: 35, r: 32, i: 1, called: 3, pending: 2, majority: 51}, 'calls from both sources, Solid seats included');

  const {civicSearches} = await import('../wall.mjs');
  assert.deepEqual(civicSearches({...data, governors: [...data.governors, {state: 'NY', cook: 'Likely D'}, {state: 'TX', cook: 'Lean R'}]}).map(x => x.what), ['Senate', 'TX', 'GA', 'Harris County'],
    'one search for the Senate, one per state with a race shown, Harris County');
  assert.deepEqual(civicSearches({}).map(x => x.what), ['Senate'], 'before the tracker has loaded');
  const old = [...civicMerge(new Map(), civic, Date.parse('2026-11-04T01:00:00Z')).values()];
  assert.deepEqual(electionBoard(data, old), electionBoard(data), 'older than the tracker: ignored');
});

// A pretend stream page for the playback and odds scripts: one <video>, maybe YouTube's player
// element, maybe some buttons. Runs the script the way Chrome would and returns its report.
function fakePage({host = 'tv.youtube.com', video = {}, player = null, buttons = []} = {}) {
  const v = {readyState: 4, currentSrc: 'blob:x', paused: false, currentTime: 0, duration: 100, textTracks: [],
    getBoundingClientRect: () => ({width: 1920, height: 1080}), play() { this.paused = false; }, pause() { this.paused = true; }, ...video};
  if (!v.seekable) v.seekable = {length: 1, start: () => 0, end: () => (Number.isFinite(v.duration) ? v.duration : v.liveEdge)};
  if (!v.buffered) v.buffered = {length: 0};
  const document = {
    querySelectorAll: sel => sel === 'video' ? [v] : /movie_player|html5-video-player/.test(sel) ? (player ? [player] : []) : /button/.test(sel) ? buttons : [],
    querySelector: sel => sel === '#movie_player' && host !== 'tv.youtube.com' ? player : null,
    getElementById: () => null, activeElement: null, body: {dispatchEvent: e => keys.push([e.type, e.key, e.shiftKey])}, documentElement: {appendChild() {}}
  };
  const keys = [], KeyboardEvent = class { constructor(type, k) { Object.assign(this, k, {type}); } };
  const run = js => JSON.parse(new Function('document', 'location', 'KeyboardEvent', 'navigator', 'window', 'return ' + js)(document, {hostname: host}, KeyboardEvent, {}, {}));
  return {v, run, keys, play: (action, slot = {link: ''}, diag = false) => run(playScript(action, slot, diag)), odds: () => run(ODDS_JS.replace('__DATA__', 'null'))};
}
const button = label => ({clicks: 0, getAttribute: k => (k === 'aria-label' ? label : null), textContent: label, click() { this.clicks++; }});

test('live status: YouTube TV live channels report a fixed length, so they are not taken for recordings', () => {
  const channels = [{url: 'https://tv.youtube.com/watch/TnALcz_DD0o'}];
  assert.equal(isSavedChannel('https://tv.youtube.com/watch/TnALcz_DD0o?vp=0gEEEgIwAQ%3D%3D', channels), true, 'the settings after "?" don\'t matter');
  assert.equal(isSavedChannel('https://tv.youtube.com/watch/other', channels), false);
  assert.equal(isSavedChannel('', channels), false);
  // As seen on the wall: a live game on YouTube TV with a 14-hour, fixed duration and no player API.
  const dvr = {duration: 50390, currentTime: 47559};
  let r = fakePage({video: dvr}).play('status', {link: ''});
  assert.equal(r.live, null, 'can\'t tell: no player to ask and not a saved channel');
  assert.equal(r.behind, null); assert.equal(r.duration, null, 'the 14-hour length isn\'t shown as if it were a recording');
  r = fakePage({video: dvr}).run(PLAY_JS.replace('__ACT__', '"status"').replace('__CTX__', '{"channel":true}').replace('__DIAG__', 'false'));
  assert.equal(r.live, true, 'a saved channel is live'); assert.equal(r.behind, null, 'but how far behind is unknown');
  // YouTube's player on the page knows: live, and 90 s behind its live edge.
  const player = {getVideoData: () => ({isLive: true}), getProgressState: () => ({current: 47559, seekableEnd: 47649})};
  r = fakePage({video: dvr, player}).play('status');
  assert.equal(r.live, true); assert.equal(r.behind, 90);
  assert.equal(fakePage({video: dvr, player}).odds().behind, 90, 'the odds chart waits for the picture too');
  // A YouTube TV recording: the player says it isn't live.
  r = fakePage({video: {duration: 3600, currentTime: 600}, player: {getVideoData: () => ({isLive: false})}}).play('status');
  assert.equal(r.live, false); assert.equal(r.duration, 3600); assert.equal(r.behind, null);
});

test('live status elsewhere: an endless stream is live, a finite one is a recording', () => {
  let r = fakePage({host: 'www.peacocktv.com', video: {duration: Infinity, liveEdge: 5000, currentTime: 4950}}).play('status');
  assert.equal(r.live, true); assert.equal(r.behind, 50); assert.equal(r.duration, null);
  assert.equal(fakePage({host: 'www.peacocktv.com', video: {duration: Infinity, liveEdge: 5000, currentTime: 4950}}).odds().behind, 50);
  r = fakePage({host: 'www.peacocktv.com', video: {duration: 7200, currentTime: 125}}).play('status');
  assert.equal(r.live, false); assert.equal(r.behind, null); assert.equal(r.duration, 7200); assert.equal(r.position, 125);
  assert.equal(fakePage({host: 'www.peacocktv.com', video: {duration: 7200, currentTime: 125}}).odds().behind, null, 'a recording has no live edge to wait for');
  r = fakePage({host: 'www.youtube.com', video: {duration: 900, currentTime: 10}, player: {getVideoData: () => ({isLive: false})}}).play('status');
  assert.equal(r.live, false, 'a YouTube video');
});

test('Go to live on YouTube TV: its player\'s own jump, else Forward to live, never its Live tab; status after says where it landed', () => {
  const ps = {current: 40000, seekableEnd: 40600};
  const player = {getVideoData: () => ({isLive: true}), getProgressState: () => ({...ps}), seekToLiveHead() { ps.current = ps.seekableEnd; }};
  const page = fakePage({video: {duration: 50390, currentTime: 40000, paused: true}, player});
  let r = page.play('live');
  assert.equal(r.behind, 0, 'at live after the jump'); assert.equal(page.v.paused, false, 'and playing');
  // What YouTube TV's page really has (seen on the wall): a "Forward to live" button, plus
  // controls that just say "Live", one of them the Live tab of its menu.
  const fwd = button('Forward to live (SHIFT+n)'), tab = button('Live'), badge = button('LIVE');
  const page2 = fakePage({video: {duration: 50390, currentTime: 40000}, buttons: [tab, badge, fwd]});
  page2.play('live', {link: ''});
  assert.equal(fwd.clicks, 1, 'clicks Forward to live'); assert.equal(tab.clicks + badge.clicks, 0, 'never a control that just says Live');
  assert.equal(page2.v.currentTime, 40000, 'and doesn\'t seek to the end of the 14-hour timeline');
  const page3 = fakePage({video: {duration: 50390, currentTime: 40000}, buttons: [tab]});
  assert.equal(page3.play('live', {link: ''}).ok, true);
  assert.equal(tab.clicks, 0); assert.deepEqual(page3.keys, [['keydown', 'N', true], ['keyup', 'N', true]], 'without the button: its Shift+N shortcut');
  assert.equal(page3.v.currentTime, 40000);
  const diag = fakePage({video: {duration: 50390, currentTime: 40000}, player, buttons: [fwd]}).play('status', {link: ''}, true).diag;
  assert.deepEqual(diag.api, ['getVideoData', 'getProgressState', 'seekToLiveHead']);
  assert.deepEqual(diag.labels, ['Forward to live (SHIFT+n)']); assert.equal(diag.progress.seekableEnd, 40600);
});

test('Wake the screen: a home-network POST only, harmless under tests', () => withServer(async base => {
  assert.equal((await fetch(base + '/api/wall/wake', {method: 'POST', headers: {Origin: 'http://evil.example'}})).status, 403);
  const r = await fetch(base + '/api/wall/wake', {method: 'POST'});
  assert.equal(r.status, 200); assert.equal((await r.json()).ok, true);
  assert.equal(typeof (await (await fetch(base + '/api/wall')).json()).keptAwake, 'boolean');
}));
