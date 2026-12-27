import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createServer} from '../server.mjs';
import {trust, certUrlOk, checkChain, verifyAlexa, fromInternet, skillModel, channelWords, gameLine, findTeamGame} from '../alexa.mjs';

// Test-only certificates (see test/fixtures/alexa/README.md) and a fixed clock inside their
// validity, so nothing here depends on today's date or the network.
const fx = name => readFileSync(new URL(`./fixtures/alexa/${name}`, import.meta.url), 'utf8');
const NOW = Date.parse('2030-06-01T12:00:00Z');
const CERT_URL = 'https://s3.amazonaws.com/echo.api/echo-api-cert-test.pem';
trust.roots = [fx('test-root.pem')];
trust.now = () => NOW;
let served = fx('chain.pem');
trust.fetchChain = async url => { assert.equal(url, CERT_URL); return served; };
const SKILL = 'amzn1.ask.skill.00000000-1111-2222-3333-444444444444';
process.env.ALEXA_SKILL_ID = SKILL;

const request = (req, {at = NOW, skill = SKILL} = {}) => ({version: '1.0',
  session: {new: true, sessionId: 's', application: {applicationId: skill}},
  context: {System: {application: {applicationId: skill}}},
  request: {requestId: 'r', locale: 'en-US', timestamp: new Date(at).toISOString(), ...req}});
const intent = (name, slots = {}) => ({type: 'IntentRequest', intent: {name, confirmationStatus: 'NONE',
  slots: Object.fromEntries(Object.entries(slots).map(([k, v]) => [k, {name: k, value: v, confirmationStatus: 'NONE'}]))}});
const sign = raw => crypto.sign('sha256', Buffer.from(raw), fx('test-leaf-key.pem')).toString('base64');
const signed = (body, extra = {}) => { const raw = JSON.stringify(body); return {raw, headers: {'Content-Type': 'application/json', SignatureCertChainUrl: CERT_URL, 'Signature-256': sign(raw), ...extra}}; };
async function withServer(fn) {
  const server = createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(r => server.close(r)); }
}
const ask = async (base, body) => { const {raw, headers} = signed(body); const r = await fetch(`${base}/alexa`, {method: 'POST', headers, body: raw}); return {status: r.status, d: await r.json()}; };

test('Alexa: only Amazon\'s certificate address is accepted (Amazon\'s own examples)', () => {
  for (const u of ['https://s3.amazonaws.com/echo.api/echo-api-cert.pem', 'https://s3.amazonaws.com:443/echo.api/echo-api-cert.pem', 'https://s3.amazonaws.com/echo.api/../echo.api/echo-api-cert.pem', 'HTTPS://s3.amazonaws.com/echo.api/x.pem', 'https://S3.AMAZONAWS.COM/echo.api/x.pem'])
    assert.equal(certUrlOk(u), true, u);
  for (const u of ['http://s3.amazonaws.com/echo.api/echo-api-cert.pem', 'https://notamazon.com/echo.api/echo-api-cert.pem', 'https://s3.amazonaws.com/EcHo.aPi/echo-api-cert.pem', 'https://s3.amazonaws.com/invalid.path/echo-api-cert.pem', 'https://s3.amazonaws.com:563/echo.api/echo-api-cert.pem', 'not a url'])
    assert.equal(certUrlOk(u), false, u);
});

test('Alexa: the certificate chain must be valid now, name echo-api.amazon.com and lead to a trusted root', () => {
  assert.match(checkChain(fx('chain.pem'), NOW).subject, /echo-api\.amazon\.com/);
  assert.throws(() => checkChain(fx('nosan-chain.pem'), NOW), /echo-api\.amazon\.com/);
  assert.throws(() => checkChain(fx('untrusted-chain.pem'), NOW), /trusted root|chain/);
  assert.throws(() => checkChain(fx('chain.pem'), Date.parse('2200-01-01T00:00:00Z')), /expired/);
  assert.throws(() => checkChain(fx('chain.pem'), Date.parse('2020-01-01T00:00:00Z')), /not yet valid|expired/);
  assert.throws(() => checkChain('', NOW), /no certificate/);
});

test('Alexa: Amazon\'s real chain leads to the trusted roots (it ends in cross-signed copies of them)', () => {
  const saved = trust.roots;
  trust.roots = null; // Node's own root store, as on the Mini
  try { assert.match(checkChain(fx('amazon-echo-api-2023.pem'), Date.parse('2023-06-01T00:00:00Z')).subject, /echo-api\.amazon\.com/); }
  finally { trust.roots = saved; }
});

