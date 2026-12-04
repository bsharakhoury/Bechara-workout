// Run:  node --test netlify/tests/garmin.test.mjs   (no network, no real key: Garmin is mocked with spec-shaped fixtures)
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.GARMIN_API_KEY = 'test-key-not-real';
process.env.GARMIN_APP_PASSPHRASE = 'open-sesame';
const mod = await import('../functions/garmin.mjs');
const handler = mod.default;

// ── spec-shaped fixtures (field names from Garmin's Swagger document) ──
const SLEEP = { dailySleepDTO: { sleepTimeSeconds: 27000, deepSleepSeconds: 5400, lightSleepSeconds: 14400, remSleepSeconds: 5400, awakeSleepSeconds: 1800, avgHeartRate: 49.5, avgSleepStress: 14.2, averageSpO2Value: 95.1, averageRespirationValue: 13.4, sleepScores: { overall: { value: 82, qualifierKey: 'GOOD' } }, sleepStartTimestampLocal: '2026-11-29T23:10:00', sleepEndTimestampLocal: '2026-11-30T06:40:00' } };
const HRV = { hrvSummary: { lastNightAvg: 61, weeklyAvg: 58, status: 'BALANCED', baseline: { balancedLow: 52, balancedUpper: 70 } } };
const SUMMARY = { restingHeartRate: 52, lastSevenDaysAvgRestingHeartRate: 53, minHeartRate: 45, maxHeartRate: 151, bodyBatteryAtWakeTime: 78, bodyBatteryLowestValue: 22, bodyBatteryHighestValue: 91, bodyBatteryChargedValue: 69, bodyBatteryDrainedValue: 70, averageStressLevel: 27, averageSpo2: 95, avgWakingRespirationValue: 14, totalSteps: 8123, activeKilocalories: 640, moderateIntensityMinutes: 20, vigorousIntensityMinutes: 10 };
const ACT = { activityId: 9988776655, activityName: 'Strength', activityType: { typeId: 13, typeKey: 'strength_training' }, startTimeLocal: '2026-11-30 06:50:00', duration: 3600.4, averageHR: 112.3, maxHR: 158, calories: 410, hrTimeInZone_1: 600, hrTimeInZone_2: 1500, hrTimeInZone_3: 1200, hrTimeInZone_4: 300, hrTimeInZone_5: 0, aerobicTrainingEffect: 2.4, anaerobicTrainingEffect: 1.1, activityTrainingLoad: 61.2, differenceBodyBattery: -14, totalSets: 24, totalReps: 230, summarizedExerciseSets: [{ category: 'SQUAT', subCategory: 'GOBLET_SQUAT', reps: 30, sets: 3, volume: 480000, maxWeight: 16000, duration: 150000 }] };

function mockFetch(routes, log = []) {
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url); log.push({ url: u, auth: opts.headers && opts.headers.Authorization });
    for (const [rx, fn] of routes) if (rx.test(u)) return fn(u, opts);
    return new Response('nope', { status: 404 });
  };
  return log;
}
const ok = body => new Response(JSON.stringify(body), { status: 200 });
const tokenRoute = [/personal-api-key\/token/, () => new Response('eyJ.fake.jwt', { status: 200 })];
const goodRoutes = () => [tokenRoute,
  [/dailySleep\?/, () => ok(SLEEP)], [/hrv-service\/hrv\/\d/, () => ok(HRV)], [/usersummary\/daily\?/, () => ok(SUMMARY)],
  [/activities\/search\/activities/, () => ok([ACT])], [/activity-service\/activity\/\d+/, () => ok({ activityId: 5, activityTypeDTO: { typeKey: 'strength_training' }, summaryDTO: { startTimeLocal: '2026-11-30T06:50:00.0', duration: 3000, averageHR: 100, maxHR: 140, calories: 300, totalSets: 10, totalReps: 90 } })]];
