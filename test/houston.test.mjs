import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from '../server.mjs';
import {houstonReturn} from '../wall.mjs';
import {nwsWeather, holdingsOf, sessionSpark, marketBoard, eventOf, teamSchedule, teamLine, sortTeams, mlbLast, gkEpisodes, validateCalendar, parseEnv, HOUSTON_TEAMS, versionAssets, traneBoard, traneSignIn, traneStatus, traneTrouble} from '../houston.mjs';

async function withServer(fn) {
  const server = createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(r => server.close(r)); }
}
const post = (url, body, headers = {}) => fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: typeof body === 'string' ? body : JSON.stringify(body)});

test('Houston weather: NWS forecast paired into days, current conditions from the station', () => {
  const period = (name, isDaytime, temperature, shortForecast, pop) => ({name, isDaytime, temperature, shortForecast, probabilityOfPrecipitation: {value: pop}});
  const forecast = {properties: {periods: [period('This Afternoon', true, 83, 'Chance Rain Showers', 39), period('Tonight', false, 70, 'Patchy Fog', 13), period('Saturday', true, 79, 'Showers', null), period('Saturday Night', false, 71, 'Showers', 79)]}};
  const hourly = {properties: {periods: [{startTime: '2026-12-04T15:00:00-06:00', temperature: 82, shortForecast: 'Chance Rain Showers', probabilityOfPrecipitation: {value: 32}, windSpeed: '0 mph', relativeHumidity: {value: 85}}]}};
  const obs = {properties: {temperature: {value: 29}, relativeHumidity: {value: 62.06}, windSpeed: {value: 11.124}, heatIndex: {value: null}, windChill: {value: null}, textDescription: 'Partly Cloudy'}};
  const w = nwsWeather({forecast, hourly, obs, alerts: {features: [{properties: {event: 'Flood Watch'}}]}});
  assert.equal(w.temp, 84); assert.equal(w.humidity, 62); assert.equal(w.wind, '7 mph'); assert.equal(w.now, 'Chance Rain Showers');
  assert.deepEqual(w.days, [{name: 'This Afternoon', hi: 83, lo: 70, short: 'Chance Rain Showers', pop: 39}, {name: 'Saturday', hi: 79, lo: 71, short: 'Showers', pop: 0}]);
  assert.deepEqual(w.hours, [{t: '2026-12-04T15:00:00-06:00', temp: 82, short: 'Chance Rain Showers', pop: 32}]);
  assert.deepEqual(w.alerts, ['Flood Watch']);
  const night = nwsWeather({forecast: {properties: {periods: [period('Tonight', false, 70, 'Fog', 5), period('Saturday', true, 79, 'Sunny', 0)]}}, hourly, obs: null, alerts: null});
  assert.deepEqual(night.days[0], {name: 'Tonight', hi: null, lo: 70, short: 'Fog', pop: 5}, 'an evening forecast starts with tonight');
  assert.deepEqual([night.temp, night.humidity, night.wind], [82, 85, '0 mph'], 'no station reading: the hourly forecast fills in');
  assert.throws(() => nwsWeather({forecast: {}, hourly: {}}), /empty/);
});

test('Houston market: Massive snapshot, holdings and the regular-session sparkline', () => {
  assert.deepEqual(holdingsOf(['ibit', 'AAPL', 'AAPL', 'bad ticker!', 7]), {symbols: ['IBIT', 'AAPL'], asOf: ''});
  assert.deepEqual(holdingsOf({positions: [{sym: 'NVDA'}, {symbol: 'PWR'}], positions_as_of: 'Nov 12 export'}), {symbols: ['NVDA', 'PWR'], asOf: 'Nov 12 export'});
  assert.deepEqual(holdingsOf(null), {symbols: [], asOf: ''});
  // 14:30Z is 9:30 in New York in December; 21:00Z is the 4:00 close (left out).
  const at = s => Date.parse(`2026-12-04T${s}:00Z`);
  const bars = [{t: Date.parse('2026-12-03T20:55:00Z'), c: 1}, {t: at('14:25'), c: 2}, {t: at('14:30'), c: 3}, {t: at('14:35'), c: 4}, {t: at('20:55'), c: 5}, {t: at('21:00'), c: 6}];
  assert.deepEqual(sessionSpark(bars), {day: '2026-12-04', c: [3, 4, 5], t: [at('14:30'), at('14:35'), at('20:55')]});
  assert.equal(sessionSpark([]), null);
  const snap = {tickers: [
    {ticker: 'SPY', todaysChangePerc: -1.65, lastTrade: {p: 727.12}, prevDay: {c: 739.3}},
    {ticker: 'QQQ', lastTrade: {p: 0}, min: {c: 0}, day: {c: 652.92}, prevDay: {c: 672.16}},
    {ticker: 'IBIT', todaysChangePerc: -7.65, lastTrade: {p: 27.4}}]};
  const m = marketBoard(snap, {SPY: {day: '2026-12-04', c: [1, 2], t: [1, 2]}, IBIT: null}, {symbols: ['IBIT', 'NOPE'], asOf: 'Nov 12 export'}, Date.parse('2026-12-04T21:24:02Z'));
  assert.deepEqual(m.indices.map(i => i.sym), ['SPY', 'QQQ']);
  assert.equal(m.indices[1].px, 652.92); assert.ok(Math.abs(m.indices[1].pct - (652.92 / 672.16 - 1) * 100) < 1e-9, 'change worked out from the previous close');
  assert.deepEqual(m.positions, [{sym: 'IBIT', px: 27.4, pct: -7.65}]);
  assert.deepEqual(Object.keys(m.spark), ['SPY']);
  assert.equal(m.positions_as_of, 'Nov 12 export'); assert.equal(m.delayed, true); assert.equal(m.updated, '2026-12-04T21:24:02.000Z');
  assert.throws(() => marketBoard({tickers: []}, {}, {symbols: [], asOf: ''}), /no index quotes/);
});

