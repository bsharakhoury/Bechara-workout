// Garmin Connect Personal API proxy for the Bash Training PWA.
//
// - The Garmin key lives ONLY in the GARMIN_API_KEY environment variable (never in the repo or the page).
// - GARMIN_APP_PASSPHRASE gates every request (header x-app-passphrase) so a stranger who finds the URL gets nothing.
// - The browser can only ask for a small, allow-listed vocabulary (day / range / activities / activity / hrzones / vo2);
//   it can never make this function call an arbitrary Garmin path.
// - Nothing from Garmin is logged. Errors are generic. No wildcard CORS (same-origin only unless
//   GARMIN_ALLOWED_ORIGINS is set to a comma-separated list).
//
// Endpoint paths and field names come from Garmin's official Swagger document (checked 2026-11-29).
import { createHash, timingSafeEqual } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

const BASE = 'https://personal.connectapi.garmin.com';
const TOKEN_URL = BASE + '/personalapitoken-service/personal-api/personal-api-key/token';
const TOKEN_TTL_MS = 23 * 3600 * 1000;
const MAX_RANGE_DAYS = 14;      // per call; the app asks in smaller chunks
const CONCURRENCY = 4;
const DATE_RX = /^\d{4}-\d{2}-\d{2}$/;

let tokenCache = { token: null, at: 0 };

export const config = { path: '/api/garmin' };

// ── small helpers ───────────────────────────────────────────────────────────
const json = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra } });

function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}
const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
const round = (v, d = 1) => (num(v) == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const secToHrs = v => (num(v) == null ? null : Math.round(v / 36) / 100);          // seconds -> hours, 2 dp
const secToMin = v => (num(v) == null ? null : Math.round(v / 60));
const gToKg = v => (num(v) == null ? null : Math.round(v / 100) / 10);             // grams -> kg, 1 dp

function addDays(d, n) { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5); }
function datesIn(from, to) { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; }

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// ── Garmin access ───────────────────────────────────────────────────────────
// `via` is only the Garmin service name (e.g. 'sleep-service'): safe to show, carries no key, date or value
class UpstreamError extends Error { constructor(status, via, detail) { super('upstream'); this.status = status; this.via = via || null; this.detail = detail || null; } }
const viaOf = path => (/^\/([\w-]+)/.exec(path) || [])[1] || null;

// One token request at a time: a cold start used to fire a dozen in parallel (3 services x several days at once), which is exactly
// the kind of burst a token service rate-limits. Everyone waiting shares the one in flight.
let tokenInflight = null;
function fetchToken(force = false) {
  if (!force && tokenCache.token && Date.now() - tokenCache.at < TOKEN_TTL_MS) return Promise.resolve(tokenCache.token);
  if (!tokenInflight) tokenInflight = requestToken().finally(() => { tokenInflight = null; });
  return tokenInflight;
}
async function requestToken() {
  const key = (process.env.GARMIN_API_KEY || '').trim();
  if (!key) throw new UpstreamError(0);
  // Garmin's token service is occasionally flaky: retry 5xx / network errors twice, briefly, before giving up
  let r = null, lastErr = null;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise(res => setTimeout(res, i === 1 ? 300 : 900));
    try { r = await fetch(TOKEN_URL, { method: 'POST', headers: { Authorization: 'ApiKey ' + key } }); lastErr = null; } catch (e) { r = null; lastErr = e; continue; }
    if (r.status < 500) break;
  }
  if (!r) throw new UpstreamError(503, 'token', 'network error reaching Garmin');
  if (!r.ok) {
    // Garmin's own words (never the key): shown so a failure can be diagnosed
    let body = ''; try { body = (await r.text()).replace(key, '[key]').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 160); } catch {}
    throw new UpstreamError(r.status, 'token', body);
  }
  let t = (await r.text()).trim();
  if (t.startsWith('{')) { try { const o = JSON.parse(t); t = o.accessToken || o.access_token || o.token || ''; } catch { t = ''; } }
  if (!t) throw new UpstreamError(502);
  tokenCache = { token: t, at: Date.now() };
  return t;
}

// GET one allow-listed Garmin path. A 401 gets exactly one fresh token and one retry.
async function garminGet(path) {
  let token = await fetchToken(false);
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(BASE + path, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
    if (r.status === 401 && attempt === 0) { tokenCache = { token: null, at: 0 }; token = await fetchToken(true); continue; }
    if (r.status === 404 || r.status === 204) return null;       // no data for that day
    if (!r.ok) throw new UpstreamError(r.status, viaOf(path));
    const text = await r.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }
  throw new UpstreamError(401);
}