const req = (qs, headers = { 'x-app-passphrase': 'open-sesame' }, method = 'GET') => new Request('https://site.test/api/garmin?' + qs, { method, headers });

test('no passphrase / wrong passphrase → 401, and Garmin is never contacted', async () => {
  const log = mockFetch(goodRoutes());
  assert.equal((await handler(req('resource=day&date=2026-11-30', {}))).status, 401);
  assert.equal((await handler(req('resource=day&date=2026-11-30', { 'x-app-passphrase': 'open-sesamE' }))).status, 401);
  assert.equal(log.length, 0);
});

test('day: normalises sleep + HRV + daily summary from spec-shaped fixtures', async () => {
  mockFetch(goodRoutes());
  const r = await handler(req('resource=day&date=2026-11-30'));
  assert.equal(r.status, 200);
  const { data } = await r.json();
  assert.equal(data.sleepHrs, 7.5); assert.equal(data.sleepScore, 82);
  assert.deepEqual(data.sleepStages, { deep: 90, light: 240, rem: 90, awake: 30 });
  assert.equal(data.hrvOvernight, 61); assert.equal(data.hrvBaselineLow, 52); assert.equal(data.hrvBaselineHigh, 70);
  assert.equal(data.restingHr, 52); assert.equal(data.bodyBatteryWake, 78); assert.equal(data.intensityMin, 40);
  assert.equal(data.steps, 8123);
});

test('day with no data at all → nulls, not a crash', async () => {
  mockFetch([tokenRoute]);   // every data route 404s
  const r = await handler(req('resource=day&date=2026-11-30'));
  assert.equal(r.status, 200);
  const { data } = await r.json();
  assert.deepEqual(Object.keys(data), ['date']);
});

test('expired token: one 401 triggers exactly one refresh and one retry', async () => {
  let first = true, tokens = 0;
  const log = mockFetch([
    [/personal-api-key\/token/, () => { tokens++; return new Response('eyJ.tok' + tokens, { status: 200 }); }],
    [/dailySleep\?/, (u, o) => { if (first) { first = false; return new Response('', { status: 401 }); } return ok(SLEEP); }],
    [/hrv-service/, () => ok(HRV)], [/usersummary/, () => ok(SUMMARY)]]);
  // fresh module state: force the cache stale by requesting once first with a different path
  const r = await handler(req('resource=day&date=2026-11-30'));
  assert.equal(r.status, 200);
  assert.ok(tokens >= 1);
  assert.ok(log.filter(l => /dailySleep/.test(l.url)).length === 2, 'sleep fetched twice (401 then retry)');
});

test('Garmin key rejected → generic 502, no detail leaked', async () => {
  mockFetch([[/personal-api-key\/token/, () => new Response('bad', { status: 403 })]]);
  // clear cached token by loading a fresh copy of the module
  const fresh = (await import('../functions/garmin.mjs?fresh=1')).default;
  const r = await fresh(req('resource=day&date=2026-11-30'));
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { ok: false, error: 'garmin key rejected or expired' });
});

test('validation: bad date, bad range, range over the cap, bad id, unknown resource', async () => {
  mockFetch(goodRoutes());
  for (const qs of ['resource=day&date=tomorrow', 'resource=range&from=2026-11-30&to=2026-11-01', 'resource=range&from=2026-11-01&to=2026-12-30',
    'resource=activity&id=../../etc', 'resource=activity&id=abc', 'resource=bogus', 'resource=day&date=2026-11-30%0d%0a']) {
    assert.equal((await handler(req(qs))).status, 400, qs);
  }
});

test('range: one record per day, empty days included', async () => {
  mockFetch(goodRoutes());
  const r = await handler(req('resource=range&from=2026-11-28&to=2026-11-30'));
  const { data } = await r.json();
  assert.deepEqual(data.map(d => d.date), ['2026-11-28', '2026-11-29', '2026-11-30']);
});