const espnEvent = (id, date, state, us, them, {detail = 'Final', home = true, winner = null, opp = 'Suns'} = {}) => ({id, date, competitions: [{
  status: {type: {state, shortDetail: detail}, displayClock: '4:12', period: 3},
  broadcasts: [{media: {shortName: 'ESPN'}}],
  competitors: [
    {homeAway: home ? 'home' : 'away', team: {id: '10', abbreviation: 'HOU', shortDisplayName: 'Rockets'}, score: us == null ? undefined : {value: us, displayValue: String(us)}, winner: winner === true},
    {homeAway: home ? 'away' : 'home', team: {id: '21', abbreviation: 'PHX', shortDisplayName: opp, logos: [{href: 'https://a.espncdn.com/i/teamlogos/nba/500/phx.png'}]}, score: them == null ? undefined : String(them), winner: winner === false}]}]});

test('Houston sports: team schedules, today\'s live game, last and next', () => {
  const rockets = HOUSTON_TEAMS.find(t => t.name === 'Rockets');
  const e = eventOf(espnEvent('1', '2026-12-02T01:30Z', 'post', 119, 114, {winner: true}), '10');
  assert.deepEqual(e, {id: '1', date: '2026-12-02T01:30Z', state: 'post', detail: 'Final', home: true, opp: 'Suns', opp_abbr: 'PHX', opp_logo: 'https://a.espncdn.com/i/teamlogos/nba/500/phx.png', us: '119', them: '114', won: true, clock: '4:12', period: 3, broadcast: 'ESPN'});
  assert.equal(eventOf(espnEvent('1', '2026-12-02T01:30Z', 'pre', null, null), '99'), null, 'not this team\'s game');
  const raw = {team: {recordSummary: '17-5', logo: 'https://a.espncdn.com/i/teamlogos/nba/500/hou.png'}, events: [
    espnEvent('1', '2026-12-02T01:30Z', 'post', 119, 114, {winner: true}),
    espnEvent('2', '2026-12-05T01:00Z', 'pre', null, null, {detail: '12/4 - 7:00 PM CST'}),
    espnEvent('3', '2026-12-06T20:30Z', 'pre', null, null)]};
  const sched = teamSchedule(raw, '10');
  assert.equal(sched.record, '17-5'); assert.equal(sched.events.length, 3);
  // Friday Dec 4, 3:23 PM in Houston: the 7 PM game is today's.
  const now = Date.parse('2026-12-04T21:23:00Z');
  let t = teamLine(rockets, sched, {now});
  assert.equal(t.status, 'today'); assert.equal(t.today.id, '2'); assert.equal(t.last.id, '1'); assert.equal(t.next.id, '2');
  // During the game, the scoreboard's live score replaces the schedule's.
  const live = eventOf(espnEvent('2', '2026-12-05T01:00Z', 'in', 87, 81, {detail: '4:12 - 3rd'}), '10');
  t = teamLine(rockets, sched, {now: Date.parse('2026-12-05T02:30Z'), live});
  assert.equal(t.status, 'live'); assert.deepEqual([t.today.us, t.today.them, t.today.detail], ['87', '81', '4:12 - 3rd']); assert.equal(t.next.id, '3');
  const fin = eventOf(espnEvent('2', '2026-12-05T01:00Z', 'post', 101, 99, {winner: true}), '10');
  t = teamLine(rockets, sched, {now: Date.parse('2026-12-05T04:00Z'), live: fin});
  assert.equal(t.status, 'final'); assert.equal(t.last.id, '2'); assert.equal(t.last.won, true);
  const off = teamLine(HOUSTON_TEAMS.find(x => x.name === 'Dash'), {record: null, logo: null, events: [eventOf(espnEvent('9', '2026-11-01T22:00Z', 'post', 0, 2, {winner: false}), '10')]}, {now});
  assert.equal(off.status, 'offseason'); assert.equal(off.logo, 'https://a.espncdn.com/i/teamlogos/soccer/500/17346.png');
  const order = sortTeams([off, {name: 'Texans', status: 'upcoming', next: {date: '2026-12-07T01:20Z'}}, {name: 'Rockets', status: 'upcoming', next: {date: '2026-12-06T20:30Z'}}, {name: 'Astros', status: 'live', today: {date: '2026-12-04T20:00Z'}}]);
  assert.deepEqual(order.map(x => x.name), ['Astros', 'Rockets', 'Texans', 'Dash']);
});