test('Alexa: the body must be signed by that certificate and recent', async () => {
  const body = request({type: 'LaunchRequest'}), {raw, headers} = signed(body);
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal((await verifyAlexa(h, Buffer.from(raw))).request.type, 'LaunchRequest');
  await assert.rejects(verifyAlexa(h, Buffer.from(raw.replace('LaunchRequest', 'IntentRequest'))), /signature/, 'a changed body');
  await assert.rejects(verifyAlexa({...h, 'signature-256': sign('something else')}, Buffer.from(raw)), /signature/);
  await assert.rejects(verifyAlexa({...h, 'signature-256': undefined}, Buffer.from(raw)), /unsigned/);
  await assert.rejects(verifyAlexa({...h, signaturecertchainurl: 'https://evil.example/echo.api/x.pem'}, Buffer.from(raw)), /Amazon/);
  const old = signed(request({type: 'LaunchRequest'}, {at: NOW - 151e3}));
  await assert.rejects(verifyAlexa({...h, 'signature-256': old.headers['Signature-256']}, Buffer.from(old.raw)), /too old/, 'more than 150 s old');
});

test('Alexa: requests from the internet reach only /alexa', () => withServer(async base => {
  assert.equal(fromInternet({headers: {}}), false);
  assert.equal(fromInternet({headers: {'x-forwarded-for': '100.101.2.3'}}), false, 'a tailnet device through Tailscale Serve');
  assert.equal(fromInternet({headers: {'x-forwarded-for': '203.0.113.9'}}), true);
  assert.equal(fromInternet({headers: {'tailscale-funnel-request': '?1'}}), true);
  for (const path of ['/api/wall', '/remote', '/api/alexa/model', '/api/houston/all', '/'])
    assert.equal((await fetch(base + path, {headers: {'X-Forwarded-For': '203.0.113.9'}})).status, 403, path);
  assert.equal((await fetch(base + '/api/wall', {method: 'POST', headers: {'Tailscale-Funnel-Request': '?1', 'Content-Type': 'application/json'}, body: '{"mode":"off"}'})).status, 403);
  assert.equal((await fetch(base + '/api/wall', {headers: {'X-Forwarded-For': '100.101.2.3'}})).status, 200, 'the tailnet still works');
  assert.equal((await fetch(base + '/alexa', {headers: {'X-Forwarded-For': '203.0.113.9'}})).status, 405);
  const unsigned = await fetch(base + '/alexa', {method: 'POST', headers: {'X-Forwarded-For': '203.0.113.9', 'Content-Type': 'application/json'}, body: JSON.stringify(request(intent('OffIntent')))});
  assert.equal(unsigned.status, 400, 'an unsigned request does nothing');
}));