// Binary variant (FIT download). Same token/retry rules; capped at 8 MB.
async function garminGetRaw(path) {
  let token = await fetchToken(false);
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(BASE + path, { headers: { Authorization: 'Bearer ' + token } });
    if (r.status === 401 && attempt === 0) { tokenCache = { token: null, at: 0 }; token = await fetchToken(true); continue; }
    if (r.status === 404 || r.status === 204) return null;
    if (!r.ok) throw new UpstreamError(r.status, viaOf(path));
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length && buf.length <= 8 * 1024 * 1024 ? buf : null;
  }
  throw new UpstreamError(401);
}

// ── normalisers (all fields optional: Garmin omits and nulls freely) ────────
export function normSleep(raw) {
  const d = raw && (raw.dailySleepDTO || raw);
  if (!d || num(d.sleepTimeSeconds) == null) return {};
  const sc = d.sleepScores && typeof d.sleepScores === 'object' ? d.sleepScores : {};
  const overall = sc.overall && num(sc.overall.value) != null ? sc.overall.value : null;
  return {
    sleepHrs: secToHrs(d.sleepTimeSeconds),
    sleepScore: overall,
    sleepStages: { deep: secToMin(d.deepSleepSeconds), light: secToMin(d.lightSleepSeconds), rem: secToMin(d.remSleepSeconds), awake: secToMin(d.awakeSleepSeconds) },
    sleepAvgHr: round(d.avgHeartRate),
    sleepAvgStress: round(d.avgSleepStress),
    spo2Sleep: round(d.averageSpO2Value),
    respSleep: round(d.averageRespirationValue),
    sleepStartLocal: d.sleepStartTimestampLocal || null,
    sleepEndLocal: d.sleepEndTimestampLocal || null,
  };
}
export function normHrv(raw) {
  const s = raw && raw.hrvSummary;
  if (!s) return {};
  const b = s.baseline || {};
  return { hrvOvernight: num(s.lastNightAvg), hrvWeeklyAvg: num(s.weeklyAvg), hrvStatus: s.status || null, hrvBaselineLow: num(b.balancedLow), hrvBaselineHigh: num(b.balancedUpper) };
}
export function normSummary(raw) {
  const s = raw;
  if (!s || typeof s !== 'object') return {};
  return {
    restingHr: num(s.restingHeartRate),
    restingHr7d: num(s.lastSevenDaysAvgRestingHeartRate),
    hrMin: num(s.minHeartRate), hrMax: num(s.maxHeartRate),
    bodyBatteryWake: num(s.bodyBatteryAtWakeTime),
    bodyBatteryMin: num(s.bodyBatteryLowestValue),
    bodyBatteryMax: num(s.bodyBatteryHighestValue),
    bodyBatteryCharged: num(s.bodyBatteryChargedValue),
    bodyBatteryDrained: num(s.bodyBatteryDrainedValue),
    stressAvg: num(s.averageStressLevel) != null && s.averageStressLevel >= 0 ? s.averageStressLevel : null,
    spo2Avg: round(s.averageSpo2),
    respAvg: round(s.avgWakingRespirationValue),
    steps: num(s.totalSteps),
    activeKcal: num(s.activeKilocalories),
    intensityMin: (num(s.moderateIntensityMinutes) || 0) + 2 * (num(s.vigorousIntensityMinutes) || 0) || null,
  };
}
export function normActivity(a) {
  if (!a) return null;
  const sum = a.summaryDTO || a;                                  // detail endpoint nests the numbers in summaryDTO
  const type = (a.activityType && a.activityType.typeKey) || (a.activityTypeDTO && a.activityTypeDTO.typeKey) || null;
  const zones = [1, 2, 3, 4, 5].map(z => num(a['hrTimeInZone_' + z]) != null ? Math.round(a['hrTimeInZone_' + z]) : null);
  const sets = Array.isArray(a.summarizedExerciseSets) ? a.summarizedExerciseSets.map(e => ({
    category: e.category || null, subCategory: e.subCategory || null, reps: num(e.reps), sets: num(e.sets),
    volumeKg: gToKg(e.volume), maxWeightKg: gToKg(e.maxWeight), durationSec: num(e.duration) == null ? null : Math.round(e.duration / 1000),
  })) : null;
  return {
    id: String(a.activityId),
    name: a.activityName || null,
    type,
    startLocal: sum.startTimeLocal || a.startTimeLocal || null,
    durationSec: num(sum.duration) == null ? null : Math.round(sum.duration),
    avgHr: round(sum.averageHR), maxHr: round(sum.maxHR), minHr: round(sum.minHR),
    calories: num(sum.calories) == null ? null : Math.round(sum.calories),
    hrZoneSecs: zones.some(z => z != null) ? zones : null,
    aerobicTE: round(sum.trainingEffect != null ? sum.trainingEffect : a.aerobicTrainingEffect),
    anaerobicTE: round(sum.anaerobicTrainingEffect != null ? sum.anaerobicTrainingEffect : a.anaerobicTrainingEffect),
    trainingLoad: round(sum.activityTrainingLoad != null ? sum.activityTrainingLoad : a.activityTrainingLoad),
    bodyBatteryDiff: num(sum.differenceBodyBattery != null ? sum.differenceBodyBattery : a.differenceBodyBattery),
    recoveryHr: num(sum.recoveryHeartRate),
    distanceM: round(sum.distance, 0), elevGainM: round(sum.elevationGain, 0),
    totalSets: num(sum.totalSets != null ? sum.totalSets : a.totalSets),
    totalReps: num(sum.totalReps != null ? sum.totalReps : a.totalReps),
    sets,
  };
}