test('Houston sports: the Astros\' last result from the MLB Stats API', () => {
  const g = (date, state, gameType, homeId, hs, as, {series = 'Regular Season', detailed = 'Final'} = {}) => ({gameDate: date, gameType, seriesDescription: series, status: {abstractGameState: state, detailedState: detailed},
    teams: {home: {team: {id: homeId, teamName: homeId === 117 ? 'Astros' : 'White Sox'}, score: hs, isWinner: hs > as}, away: {team: {id: homeId === 117 ? 145 : 117, teamName: homeId === 117 ? 'White Sox' : 'Astros'}, score: as, isWinner: as > hs}}});
  const raw = {dates: [{games: [g('2026-09-28T19:10:00Z', 'Final', 'R', 145, 2, 5)]}, {games: [g('2026-09-30T21:00:00Z', 'Final', 'F', 117, 3, 7, {series: 'AL Wild Card Series'})]}, {games: [g('2026-10-01T21:00:00Z', 'Final', 'F', 117, 0, 0, {detailed: 'Postponed'})]}]};
  assert.deepEqual(mlbLast(raw), {date: '2026-09-30T21:00:00Z', state: 'post', detail: 'Final · Wild Card', home: true, opp: 'White Sox', us: 3, them: 7, won: false});
  assert.equal(mlbLast({dates: []}), null);
});

test('Houston GK Daily: latest episodes from the RSS feed', () => {
  const item = (title, date, dur) => `<item><title><![CDATA[${title}]]></title><pubDate>${date}</pubDate><itunes:duration>${dur}</itunes:duration></item>`;
  const xml = `<rss><channel><title>GK Daily</title>${item('GK Daily — Morning — Fri Dec 04, 2026', 'Fri, 04 Dec 2026 12:06:20 GMT', '00:12:58')}${item('GK Daily Special Edition: Cocoa &amp; Copper', 'Fri, 04 Dec 2026 11:21:28 GMT', '829')}${item('Old one', 'Mon, 01 Dec 2025 10:00:00 GMT', '60')}${item('Older', 'Mon, 01 Dec 2025 09:00:00 GMT', '60')}${item('Oldest', 'Mon, 01 Dec 2025 08:00:00 GMT', '60')}</channel></rss>`;
  const g = gkEpisodes(xml);
  assert.equal(g.episodes.length, 4);
  assert.deepEqual(g.episodes[0], {title: 'Morning — Fri Dec 04, 2026', special: false, pub: '2026-12-04T12:06:20.000Z', dur: '00:12:58'});
  assert.deepEqual(g.episodes[1], {title: 'Cocoa & Copper', special: true, pub: '2026-12-04T11:21:28.000Z', dur: '00:13:49'});
  assert.throws(() => gkEpisodes('<rss></rss>'), /no episodes/);
});

test('Houston calendar push: payload checks', () => {
  const ok = validateCalendar({events: [{title: ' Clinic\n', start: '2026-12-04T13:00:00-06:00', end: '2026-12-04T17:00:00-06:00', location: 'Clear Lake'}, {summary: 'Drill', start: '2026-12-04T07:30:00-06:00'}], tz: 'America/Chicago', updated: '2026-12-04T15:06:15-06:00'});
  assert.deepEqual(ok, {events: [{title: 'Drill', start: '2026-12-04T07:30:00-06:00', end: '2026-12-04T07:30:00-06:00', location: ''}, {title: 'Clinic', start: '2026-12-04T13:00:00-06:00', end: '2026-12-04T17:00:00-06:00', location: 'Clear Lake'}], tz: 'America/Chicago', updated: '2026-12-04T15:06:15-06:00'});
  for (const [bad, why] of [[[], /object/], [{}, /list/], [{events: [{start: '2026-12-04T07:30:00Z'}]}, /title/], [{events: [{title: 'x', start: 'soon'}]}, /start/],
    [{events: [{title: 'x', start: '2026-12-04T09:00:00Z', end: '2026-12-04T08:00:00Z'}]}, /ends before/], [{events: Array(201).fill({title: 'x', start: '2026-12-04T09:00:00Z'})}, /Too many/]]) assert.throws(() => validateCalendar(bad), why);
  assert.equal(validateCalendar({events: [], tz: '../../etc'}).tz, 'America/Chicago');
});

