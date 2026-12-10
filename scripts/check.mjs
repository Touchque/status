#!/usr/bin/env node
// Probes Touchque's public endpoints and updates data/status.json and data/history.json, then the
// alarm state (data/alarm.json: failed checks in a row, certificates, the domain) and the incident
// drafts (data/incident-drafts.json), see scripts/alarm.mjs.
// Run with --validate-incidents to check data/incidents.json instead, and with --alarm to fail
// when this run's check decided so (the workflow's last step).
// No dependencies: needs Node 18 or newer (global fetch and AbortSignal.timeout).

import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { describeRun, nextState } from './alarm.mjs';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const STATUS_FILE = path.join(DATA_DIR, 'status.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const INCIDENTS_FILE = path.join(DATA_DIR, 'incidents.json');
const ALARM_FILE = path.join(DATA_DIR, 'alarm.json');
const DRAFTS_FILE = path.join(DATA_DIR, 'incident-drafts.json');

export const COMPONENTS = [
  { id: 'api', name: 'API', url: 'https://api.touchque.com/health' },
  { id: 'sign-in', name: 'Sign-in', url: 'https://sso.touchque.com/health' },
  { id: 'dashboard', name: 'Dashboard', url: 'https://dashboard.touchque.com/' },
  { id: 'website', name: 'Website', url: 'https://touchque.com/' },
  { id: 'support', name: 'Help center & support', url: 'https://support.touchque.com/' },
];

// Certificates checked on every run (the components' hosts, mail-1's and this page's own), and
// domain registrations looked up once a day (RDAP, the registry's public record).
export const TLS_HOSTS = [
  ...new Set([...COMPONENTS.map((c) => new URL(c.url).hostname), 'mail.touchque.com', 'status.touchque.com']),
];
export const DOMAINS = [{ name: 'touchque.com', rdap: 'https://rdap.verisign.com/com/v1/domain/touchque.com' }];
const DOMAIN_EVERY_MS = 24 * 3_600_000;

const TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 3_000;
const SLOW_MS = 3_000;
const HISTORY_DAYS = 90;
const USER_AGENT = 'TouchqueStatus/1.0 (+https://github.com/Touchque/status)';

const INCIDENT_STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function describeError(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return `No response within ${TIMEOUT_MS / 1000} s`;
  }
  const code = err?.cause?.code;
  return code ? `Connection failed (${code})` : 'Connection failed';
}