// ── FIT: per-set reps / weight / time for a strength activity ───────────────
// Garmin's download is a ZIP holding one .fit. Minimal reader: central directory -> first entry (stored or deflate).
export function unzipFirst(buf) {
  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) return buf;          // already a bare FIT
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) return null;
  const cd = buf.readUInt32LE(e + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) return null;
  const method = buf.readUInt16LE(cd + 10), csize = buf.readUInt32LE(cd + 20), lho = buf.readUInt32LE(cd + 42);
  const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
  const data = buf.subarray(start, start + csize);
  if (method === 0) return data;
  if (method === 8) return inflateRawSync(data, { maxOutputLength: 16 * 1024 * 1024 });
  return null;
}
const snake = s => String(s).replace(/([A-Z])/g, '_$1').replace(/^_/, '').toUpperCase();
export async function normFit(raw) {
  const fit = unzipFirst(raw);
  if (!fit) return null;
  const { Decoder, Stream, Profile } = await import('@garmin/fitsdk');
  const dec = new Decoder(Stream.fromBuffer(fit));
  if (!dec.isFIT()) return null;
  const { messages } = dec.read({ applyScaleAndOffset: true, expandSubFields: true, expandComponents: true, convertTypesToStrings: true, convertDateTimesToDates: true, includeUnknownData: false, mergeHeartRates: false });
  const T = Profile.types;
  const subName = (cat, n) => {
    if (n == null) return null;
    if (typeof n === 'string') return snake(n);
    const t = T[cat + 'ExerciseName'];
    return t && t[n] ? snake(t[n]) : null;
  };
  const steps = (messages.workoutStepMesgs || []).slice(0, 200).map(m => ({
    i: num(m.messageIndex), name: m.wktStepName || null, notes: m.notes || null,
    cat: Array.isArray(m.exerciseCategory) ? null : (m.exerciseCategory ? snake(m.exerciseCategory) : null),
  }));
  const all = messages.setMesgs || [];
  const sets = [];
  for (let k = 0; k < all.length && sets.length < 300; k++) {
    const s = all[k];
    if (s.setType !== 'active') continue;
    const catRaw = Array.isArray(s.category) ? s.category[0] : s.category;
    const subRaw = Array.isArray(s.categorySubtype) ? s.categorySubtype[0] : s.categorySubtype;
    const next = all[k + 1];
    sets.push({
      i: num(s.messageIndex), step: num(s.wktStepIndex),
      cat: catRaw ? snake(catRaw) : null, sub: catRaw ? subName(catRaw, subRaw) : null,
      reps: num(s.repetitions), kg: num(s.weight) == null || s.weight <= 0 ? null : round(s.weight, 1),
      durSec: num(s.duration) == null ? null : Math.round(s.duration),
      restSec: next && next.setType === 'rest' && num(next.duration) != null ? Math.round(next.duration) : null,
      start: s.startTime instanceof Date ? s.startTime.toISOString() : null,
    });
  }
  return { steps, sets };
}