test('Houston secrets file: KEY=value lines', () => {
  assert.deepEqual(parseEnv('# keys\nMASSIVE_API_KEY=abc123\nexport PUSH_TOKEN="tok en"\nNWS_CONTACT=me@example.com # contact\nbad line\n'), {MASSIVE_API_KEY: 'abc123', PUSH_TOKEN: 'tok en', NWS_CONTACT: 'me@example.com'});
});

test('Houston page, images and panels are served; each panel stands alone', () => withServer(async base => {
  const page = await fetch(`${base}/houston`);
  assert.equal(page.status, 200); assert.match(await page.text(), /\/api\/houston\/all/);
  const img = await fetch(`${base}/houston-assets/houston-dusk.jpg`);
  assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal(img.headers.get('cache-control'), 'no-cache', 'an unfingerprinted link is checked each time');
  assert.equal((await fetch(`${base}/houston-assets/..%2Fhouston.html`)).status, 404);
  const all = await (await fetch(`${base}/api/houston/all`)).json();
  assert.deepEqual(Object.keys(all).sort(), ['ac', 'calendar', 'gkdaily', 'market', 'sports', 'tesla', 'weather']);
  assert.equal(all.ac.ok, true); assert.equal(all.ac.data, null, 'not signed in to Trane Home: the card says how');
  for (const k of ['weather', 'market', 'sports', 'gkdaily']) assert.equal(all[k].ok, false, `${k}: no network under tests, reported, not thrown`);
  assert.equal(all.tesla.ok, true); assert.equal(all.tesla.data, null);
  assert.equal((await fetch(`${base}/api/houston/nope`)).status, 404);
}));

test('Houston pictures: linked with a fingerprint, so a changed picture reaches the TV at once', () => withServer(async base => {
  const html = await (await fetch(`${base}/houston`)).text();
  const links = [...html.matchAll(/\/houston-assets\/([\w.-]+)\?v=([0-9a-f]{10})/g)];
  assert.ok(links.some(m => m[1] === 'tesla-m3.png') && links.some(m => m[1] === 'houston-dusk.jpg'), 'both pictures carry a fingerprint');
  assert.doesNotMatch(html, /\/houston-assets\/[\w.-]+(?![\w.?-])/, 'no picture is linked without one');
  const car = links.find(m => m[1] === 'tesla-m3.png');
  assert.equal((await fetch(`${base}/houston-assets/tesla-m3.png?v=${car[2]}`)).headers.get('cache-control'), 'max-age=31536000, immutable');
  assert.equal((await fetch(`${base}/houston-assets/tesla-m3.png?v=0000000000`)).headers.get('cache-control'), 'no-cache', 'an old fingerprint is not kept');
  const out = await versionAssets('<img src="/houston-assets/tesla-m3.png"> url(/houston-assets/houston-dusk.jpg) /houston-assets/tesla-m3.png?v=old /houston-assets/other.png',
    async n => ({'tesla-m3.png': 'aaaa', 'houston-dusk.jpg': 'bbbb'})[n] ?? Promise.reject(Error('missing')));
  assert.equal(out, '<img src="/houston-assets/tesla-m3.png?v=aaaa"> url(/houston-assets/houston-dusk.jpg?v=bbbb) /houston-assets/tesla-m3.png?v=old /houston-assets/other.png');
}));