async function attempt(url) {
  const started = performance.now();
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': USER_AGENT, 'cache-control': 'no-cache', accept: '*/*' },
    });
    await res.arrayBuffer();
    const responseTimeMs = Math.round(performance.now() - started);
    const ok = res.status === 200;
    return { ok, httpStatus: res.status, responseTimeMs, error: ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      responseTimeMs: Math.round(performance.now() - started),
      error: describeError(err),
    };
  }
}

async function probe(component) {
  let result = await attempt(component.url);
  let attempts = 1;
  if (!result.ok) {
    await sleep(RETRY_DELAY_MS);
    result = await attempt(component.url);
    attempts = 2;
  }
  let status = 'down';
  if (result.ok) status = result.responseTimeMs > SLOW_MS ? 'degraded' : 'operational';
  return {
    id: component.id,
    name: component.name,
    status,
    httpStatus: result.httpStatus,
    responseTimeMs: result.responseTimeMs,
    attempts,
    error: result.error,
  };
}

// The certificate a host serves, read without trusting it (an expired or wrong one is reported, not
// refused): { validTo, invalid } or { unreachable } when no TLS session came up.
function certificateOf(host) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    const socket = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false, timeout: TIMEOUT_MS });
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
      finish({
        validTo: validTo && !Number.isNaN(validTo.getTime()) ? validTo.toISOString() : null,
        invalid: socket.authorized ? null : String(socket.authorizationError || 'not trusted'),
      });
    });
    socket.once('timeout', () => finish({ unreachable: `No TLS session within ${TIMEOUT_MS / 1000} s` }));
    socket.once('error', (err) => finish({ unreachable: err.code || err.message }));
  });
}

async function domainExpiry(domain) {
  try {
    const res = await fetch(domain.rdap, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': USER_AGENT, accept: 'application/rdap+json' },
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const body = await res.json();
    const event = (body.events ?? []).find((e) => e.eventAction === 'expiration');
    const expires = event ? new Date(event.eventDate) : null;
    return expires && !Number.isNaN(expires.getTime()) ? { expires: expires.toISOString() } : { error: 'no expiration date' };
  } catch (err) {
    return { error: describeError(err) };
  }
}

function overallOf(components) {
  if (components.some((c) => c.status === 'down')) return 'down';
  if (components.some((c) => c.status === 'degraded')) return 'degraded';
  return 'operational';
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${path.basename(file)} is not valid JSON: ${err.message}`);
  }
}

// The alarm files are this script's own bookkeeping: a broken one starts again instead of
// stopping the status page.
async function readOwnJson(file, fallback) {
  try {
    return await readJson(file, fallback);
  } catch (err) {
    console.log(`${err.message}; starting it again`);
    return fallback;
  }
}

function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

// One line per day keeps the file readable and the diffs small.
function serializeHistory(history) {
  const ids = Object.keys(history.components);
  const blocks = ids.map((id, i) => {
    const days = Object.keys(history.components[id]).sort();
    const lines = days.map((day, j) => {
      const { up, total } = history.components[id][day];
      return `      ${JSON.stringify(day)}: { "up": ${up}, "total": ${total} }${j < days.length - 1 ? ',' : ''}`;
    });
    const body = lines.length ? `{\n${lines.join('\n')}\n    }` : '{}';
    return `    ${JSON.stringify(id)}: ${body}${i < ids.length - 1 ? ',' : ''}`;
  });
  return [
    '{',
    `  "updatedAt": ${JSON.stringify(history.updatedAt)},`,
    `  "days": ${HISTORY_DAYS},`,
    `  "components": {${blocks.length ? `\n${blocks.join('\n')}\n  ` : ''}}`,
    '}',
    '',
  ].join('\n');
}

async function runChecks() {
  const now = new Date();
  const results = await Promise.all(COMPONENTS.map(probe));
  const checkedAt = now.toISOString();

  const status = { checkedAt, overall: overallOf(results), components: results };
  await writeFile(STATUS_FILE, `${JSON.stringify(status, null, 2)}\n`);

  const history = await readJson(HISTORY_FILE, {});
  history.components ??= {};
  const today = utcDay(now);
  const cutoff = utcDay(new Date(now.getTime() - (HISTORY_DAYS - 1) * 86_400_000));
  for (const result of results) {
    const days = (history.components[result.id] ??= {});
    const day = (days[today] ??= { up: 0, total: 0 });
    day.total += 1;
    if (result.status !== 'down') day.up += 1;
  }
  for (const days of Object.values(history.components)) {
    for (const day of Object.keys(days)) if (day < cutoff) delete days[day];
  }
  history.updatedAt = checkedAt;

  await writeFile(HISTORY_FILE, serializeHistory(history));

  for (const r of results) {
    const detail = r.error ? ` (${r.error})` : '';
    console.log(`${r.status.padEnd(11)} ${String(r.responseTimeMs).padStart(6)} ms  ${r.name}${detail}`);
  }
  console.log(`overall: ${status.overall}`);

  const prevAlarm = await readOwnJson(ALARM_FILE, {});
  const certificates = Object.fromEntries(
    await Promise.all(TLS_HOSTS.map(async (host) => [host, { ...(await certificateOf(host)), checkedAt }])),
  );
  const domains = {};
  for (const domain of DOMAINS) {
    const last = prevAlarm?.domains?.[domain.name]?.checkedAt;
    if (last && now.getTime() - Date.parse(last) < DOMAIN_EVERY_MS) continue;
    const found = await domainExpiry(domain);
    // A failed lookup keeps the last known date and tries again on the next run.
    if (found.expires) domains[domain.name] = { expires: found.expires, checkedAt };
    else console.log(`domain lookup for ${domain.name} failed: ${found.error}`);
  }
  const { state, drafts } = nextState(prevAlarm, await readOwnJson(DRAFTS_FILE, []), {
    components: COMPONENTS,
    results,
    tls: certificates,
    domains,
    now,
    event: process.env.GITHUB_EVENT_NAME || 'local',
    runId: process.env.GITHUB_RUN_ID || null,
    alarmTest: process.env.ALARM_TEST === 'true',
  });
  await writeFile(ALARM_FILE, `${JSON.stringify(state, null, 2)}\n`);
  await writeFile(DRAFTS_FILE, `${JSON.stringify(drafts, null, 2)}\n`);
  for (const [host, cert] of Object.entries(certificates)) {
    console.log(`certificate ${host}: ${cert.unreachable ? `not checked (${cert.unreachable})` : `${cert.invalid ? `NOT VALID (${cert.invalid}), ` : ''}valid to ${cert.validTo}`}`);
  }
  for (const reason of state.run.reasons) console.log(`alarm: ${reason}`);
}

// The workflow's last step: fails the run when this run's check decided so (see scripts/alarm.mjs).
async function runAlarm() {
  const state = await readOwnJson(ALARM_FILE, null);
  const drafts = await readOwnJson(DRAFTS_FILE, []);
  const ours = state?.run && (!process.env.GITHUB_RUN_ID || state.run.id === process.env.GITHUB_RUN_ID);
  const summary = describeRun(ours ? state : null, drafts, new Date());
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  if (!ours) {
    console.log('No check ran in this run; nothing to decide.');
    return;
  }
  for (const reason of state.run.reasons) console.log(`${state.run.fail ? '::error::' : ''}${reason}`);
  if (state.run.fail) process.exitCode = 1;
  else console.log('No alarm.');
}

export function validateIncidents(incidents) {
  const problems = [];
  if (!Array.isArray(incidents)) return ['The file must contain a JSON array: [] or [ { ... }, ... ]'];
  const known = new Set(COMPONENTS.map((c) => c.id));
  incidents.forEach((incident, i) => {
    const where = `Incident ${i + 1}`;
    if (!incident || typeof incident !== 'object' || Array.isArray(incident)) {
      problems.push(`${where}: must be an object`);
      return;
    }
    if (typeof incident.title !== 'string' || !incident.title.trim()) problems.push(`${where}: "title" is missing`);
    if (!INCIDENT_STATUSES.includes(incident.status)) {
      problems.push(`${where}: "status" must be one of ${INCIDENT_STATUSES.join(', ')}`);
    }
    if (!Array.isArray(incident.components)) {
      problems.push(`${where}: "components" must be a list of component ids`);
    } else {
      for (const id of incident.components) {
        if (!known.has(id)) problems.push(`${where}: unknown component "${id}" (use ${[...known].join(', ')})`);
      }
    }
    if (!Array.isArray(incident.updates) || incident.updates.length === 0) {
      problems.push(`${where}: "updates" must list at least one update`);
    } else {
      incident.updates.forEach((update, j) => {
        const at = `${where}, update ${j + 1}`;
        if (typeof update?.time !== 'string' || Number.isNaN(Date.parse(update.time))) {
          problems.push(`${at}: "time" must be a date like 2026-12-04T14:30:00Z`);
        }
        if (typeof update?.text !== 'string' || !update.text.trim()) problems.push(`${at}: "text" is missing`);
        if (update?.status !== undefined && !INCIDENT_STATUSES.includes(update.status)) {
          problems.push(`${at}: "status" must be one of ${INCIDENT_STATUSES.join(', ')}`);
        }
      });
    }
  });
  return problems;
}

async function runValidation() {
  let problems;
  try {
    problems = validateIncidents(await readJson(INCIDENTS_FILE, []));
  } catch (err) {
    problems = [err.message];
  }
  if (problems.length === 0) {
    console.log('data/incidents.json is valid');
    return;
  }
  for (const problem of problems) console.log(`::error file=data/incidents.json::${problem}`);
  process.exitCode = 1;
}

function pickMain() {
  if (process.argv.includes('--validate-incidents')) return runValidation;
  if (process.argv.includes('--alarm')) return runAlarm;
  return runChecks;
}

// Imported by the tests, this file only defines things; run as a script, it does its work.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  pickMain()().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