// ── resources ───────────────────────────────────────────────────────────────
async function dayRecord(date) {
  // One flaky Garmin service must not sink the whole sync: a 5xx on one of the three is skipped (that field stays empty for the
  // day and is retried by the app's 2-day overlap). Auth / rate-limit problems and "all three failed" still surface.
  let firstErr = null, failed = 0;
  const soft = p => garminGet(p).catch(e => {
    if (e instanceof UpstreamError && ![0, 401, 403, 429].includes(e.status)) { failed++; firstErr = firstErr || e; return null; }
    throw e;
  });
  const [sleep, hrv, summary] = await Promise.all([
    soft('/sleep-service/sleep/dailySleep?date=' + date),
    soft('/hrv-service/hrv/' + date),
    soft('/usersummary-service/usersummary/daily?calendarDate=' + date),
  ]);
  if (failed === 3) throw firstErr;
  return { date, ...normSleep(sleep), ...normHrv(hrv), ...normSummary(summary) };
}

// Names/types only — lets the shapes be inspected without exposing a single value.
export function shapeOf(v, depth = 0) {
  if (v == null) return 'null';
  if (Array.isArray(v)) return depth > 3 ? 'array' : { _array: v.length ? shapeOf(v[0], depth + 1) : 'empty', length: v.length };
  if (typeof v === 'object') { if (depth > 3) return 'object'; const o = {}; for (const k of Object.keys(v).slice(0, 80)) o[k] = shapeOf(v[k], depth + 1); return o; }
  return typeof v;
}

async function probe(resource, p) {
  const date = p.date || addDays(new Date().toISOString().slice(0, 10), -1);
  const map = {
    sleep: '/sleep-service/sleep/dailySleep?date=' + date,
    hrv: '/hrv-service/hrv/' + date,
    summary: '/usersummary-service/usersummary/daily?calendarDate=' + date,
    bodybattery: `/wellness-service/wellness/bodyBattery/reports/daily?startDate=${date}&endDate=${date}`,
    heartrate: '/wellness-service/wellness/dailyHeartRate?date=' + date,
    activities: `/activitylist-service/activities/search/activities?limit=3&startDate=${addDays(date, -30)}&endDate=${date}`,
    hrzones: '/biometric-service/heartRateZones/v2',
    vo2: `/metrics-service/metrics/maxmet/daily/${addDays(date, -7)}/${date}`,
  };
  if (!map[resource]) return null;
  return { resource, date, shape: shapeOf(await garminGet(map[resource])) };
}