test('Houston calendar push needs the token, then shows on the calendar card', () => withServer(async base => {
  const url = `${base}/api/push/calendar`, body = {events: [{title: 'Clinic', start: '2026-12-04T13:00:00-06:00', end: '2026-12-04T17:00:00-06:00'}], tz: 'America/Chicago'};
  delete process.env.PUSH_TOKEN;
  assert.equal((await post(url, body, {'X-Push-Token': 'anything'})).status, 401, 'no token set up: nothing gets in');
  process.env.PUSH_TOKEN = 'test-token-123';
  try {
    assert.equal((await post(url, body)).status, 401);
    assert.equal((await post(url, body, {'X-Push-Token': 'wrong'})).status, 401);
    assert.equal((await fetch(url)).status, 405);
    assert.equal((await post(url, body, {'X-Push-Token': 'test-token-123', Origin: 'http://evil.example'})).status, 403, 'not from another site\'s page');
    assert.equal((await post(url, {events: 'no'}, {'X-Push-Token': 'test-token-123'})).status, 400);
    assert.equal((await post(url, '{oops', {'X-Push-Token': 'test-token-123'})).status, 400);
    const r = await post(url, body, {'X-Push-Token': 'test-token-123'});
    assert.equal(r.status, 200); assert.equal((await r.json()).events, 1);
    const cal = await (await fetch(`${base}/api/houston/calendar`)).json();
    assert.equal(cal.ok, true); assert.equal(cal.data.events[0].title, 'Clinic');
    assert.equal((await post(`${base}/api/push/tesla`, {battery: 80}, {'X-Push-Token': 'test-token-123'})).status, 200);
    assert.equal((await (await fetch(`${base}/api/houston/tesla`)).json()).data.battery, 80);
    assert.equal((await post(`${base}/api/push/garage`, {}, {'X-Push-Token': 'test-token-123'})).status, 404);
    assert.equal((await post(`${base}/api/push/home`, {}, {'X-Push-Token': 'test-token-123'})).status, 404, 'the Home card became the AC card');
  } finally { delete process.env.PUSH_TOKEN; }
}));

test('Houston arrow pad: the remote\'s keys reach the page', () => withServer(async base => {
  const start = await (await fetch(`${base}/api/houston/input`)).json();
  assert.deepEqual(start.keys, [], 'a page starts from now, not from old presses');
  assert.ok(Number.isInteger(start.boot), 'tells the page when the server started, so it reloads after an update');
  assert.equal((await post(`${base}/api/houston/key`, {key: 'right'}, {Origin: 'http://evil.example'})).status, 403);
  assert.equal((await post(`${base}/api/houston/key`, {key: 'jump'})).status, 400);
  const waiting = fetch(`${base}/api/houston/input?v=${start.v}&wait=1`).then(r => r.json());
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await post(`${base}/api/houston/key`, {key: 'right'})).status, 200);
  await post(`${base}/api/houston/key`, {key: 'ok'});
  const got = await waiting;
  assert.deepEqual(got.keys, ['right'], 'a waiting page is woken by the first press');
  assert.deepEqual((await (await fetch(`${base}/api/houston/input?v=${got.v}`)).json()).keys, ['ok']);
}));

test('Houston mode: remembers the mode it replaced and can go back by itself', () => withServer(async base => {
  const wall = async body => { const r = await post(`${base}/api/wall`, body); return {status: r.status, ...(await r.json())}; };
  assert.equal((await wall({mode: 'grid'})).status, 200);
  let r = await wall({mode: 'houston', minutes: 30});
  assert.equal(r.state.mode, 'houston'); assert.equal(r.state.houstonPrev, 'grid');
  const until = Date.parse(r.state.houstonUntil);
  assert.ok(Math.abs(until - Date.now() - 30 * 60e3) < 60e3);
  assert.equal(houstonReturn(r.state, until - 1000), null, 'not yet');
  assert.equal(houstonReturn(r.state, until + 1000), 'grid', 'then back to Game day');
  assert.equal(houstonReturn({...r.state, houstonPrev: 'houston'}, until + 1000), 'sportsboard');
  assert.equal(houstonReturn({...r.state, houstonUntil: null}, until + 1000), null, 'no timer: stays');
  r = await wall({mode: 'houston'});
  assert.equal(r.state.houstonPrev, 'grid', 'tapping Houston again keeps the mode to go back to');
  assert.equal((await wall({minutes: 0})).state.houstonUntil, null);
  assert.equal((await wall({minutes: 1000})).status, 400);
  assert.equal((await wall({minutes: 1.5})).status, 400);
  r = await wall({mode: 'sportsboard'});
  assert.equal(r.state.mode, 'sportsboard'); assert.equal(r.state.houstonUntil, null);
  assert.equal((await wall({minutes: 30})).status, 400, 'minutes only with the Houston view');
  assert.equal((await wall({mode: 'off'})).status, 200);
}));

