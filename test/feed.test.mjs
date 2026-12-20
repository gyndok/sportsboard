import test from 'node:test';
import assert from 'node:assert/strict';
import {todaysEvents, feedHealth} from '../server.mjs';

// The TV wall's odds chart matches games against today's scores. A league that fails is left
// out of the games, and feedHealth() says so (and which leagues are on older scores), so the
// remote can say why a game wasn't found instead of only "no game found".
test('today\'s scores for the odds chart: failed and stale leagues are reported, not hidden', async () => {
  const realFetch = globalThis.fetch, realNow = Date.now;
  const answer = events => ({ok: true, status: 200, json: async () => ({events})});
  try {
    let down = new Set(['nba']);
    globalThis.fetch = async url => { const l = String(url).match(/sports\/[^/]+\/([^/]+)\/scoreboard/)[1]; if (down.has(l)) throw Error('feed down'); return answer([]); };
    let games = await todaysEvents();
    assert.deepEqual(Object.keys(games).sort(), ['MLB', 'NCAAF', 'NFL', 'NHL'], 'the league that failed has no games, not an empty schedule');
    assert.deepEqual(feedHealth().failed, ['NBA']); assert.deepEqual(feedHealth().stale, []);
    // A minute later MLB's feed fails: its last scores are kept and marked as older.
    const t0 = realNow(); Date.now = () => t0 + 60000; down = new Set(['nba', 'mlb']);
    games = await todaysEvents();
    assert.ok(games.MLB, 'MLB keeps its last scores');
    assert.deepEqual(feedHealth().failed, ['NBA']);
    assert.deepEqual(feedHealth().stale.map(x => x.league), ['MLB']);
    assert.ok(Number.isFinite(Date.parse(feedHealth().stale[0].updated)), 'with when they were received');
    // Back: nothing to report.
    down = new Set(); Date.now = () => t0 + 120000;
    await todaysEvents();
    assert.deepEqual(feedHealth(), {...feedHealth(), failed: [], stale: []});
  } finally { globalThis.fetch = realFetch; Date.now = realNow; }
});