test('Alexa: voice commands change the wall through its own API', () => withServer(async base => {
  let r = await ask(base, request({type: 'LaunchRequest'}));
  assert.equal(r.status, 200); assert.equal(r.d.response.shouldEndSession, false);
  r = await ask(base, request(intent('ModeIntent', {mode: 'the Houston view'})));
  assert.equal(r.d.response.outputSpeech.text, 'The Houston view.');
  assert.equal((await (await fetch(`${base}/api/wall`)).json()).state.mode, 'houston');
  r = await ask(base, request(intent('ModeIntent', {mode: 'banana'})));
  assert.match(r.d.response.outputSpeech.text, /Which one/);
  r = await ask(base, request(intent('OffIntent')));
  assert.equal(r.d.response.outputSpeech.text, 'The wall is off.');
  assert.equal((await (await fetch(`${base}/api/wall`)).json()).state.mode, 'off');
  r = await ask(base, request(intent('ChannelIntent', {channel: 'Nope TV', screen: '2'})));
  assert.match(r.d.response.outputSpeech.text, /don't have a saved channel/);
  r = await ask(base, request(intent('StatusIntent')));
  assert.equal(r.d.response.outputSpeech.text, 'The wall is off.');
  r = await ask(base, request(intent('AMAZON.HelpIntent')));
  assert.match(r.d.response.outputSpeech.text, /game day/);
  r = await ask(base, request(intent('OffIntent'), {skill: 'amzn1.ask.skill.someone-else'}));
  assert.equal(r.status, 400, 'signed by Amazon, but for another skill');
  const st = await (await fetch(`${base}/api/alexa/status`)).json();
  assert.equal(st.skillId, true); assert.equal(st.lastHeard.heard, 'AMAZON.HelpIntent');
}));

test('Alexa: the skill model lists the saved channels in words Alexa accepts', () => withServer(async base => {
  assert.deepEqual(channelWords({id: 'cbs', name: 'CBS (KHOU 11)'}), {main: 'CBS', syn: ['KHOU 11']});
  assert.deepEqual(channelWords({id: 'espnplus', name: 'ESPN+', aliases: ['ESPN Plus', 'E S P N plus']}), {main: 'ESPN plus', syn: ['E S P N plus']});
  assert.deepEqual(channelWords({id: 'golf', name: 'Golf Channel', aliases: ['GOLF', 'Golf']}).syn, ['GOLF'], 'one spelling per word');
  const dup = skillModel([{id: 'a', name: 'FOX 26', aliases: ['FOX']}, {id: 'b', name: 'FOX Sports 1', aliases: ['FOX', 'FS1']}]).interactionModel.languageModel.types.find(t => t.name === 'CHANNEL').values;
  assert.deepEqual(dup.map(v => v.name.synonyms), [['FOX'], ['FS1']], 'a word belongs to one channel');
  const m = skillModel([{id: 'cbs', name: 'CBS (KHOU 11)', aliases: ['CBS']}, {id: 'fs1', name: 'FS1', aliases: ['Fox Sports 1']}]).interactionModel.languageModel;
  assert.equal(m.invocationName, 'sports board');
  const chan = m.types.find(t => t.name === 'CHANNEL').values;
  assert.deepEqual(chan.map(v => [v.id, v.name.value, v.name.synonyms]), [['cbs', 'CBS', ['KHOU 11']], ['fs1', 'FS1', ['Fox Sports 1']]]);
  const samples = m.intents.flatMap(i => i.samples || []);
  assert.equal(new Set(samples).size, samples.length, 'no sample is used twice');
  assert.ok(samples.every(s => !/[+()&!?,]/.test(s) && s === s.toLowerCase()), 'lowercase, no punctuation Alexa rejects');
  for (const i of m.intents) for (const s of i.samples || []) for (const [, name] of s.matchAll(/\{(\w+)\}/g)) assert.ok(i.slots.some(x => x.name === name), `${i.name}: ${s}`);
  const r = await fetch(`${base}/api/alexa/model`);
  assert.equal(r.status, 200); assert.match(r.headers.get('content-disposition'), /sportsboard-alexa-model\.json/);
  assert.equal((await r.json()).interactionModel.languageModel.invocationName, 'sports board');
}));

test('Alexa: a game in a sentence', () => {
  const g = (state, as, hs, status = '', date = '2030-06-01T19:30:00Z') => ({state, status, date, teams: [{name: 'Phoenix Suns', short: 'Suns', abbr: 'PHX', score: String(as)}, {name: 'Houston Rockets', short: 'Rockets', abbr: 'HOU', score: String(hs)}]});
  assert.equal(gameLine(g('in', 50, 54, '4:12 - 3rd')), 'The Rockets lead the Suns 54 to 50, 4:12 left in the 3rd.');
  assert.equal(gameLine(g('in', 60, 60, 'Halftime')), 'The Suns and the Rockets are tied at 60, Halftime.');
  assert.equal(gameLine(g('post', 112, 104)), 'Final: the Suns beat the Rockets 112 to 104.');
  assert.match(gameLine(g('pre', 0, 0)), /^The Suns play the Rockets at \d{1,2}:30 (AM|PM)\.$/);
  const events = {NBA: [g('post', 1, 2), g('in', 3, 4)], NFL: [{state: 'pre', date: '', teams: [{name: 'Houston Texans', short: 'Texans', abbr: 'HOU'}, {name: 'Pittsburgh Steelers', short: 'Steelers', abbr: 'PIT'}]}]};
  assert.equal(findTeamGame(events, 'Rockets').state, 'in', 'the live game first');
  assert.equal(findTeamGame(events, 'the Houston Rockets').state, 'in');
  assert.equal(findTeamGame(events, 'Texans').teams[0].short, 'Texans');
  assert.equal(findTeamGame(events, 'Lakers'), null);
});