test('Houston keys: .env lines are set in place, and only known keys without spaces or quotes', async () => {
  const {setEnvKeys, checkKeys} = await import('../houston.mjs');
  assert.equal(setEnvKeys('# keys\nMASSIVE_API_KEY=\nexport PUSH_TOKEN=old\nNWS_CONTACT=a@b.c\n', {MASSIVE_API_KEY: 'abc', PUSH_TOKEN: 'new#1'}), '# keys\nMASSIVE_API_KEY=abc\nPUSH_TOKEN=new#1\nNWS_CONTACT=a@b.c\n');
  assert.equal(setEnvKeys('', {PUSH_TOKEN: 'x'}), 'PUSH_TOKEN=x\n');
  assert.deepEqual(checkKeys({PUSH_TOKEN: ' tok ', MASSIVE_API_KEY: ''}), {PUSH_TOKEN: 'tok'}, 'an empty box keeps the saved key');
  assert.throws(() => checkKeys({PUSH_TOKEN: 'two words'}), /spaces or quotes/);
  assert.throws(() => checkKeys({PATH: '/tmp'}), /Unknown key/);
  assert.throws(() => checkKeys({MASSIVE_API_KEY: ''}), /at least one/);
});

// Last in this file: it saves a PUSH_TOKEN for the rest of the process.
test('Houston keys box: write-only, and a saved push token works at once', () => withServer(async base => {
  const keys = async () => (await (await fetch(`${base}/api/houston/keys`)).json()).keys;
  assert.ok(Object.values(await keys()).every(k => !k.set), 'nothing set yet');
  assert.equal((await post(`${base}/api/houston/keys`, {PUSH_TOKEN: 'saved-token-9'}, {Origin: 'http://evil.example'})).status, 403);
  assert.equal((await post(`${base}/api/houston/keys`, {SECRET_THING: 'x'})).status, 400);
  const r = await post(`${base}/api/houston/keys`, {PUSH_TOKEN: 'saved-token-9', NWS_CONTACT: 'me@example.com'});
  assert.equal(r.status, 200); assert.deepEqual((await r.json()).saved, ['PUSH_TOKEN', 'NWS_CONTACT']);
  const after = await keys();
  assert.equal(after.PUSH_TOKEN.set, true); assert.equal(after.MASSIVE_API_KEY.set, false);
  assert.ok(!JSON.stringify(after).includes('saved-token-9'), 'the value never comes back');
  const body = {events: [{title: 'Clinic', start: '2026-12-04T13:00:00-06:00'}]};
  assert.equal((await post(`${base}/api/push/calendar`, body, {'X-Push-Token': 'saved-token-9'})).status, 200);
  assert.equal((await post(`${base}/api/push/calendar`, body, {'X-Push-Token': 'other'})).status, 401);
}));

test('Houston keys: a token file in ~/.config/sportsboard is read, and re-read when it changes', () => withServer(async base => {
  const {secretFileName} = await import('../houston.mjs');
  const os = await import('node:os'), path = await import('node:path'), fs = await import('node:fs/promises');
  assert.equal(secretFileName('PUSH_TOKEN'), 'push-token');
  const dir = path.join(os.tmpdir(), `sportsboard-secrets-test-${process.pid}`); // where the tests keep it
  await fs.mkdir(dir, {recursive: true});
  await fs.writeFile(path.join(dir, 'push-token'), 'file-token-7\n', {mode: 0o600});
  const body = {events: [{title: 'Clinic', start: '2026-12-04T13:00:00-06:00'}]};
  assert.equal((await post(`${base}/api/push/calendar`, body, {'X-Push-Token': 'file-token-7'})).status, 200, 'trailing newline trimmed');
  assert.equal((await post(`${base}/api/push/calendar`, body, {'X-Push-Token': 'saved-token-9'})).status, 401, 'the old token stops working');
}));

test('Houston Tesla: Teslemetry vehicle data for the card', async () => {
  const {teslaBoard, placeLabel} = await import('../houston.mjs');
  const t = teslaBoard({display_name: 'Blackbird', state: 'online',
    charge_state: {battery_level: 78, battery_range: 241.6, charging_state: 'Charging', charge_limit_soc: 80, time_to_full_charge: 0.25, charger_power: 11, timestamp: Date.parse('2026-12-04T22:00:00Z')},
    drive_state: {latitude: 29.75, longitude: -95.41, shift_state: null, speed: null},
    vehicle_state: {locked: true, sentry_mode: false, odometer: 1234.6, car_version: '2026.44.1 abc123'},
    climate_state: {inside_temp: 21, outside_temp: 28.5, is_climate_on: false}});
  assert.deepEqual(t, {name: 'Blackbird', state: 'online', battery: 78, range: 242, charging: 'Charging', limit: 80, minutes_to_full: 15, charger_kw: 11, locked: true, sentry: false,
    inside_f: 70, outside_f: 83, climate_on: false, odometer: 1235, software: '2026.44.1', driving: false, speed: null, location: {lat: 29.75, lon: -95.41, label: null}, as_of: '2026-12-04T22:00:00.000Z'});
  const bare = teslaBoard({charge_state: {usable_battery_level: 50}, drive_state: {shift_state: 'D', speed: 40}}, Date.parse('2026-12-04T22:00:00Z'));
  assert.deepEqual([bare.battery, bare.driving, bare.speed, bare.location, bare.name], [50, true, 40, null, 'Tesla Model 3']);
  assert.throws(() => teslaBoard(null), /no vehicle data/);
  assert.equal(placeLabel({neighbourhood: 'River Oaks', city: 'Houston'}), 'River Oaks, Houston');
  assert.equal(placeLabel({road: 'Main Street', town: 'Bellaire'}), 'Main Street, Bellaire');
  assert.equal(placeLabel({}), null);
});