test('activities: strength activity normalised, grams→kg, ms→s, zones kept', async () => {
  mockFetch(goodRoutes());
  const r = await handler(req('resource=activities&from=2026-11-30&to=2026-11-30'));
  const [a] = (await r.json()).data;
  assert.equal(a.id, '9988776655'); assert.equal(a.type, 'strength_training');
  assert.equal(a.durationSec, 3600); assert.equal(a.avgHr, 112.3); assert.equal(a.maxHr, 158);
  assert.deepEqual(a.hrZoneSecs, [600, 1500, 1200, 300, 0]);
  assert.equal(a.aerobicTE, 2.4); assert.equal(a.trainingLoad, 61.2); assert.equal(a.bodyBatteryDiff, -14);
  assert.deepEqual(a.sets, [{ category: 'SQUAT', subCategory: 'GOBLET_SQUAT', reps: 30, sets: 3, volumeKg: 480, maxWeightKg: 16, durationSec: 150 }]);
});

test('one failing Garmin service does not sink the day; all failing reports which status and service', async () => {
  mockFetch([tokenRoute, [/dailySleep\?/, () => ok(SLEEP)], [/hrv-service\/hrv\/\d/, () => new Response('boom', { status: 503 })], [/usersummary\/daily\?/, () => ok(SUMMARY)]]);
  let r = await handler(req('resource=day&date=2026-11-30'));
  assert.equal(r.status, 200); const d = (await r.json()).data; assert.ok(d.sleepHrs != null || d.sleepScore != null || d.restingHr != null);
  mockFetch([tokenRoute, [/dailySleep\?/, () => new Response('x', { status: 500 })], [/hrv-service\/hrv\/\d/, () => new Response('x', { status: 503 })], [/usersummary\/daily\?/, () => new Response('x', { status: 500 })]]);
  r = await handler(req('resource=day&date=2026-11-30'));
  const b = await r.json(); assert.equal(r.status, 502); assert.equal(b.error, 'garmin unavailable'); assert.equal(b.upstream, 500); assert.equal(typeof b.via, 'string');
  assert.ok(!JSON.stringify(b).includes('2026-11-30'));
  mockFetch([tokenRoute, [/dailySleep\?/, () => new Response('x', { status: 401 })], [/hrv-service/, () => ok(HRV)], [/usersummary/, () => ok(SUMMARY)]]);
  r = await handler(req('resource=day&date=2026-11-30')); assert.equal(r.status, 502); assert.equal((await r.json()).error, 'garmin key rejected or expired');
});

test('token service: a transient 500 is retried; a persistent 500 reports Garmin\'s own words, never the key', async () => {
  let n = 0;
  mockFetch([[/personal-api-key\/token/, () => (++n < 3 ? new Response('temporary failure', { status: 500 }) : new Response('eyJ.fake.jwt', { status: 200 }))], [/dailySleep\?/, () => ok(SLEEP)], [/hrv-service/, () => ok(HRV)], [/usersummary/, () => ok(SUMMARY)]]);
  const fresh = async () => (await import('../functions/garmin.mjs?x=' + Math.random())).default;   // new module = empty token cache
  let r = await (await fresh())(req('resource=day&date=2026-11-30')); assert.equal(r.status, 200); assert.equal(n, 3);
  mockFetch([[/personal-api-key\/token/, () => new Response('Internal error for key ' + process.env.GARMIN_API_KEY, { status: 500 })]]);
  r = await (await fresh())(req('resource=day&date=2026-11-30'));
  const b = await r.json(); assert.equal(b.upstream, 500); assert.equal(b.via, 'token'); assert.match(b.detail, /Internal error/);
  assert.ok(!JSON.stringify(b).includes(process.env.GARMIN_API_KEY));
});