async function handle(url) {
  const p = Object.fromEntries(url.searchParams);
  const resource = p.resource;

  // Connection diagnostics (passphrase-gated like everything else). Tells apart "Garmin dislikes this KEY" from "Garmin dislikes THIS SERVER":
  // the same token request is sent with a deliberately invalid key and with the real one. Only statuses and key SHAPE are returned, never the key.
  if (resource === 'diag') {
    const key = (process.env.GARMIN_API_KEY || '').trim();
    const ask = async k => { try { const r = await fetch(TOKEN_URL, { method: 'POST', headers: { Authorization: 'ApiKey ' + k }, signal: AbortSignal.timeout(8000) }); return r.status; } catch { return 'network error'; } };
    const [fake, real] = await Promise.all([ask('invalid-probe-key'), key ? ask(key) : Promise.resolve('no key set')]);
    let egress = null; try { egress = (await (await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(4000) })).text()).trim().slice(0, 45); } catch {}
    return json(200, { ok: true, fakeKeyStatus: fake, realKeyStatus: real, keyShape: { length: key.length, startsWithGCDC: key.startsWith('GCDC_'), hasSpace: /\s/.test(key) }, serverRegion: process.env.AWS_REGION || null, serverIp: egress, at: new Date().toISOString() });
  }

  if (p.probe === '1') {
    const r = await probe(resource, p);
    if (!r) return json(400, { ok: false, error: 'unknown resource' });
    return json(200, { ok: true, ...r });
  }

  if (resource === 'day') {
    if (!DATE_RX.test(p.date || '')) return json(400, { ok: false, error: 'bad date' });
    return json(200, { ok: true, fetchedAt: new Date().toISOString(), data: await dayRecord(p.date) });
  }
  if (resource === 'range') {
    if (!DATE_RX.test(p.from || '') || !DATE_RX.test(p.to || '') || p.to < p.from) return json(400, { ok: false, error: 'bad range' });
    if (daysBetween(p.from, p.to) + 1 > MAX_RANGE_DAYS) return json(400, { ok: false, error: 'range too long' });
    const days = await mapLimit(datesIn(p.from, p.to), CONCURRENCY, dayRecord);
    return json(200, { ok: true, fetchedAt: new Date().toISOString(), data: days });
  }
  if (resource === 'activities') {
    if (!DATE_RX.test(p.from || '') || !DATE_RX.test(p.to || '') || p.to < p.from) return json(400, { ok: false, error: 'bad range' });
    if (daysBetween(p.from, p.to) > 93) return json(400, { ok: false, error: 'range too long' });
    const list = await garminGet(`/activitylist-service/activities/search/activities?startDate=${p.from}&endDate=${p.to}&limit=100&sortOrder=asc`);
    return json(200, { ok: true, fetchedAt: new Date().toISOString(), data: (Array.isArray(list) ? list : []).map(normActivity).filter(Boolean) });
  }
  if (resource === 'activity') {
    if (!/^\d{1,15}$/.test(p.id || '')) return json(400, { ok: false, error: 'bad id' });
    const a = await garminGet('/activity-service/activity/' + p.id);
    return json(200, { ok: true, fetchedAt: new Date().toISOString(), data: normActivity(a) });
  }
  if (resource === 'activityfit') {
    if (!/^\d{1,15}$/.test(p.id || '')) return json(400, { ok: false, error: 'bad id' });
    const [raw, wk] = await Promise.all([garminGetRaw('/download-service/files/activity/' + p.id), garminGet('/activity-service/activity/' + p.id + '/workouts')]);
    let fit = null;
    try { fit = raw ? await normFit(raw) : null; } catch { fit = null; }       // an unreadable FIT must not break the sync
    const w = Array.isArray(wk) && wk[0] ? wk[0] : null;
    return json(200, { ok: true, fetchedAt: new Date().toISOString(), data: { id: p.id, workoutName: w && w.workoutName || null, workoutSteps: w && Array.isArray(w.steps) ? w.steps.slice(0, 200).map(x => ({ i: num(x.stepIndex), name: x.name || null })) : null, fit } });
  }
  if (resource === 'hrzones') {
    const z = await garminGet('/biometric-service/heartRateZones/v2');
    return json(200, { ok: true, data: Array.isArray(z) ? z.map(x => ({ sport: x.sport || null, maxHr: num(x.maxHeartRateUsed), restingHr: num(x.restingHeartRateUsed), floors: [x.zone1Floor, x.zone2Floor, x.zone3Floor, x.zone4Floor, x.zone5Floor].map(num) })) : [] });
  }
  if (resource === 'vo2') {
    if (!DATE_RX.test(p.from || '') || !DATE_RX.test(p.to || '') || p.to < p.from) return json(400, { ok: false, error: 'bad range' });
    if (daysBetween(p.from, p.to) > 93) return json(400, { ok: false, error: 'range too long' });
    const v = await garminGet(`/metrics-service/metrics/maxmet/daily/${p.from}/${p.to}`);
    const out = (Array.isArray(v) ? v : []).map(x => x && x.generic ? { date: x.generic.calendarDate, vo2max: num(x.generic.vo2MaxPreciseValue != null ? x.generic.vo2MaxPreciseValue : x.generic.vo2MaxValue) } : null).filter(Boolean);
    return json(200, { ok: true, data: out });
  }
  return json(400, { ok: false, error: 'unknown resource' });
}

export default async function handler(req) {
  const origin = req.headers.get('origin');
  const allowed = (process.env.GARMIN_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const cors = origin && allowed.includes(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'x-app-passphrase', 'access-control-allow-methods': 'GET, OPTIONS', vary: 'Origin' }
    : {};
  if (req.method === 'OPTIONS') return new Response(null, { status: cors['access-control-allow-origin'] ? 204 : 403, headers: cors });
  if (req.method !== 'GET') return json(405, { ok: false, error: 'method' }, cors);

  const pass = process.env.GARMIN_APP_PASSPHRASE;
  const given = req.headers.get('x-app-passphrase') || '';
  if (!pass || !given || !safeEqual(given, pass)) return json(401, { ok: false, error: 'unauthorized' }, cors);

  try {
    const res = await handle(new URL(req.url));
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  } catch (e) {
    if (e instanceof UpstreamError) {
      if (e.status === 0) return json(500, { ok: false, error: 'not configured' }, cors);
      if (e.status === 401 || e.status === 403) return json(502, { ok: false, error: 'garmin key rejected or expired' }, cors);
      if (e.status === 429) return json(429, { ok: false, error: 'garmin rate limited' }, cors);
      return json(502, { ok: false, error: 'garmin unavailable', upstream: e.status, via: e.via, detail: e.detail || undefined }, cors);
    }
    return json(500, { ok: false, error: 'server error' }, cors);
  }
}