test('Houston Tesla: Teslemetry errors become plain instructions', async () => {
  const {teslemetryTrouble} = await import('../houston.mjs');
  assert.match(teslemetryTrouble(402), /subscription or free trial/);
  assert.match(teslemetryTrouble(403), /Vehicle data/);
  assert.match(teslemetryTrouble(401), /new one/);
  assert.equal(teslemetryTrouble(500, 'boom'), 'Teslemetry answered 500: boom');
});

test('Houston Tesla: uses the car the subscription covers, not just the first one', async () => {
  const {teslaRead} = await import('../houston.mjs');
  const calls = [];
  const get = async url => {
    calls.push(url.replace(/\?.*/, ''));
    if (url.endsWith('/api/1/vehicles')) return {response: [{vin: 'VINOFF0000001'}, {vin: 'VINON00000002'}]};
    if (url.includes('VINOFF0000001')) { const e = Error('api.teslemetry.com answered 402'); e.status = 402; throw e; }
    if (url.includes('nominatim')) return {address: {suburb: 'Montrose', city: 'Houston'}};
    return {response: {display_name: 'Navi', charge_state: {battery_level: 64, battery_range: 199}, drive_state: {latitude: 29.74, longitude: -95.39}}};
  };
  const t = await teslaRead('tok-a', null, get);
  assert.deepEqual([t.name, t.battery, t.location.label], ['Navi', 64, 'Montrose, Houston']);
  calls.length = 0;
  await teslaRead('tok-a', t, get);
  assert.deepEqual(calls.filter(c => c.includes('/vehicles/')), ['https://api.teslemetry.com/api/1/vehicles/VINON00000002/vehicle_data'], 'remembers the car that answered');
  const none = async url => { if (url.endsWith('/api/1/vehicles')) return {response: [{vin: 'VINOFF0000001'}]}; const e = Error('api.teslemetry.com answered 402'); e.status = 402; throw e; };
  await assert.rejects(teslaRead('tok-b', null, none), e => e.status === 402, 'no covered car: the 402 comes through');
});

// Shaped like Trane Home's /mobile/houses/<id> answer (the Nexia API).
const traneHouse = devices => ({success: true, result: {id: 4242, name: 'River Oaks', _links: {child: [
  {href: 'https://www.tranehome.com/mobile/houses/4242/devices', data: {items: devices}},
  {href: 'https://www.tranehome.com/mobile/houses/4242/automations', data: {items: []}}]}}});
const zone = (name, temp, heat, cool, extra = {}) => ({name, temperature: temp, setpoints: {heat, cool}, zone_status: '', current_zone_mode: 'AUTO',
  settings: [{type: 'zone_mode', current_value: 'AUTO'}, {type: 'run_mode', current_value: 'run_schedule'}], features: [{name: 'thermostat', temperature: temp, scale: 'f'}], ...extra});

