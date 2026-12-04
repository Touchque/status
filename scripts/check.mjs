#!/usr/bin/env node
// Probes Touchque's public endpoints and updates data/status.json and data/history.json.
// Run with --validate-incidents to check data/incidents.json instead.
// No dependencies: needs Node 18 or newer (global fetch and AbortSignal.timeout).

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const STATUS_FILE = path.join(DATA_DIR, 'status.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const INCIDENTS_FILE = path.join(DATA_DIR, 'incidents.json');

export const COMPONENTS = [
  { id: 'api', name: 'API', url: 'https://api.touchque.com/health' },
  { id: 'sign-in', name: 'Sign-in', url: 'https://sso.touchque.com/health' },
  { id: 'dashboard', name: 'Dashboard', url: 'https://dashboard.touchque.com/' },
  { id: 'website', name: 'Website', url: 'https://touchque.com/' },
  { id: 'support', name: 'Help center & support', url: 'https://support.touchque.com/' },
];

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
}

function validateIncidents(incidents) {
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

const main = process.argv.includes('--validate-incidents') ? runValidation : runChecks;
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