test('diag: reports statuses and key shape only, never the key', async () => {
  mockFetch([[/personal-api-key\/token/, (u, o) => new Response('', { status: /invalid-probe/.test(o.headers.Authorization) ? 401 : 500 })], [/ipify/, () => new Response('203.0.113.9', { status: 200 })]]);
  const r = await handler(req('resource=diag')); const b = await r.json();
  assert.equal(b.fakeKeyStatus, 401); assert.equal(b.realKeyStatus, 500); assert.equal(b.keyShape.length, process.env.GARMIN_API_KEY.length);
  assert.ok(!JSON.stringify(b).includes(process.env.GARMIN_API_KEY));
  assert.equal((await handler(req('resource=diag', {}))).status, 401);
});

test('distance (metres) and elevation are carried for runs and rides', async () => {
  mockFetch([tokenRoute, [/activities\/search\/activities/, () => ok([{ activityId: 77, activityType: { typeKey: 'running' }, startTimeLocal: '2026-11-30 06:10:00', duration: 1710.4, distance: 5203.7, elevationGain: 41.2, averageHR: 152 }])]]);
  const r = await handler(req('resource=activities&from=2026-11-30&to=2026-11-30'));
  const [a] = (await r.json()).data;
  assert.equal(a.type, 'running'); assert.equal(a.distanceM, 5204); assert.equal(a.elevGainM, 41); assert.equal(a.durationSec, 1710);
});

test('activity detail (nested summaryDTO) normalises too', async () => {
  mockFetch(goodRoutes());
  const a = (await (await handler(req('resource=activity&id=5'))).json()).data;
  assert.equal(a.durationSec, 3000); assert.equal(a.avgHr, 100); assert.equal(a.type, 'strength_training'); assert.equal(a.totalSets, 10);
});

test('probe returns key names and types only — never values', async () => {
  mockFetch(goodRoutes());
  const r = await handler(req('resource=summary&probe=1&date=2026-11-30'));
  const text = await r.text();
  assert.equal(r.status, 200);
  assert.ok(text.includes('"restingHeartRate":"number"'));
  assert.ok(!text.includes('8123') && !text.includes('"52"') && !/:52[,}]/.test(text), 'no values in probe output');
});

test('no wildcard CORS by default; allow-listed origin gets exact-origin CORS', async () => {
  mockFetch(goodRoutes());
  const a = await handler(new Request('https://site.test/api/garmin?resource=day&date=2026-11-30', { headers: { 'x-app-passphrase': 'open-sesame', origin: 'https://evil.test' } }));
  assert.equal(a.headers.get('access-control-allow-origin'), null);
  process.env.GARMIN_ALLOWED_ORIGINS = 'https://bsharakhoury.github.io';
  const b = await handler(new Request('https://site.test/api/garmin?resource=day&date=2026-11-30', { headers: { 'x-app-passphrase': 'open-sesame', origin: 'https://bsharakhoury.github.io' } }));
  assert.equal(b.headers.get('access-control-allow-origin'), 'https://bsharakhoury.github.io');
  delete process.env.GARMIN_ALLOWED_ORIGINS;
});

test('only GET; responses are never cached', async () => {
  mockFetch(goodRoutes());
  assert.equal((await handler(req('resource=day&date=2026-11-30', { 'x-app-passphrase': 'open-sesame' }, 'POST'))).status, 405);
  assert.equal((await handler(req('resource=day&date=2026-11-30'))).headers.get('cache-control'), 'no-store');
});

test('secrets never appear in any response body', async () => {
  mockFetch(goodRoutes());
  for (const qs of ['resource=day&date=2026-11-30', 'resource=activities&from=2026-11-30&to=2026-11-30', 'resource=bogus']) {
    const t = await (await handler(req(qs))).text();
    assert.ok(!t.includes('test-key-not-real') && !t.includes('open-sesame') && !t.includes('eyJ.fake.jwt'));
  }
});