test('Houston AC: Trane Home thermostats for the card', () => {
  const one = traneBoard(traneHouse([{type: 'xxl_thermostat', name: 'Hallway', system_status: 'Cooling', connected: true, has_outdoor_temperature: true, outdoor_temperature: '84', indoor_humidity: '52',
    last_updated_at: '2026-12-04T16:20:00.000-06:00', zones: [zone('NativeZone', 74, 68, 72, {settings: [{type: 'zone_mode', current_value: 'COOL'}]})],
    features: [{name: 'thermostat', temperature: 74, status: 'Cooling', scale: 'f'}, {name: 'thermostat_mode', value: 'COOL'}],
    settings: [{type: 'system_mode', current_value: 'COOL'}, {type: 'fan_mode', current_value: 'auto', options: [{label: 'Auto', value: 'auto'}, {label: 'On', value: 'on'}]}, {type: 'scale', current_value: 'f'}]}]), Date.parse('2026-12-04T22:21:00Z'));
  assert.equal(one.house, 'River Oaks');
  assert.deepEqual(one.thermostats[0], {name: 'Hallway', online: true, status: 'Cooling', mode: 'Cool', temp: 74, heat: 68, cool: 72, fan: 'Auto', humidity: 52, outdoor: 84,
    scale: 'F', hold: null, zones: [], updated: '2026-12-04T22:20:00.000Z'});
  const two = traneBoard(traneHouse([
    {type: 'xxl_thermostat', name: 'Downstairs', system_status: 'System Idle', has_outdoor_temperature: true, outdoor_temperature: '84', indoor_humidity: '--',
      zones: [zone('Living', 71, 63, 79), zone('Kitchen', 73, 63, 76, {zone_status: 'Damper Open'})], features: [{name: 'thermostat', temperature: 71, status: 'System Idle', scale: 'f'}], settings: []},
    {type: 'xxl_thermostat', name: 'Upstairs', system_status: 'NOT CONNECTED', connected: false, has_outdoor_temperature: false, zones: [zone('NativeZone', 76, 66, 75)], features: [], settings: []},
    {type: 'xxl_lock', name: 'Front door'}]));
  assert.equal(two.thermostats.length, 2, 'only thermostats');
  const [down, up] = two.thermostats;
  assert.equal(down.status, 'Idle'); assert.equal(down.humidity, null, '"--" is no reading'); assert.equal(down.mode, 'Auto'); assert.equal(down.hold, 'Schedule');
  assert.deepEqual(down.zones.map(z => [z.name, z.temp, z.status, z.cool]), [['Living', 71, '', 79], ['Kitchen', 73, 'Damper Open', 76]]);
  assert.equal(up.online, false); assert.equal(up.status, 'Offline'); assert.equal(up.outdoor, null); assert.equal(up.temp, 76);
  assert.deepEqual(['Heating', 'System Off', 'Waiting...', 'Fan Running', ''].map(traneStatus), ['Heating', 'Off', 'Waiting', 'Fan running', 'Idle']);
  assert.throws(() => traneBoard(traneHouse([{type: 'xxl_lock', name: 'Front door'}])), /No thermostat/);
  assert.throws(() => traneBoard({success: true, result: null}), /no home data/);
});

test('Houston AC: signs in to Trane Home once and keeps only the session', async () => {
  const calls = [];
  const req = async (url, o) => {
    calls.push({url, ...o});
    if (url.endsWith('/mobile/accounts/sign_in')) return {success: true, result: {mobile_id: 777, api_key: 'k-123'}};
    if (url.endsWith('/mobile/session')) return {success: true, result: {_links: {child: [{href: 'https://www.tranehome.com/mobile/houses/4242', data: {id: 4242, name: 'River Oaks'}}]}}};
    throw Error(`unexpected ${url}`);
  };
  const s = await traneSignIn('me@example.com', 'pw-secret', req);
  assert.deepEqual({mobile_id: s.mobile_id, api_key: s.api_key, house_id: s.house_id, house: s.house}, {mobile_id: 777, api_key: 'k-123', house_id: 4242, house: 'River Oaks'});
  assert.ok(!JSON.stringify(s).includes('pw-secret'), 'the password is not part of what gets saved');
  assert.equal(calls[0].url, 'https://www.tranehome.com/mobile/accounts/sign_in');
  assert.equal(calls[0].body.login, 'me@example.com'); assert.equal(calls[0].body.password, 'pw-secret'); assert.equal(calls[0].session, undefined);
  assert.deepEqual(calls[1].session, {mobile_id: 777, api_key: 'k-123', device_uuid: s.device_uuid}); assert.equal(calls[1].body.device_uuid, s.device_uuid);
  const bad = Object.assign(Error('Invalid username or password.'), {status: 401});
  await assert.rejects(traneSignIn('me@example.com', 'nope', async () => { throw bad; }), /Invalid username/);
  assert.match(traneTrouble({status: 302}), /Sign in again/); assert.match(traneTrouble({status: 404}), /Sign in again/);
});

test('Houston AC: the remote\'s Trane sign-in is home-network only and checks its input', () => withServer(async base => {
  const url = `${base}/api/houston/trane`;
  assert.equal((await post(url, {email: 'me@example.com', password: 'x'}, {Origin: 'http://evil.example'})).status, 403);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await post(url, {email: 'me@example.com'})).status, 400);
  assert.equal((await post(url, {email: 'me@example.com', password: 'x'.repeat(201)})).status, 400);
  const out = await post(url, {signOut: true});
  assert.equal(out.status, 200); assert.equal((await out.json()).signedIn, false);
  const keys = await (await fetch(`${base}/api/houston/keys`)).json();
  assert.deepEqual(keys.trane, {set: false, house: null});
  const page = await (await fetch(`${base}/houston`)).text();
  assert.match(page, /id="c-ac"/); assert.doesNotMatch(page, /id="c-home"/);
}));