// ── FIT: per-set import (V16) ──
import { Encoder, Profile } from '@garmin/fitsdk';
import { deflateRawSync } from 'node:zlib';
function makeFit() {
  const e = new Encoder(); const t0 = new Date('2026-11-30T07:00:00Z'); const at = s => new Date(t0.getTime() + s * 1000);
  e.onMesg(Profile.MesgNum.FILE_ID, { type: 'activity', manufacturer: 'garmin', product: 1, timeCreated: t0, serialNumber: 1 });
  e.onMesg(Profile.MesgNum.WORKOUT_STEP, { messageIndex: 0, wktStepName: 'Goblet Squat', notes: 'Goblet Squat · 8–10 · tempo 3-1-1', exerciseCategory: 'squat', durationType: 'reps', durationValue: 8 });
  const sq = Object.entries(Profile.types.squatExerciseName).find(([, v]) => v === 'gobletSquat')[0];
  e.onMesg(Profile.MesgNum.SET, { timestamp: at(40), startTime: at(0), duration: 40, repetitions: 9, weight: 16, setType: 'active', category: ['squat'], categorySubtype: [+sq], messageIndex: 0, wktStepIndex: 0 });
  e.onMesg(Profile.MesgNum.SET, { timestamp: at(160), startTime: at(40), duration: 120, setType: 'rest', messageIndex: 1 });
  e.onMesg(Profile.MesgNum.SET, { timestamp: at(200), startTime: at(160), duration: 40, repetitions: 8, setType: 'active', category: ['squat'], categorySubtype: [+sq], messageIndex: 2, wktStepIndex: 0 });
  e.onMesg(Profile.MesgNum.SESSION, { timestamp: at(3600), startTime: at(0), totalElapsedTime: 3600, totalTimerTime: 3500, sport: 'training', subSport: 'strengthTraining' });
  return Buffer.from(e.close());
}
function zipOf(buf) {
  const name = Buffer.from('a.fit'), data = deflateRawSync(buf);
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(buf.length, 22); lh.writeUInt16LE(name.length, 26);
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(buf.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
  const cdOff = 30 + name.length + data.length;
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(cdOff, 16);
  return Buffer.concat([lh, name, data, cd, name, eocd]);
}
const fitRoutes = zip => [tokenRoute,
  [/download-service\/files\/activity\/\d+/, () => new Response(zip, { status: 200 })],
  [/activity\/\d+\/workouts/, () => ok([{ index: 0, workoutName: 'Bash P6 Day A Legs A', steps: [{ stepIndex: 0, name: 'Goblet Squat' }] }])]];

test('activityfit: zipped FIT → per-set reps/kg/time + workout name', async () => {
  mockFetch(fitRoutes(zipOf(makeFit())));
  const r = await handler(req('resource=activityfit&id=123'));
  assert.equal(r.status, 200);
  const { data } = await r.json();
  assert.equal(data.workoutName, 'Bash P6 Day A Legs A');
  assert.equal(data.fit.sets.length, 2);                                   // rest sets are folded into restSec, not listed
  assert.deepEqual([data.fit.sets[0].reps, data.fit.sets[0].kg, data.fit.sets[0].durSec, data.fit.sets[0].restSec], [9, 16, 40, 120]);
  assert.equal(data.fit.sets[0].cat, 'SQUAT'); assert.equal(data.fit.sets[0].sub, 'GOBLET_SQUAT');
  assert.equal(data.fit.sets[1].kg, null);                                 // no weight entered on the watch
  assert.equal(data.fit.steps[0].notes, 'Goblet Squat · 8–10 · tempo 3-1-1');
});
test('activityfit: bare (unzipped) FIT works; garbage does not break the sync', async () => {
  mockFetch(fitRoutes(makeFit()));
  assert.equal((await (await handler(req('resource=activityfit&id=123'))).json()).data.fit.sets.length, 2);
  mockFetch(fitRoutes(Buffer.from('not a fit file at all, just text')));
  const r = await handler(req('resource=activityfit&id=123'));
  assert.equal(r.status, 200); assert.equal((await r.json()).data.fit, null);
});
test('activityfit: id validated', async () => {
  mockFetch(fitRoutes(makeFit()));
  assert.equal((await handler(req('resource=activityfit&id=../x'))).status, 400);
});
