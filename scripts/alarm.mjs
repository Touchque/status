// The alarm side of the status checks, apart from the network so it can be tested
// (scripts/alarm.test.mjs). scripts/check.mjs probes, then calls nextState() and writes
// data/alarm.json and data/incident-drafts.json; the workflow's last step fails the run when
// state.run.fail is set, and a failed run is what makes GitHub send a mail.
//
// GitHub mails the person who started the run: runs dispatched with the repository's GITHUB_TOKEN
// are started by github-actions[bot] and mail nobody, runs dispatched with the STATUS_DISPATCH_TOKEN
// secret are started by that token's owner, and scheduled runs mail whoever last edited the cron
// line. So a scheduled run always fails while an alarm lasts.

export const FAIL_STREAK = 2; // failed checks in a row before the alarm
export const REMIND_MS = 30 * 60_000; // while an alarm lasts, a failing run at most every 30 minutes
export const TLS_DAYS = 14;
export const DOMAIN_DAYS = 30;
export const EXPIRY_REMIND_MS = 24 * 3_600_000; // an expiry warning fails a run at most once a day
export const DRAFT_KEEP_MS = 30 * 86_400_000;

const DAY_MS = 86_400_000;

export function daysLeft(iso, now) {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.floor((at - now.getTime()) / DAY_MS);
}

const ago = (iso, now) => {
  const at = Date.parse(iso ?? '');
  return Number.isNaN(at) ? Infinity : now.getTime() - at;
};

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function cleanState(raw) {
  const state = isObject(raw) ? raw : {};
  const alarm = isObject(state.alarm) ? state.alarm : {};
  return {
    components: isObject(state.components) ? state.components : {},
    alarm: {
      active: alarm.active === true,
      since: alarm.since ?? null,
      components: Array.isArray(alarm.components) ? alarm.components : [],
      lastFailedRunAt: alarm.lastFailedRunAt ?? null,
    },
    tls: isObject(state.tls) ? state.tls : {},
    domains: isObject(state.domains) ? state.domains : {},
    expiry: { lastFailedRunAt: isObject(state.expiry) ? state.expiry.lastFailedRunAt ?? null : null },
  };
}

function nameOf(id, components) {
  return components.find((c) => c.id === id)?.name ?? id;
}

function listOf(ids, components) {
  const names = ids.map((id) => nameOf(id, components));
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

const isAre = (ids) => (ids.length > 1 ? 'are' : 'is');

function titleFor(ids, components) {
  return ids.length > 3
    ? 'Several Touchque services are unavailable'
    : `${listOf(ids, components)} ${isAre(ids)} unavailable`;
}

// Certificates under TLS_DAYS or not valid, and domains under DOMAIN_DAYS. A host that could not be
// reached is not an expiry problem: the HTTP checks report it.
export function expiryProblems(state, now) {
  const problems = [];
  for (const [host, cert] of Object.entries(state.tls ?? {})) {
    if (!isObject(cert)) continue;
    const days = cert.validTo ? daysLeft(cert.validTo, now) : null;
    if (cert.invalid) problems.push(`${host}: the certificate is not valid (${cert.invalid})`);
    else if (days !== null && days < TLS_DAYS) {
      problems.push(`${host}: the certificate expires in ${days} days (${cert.validTo})`);
    }
  }
  for (const [domain, info] of Object.entries(state.domains ?? {})) {
    if (!isObject(info) || !info.expires) continue;
    const days = daysLeft(info.expires, now);
    if (days !== null && days < DOMAIN_DAYS) {
      problems.push(`${domain}: the domain registration expires in ${days} days (${info.expires})`);
    }
  }
  return problems;
}

// Drafts the owner may publish by copying `incident` into data/incidents.json; nothing here is
// ever shown on the page. One open draft at a time, newest first, kept 30 days.
export function nextDrafts(prevDrafts, state, { components, now }) {
  const at = now.toISOString();
  const drafts = (Array.isArray(prevDrafts) ? prevDrafts : [])
    .filter((d) => isObject(d) && isObject(d.incident) && ago(d.openedAt, now) < DRAFT_KEEP_MS)
    .map((d) => structuredClone(d));
  const open = drafts.find((d) => !d.recoveredAt);
  if (state.alarm.active) {
    const ids = state.alarm.components;
    if (!open) {
      drafts.unshift({
        openedAt: at,
        recoveredAt: null,
        incident: {
          title: titleFor(ids, components),
          status: 'investigating',
          components: [...ids],
          updates: [
            {
              time: at,
              status: 'investigating',
              text: `${listOf(ids, components)} ${isAre(ids)} not responding. We are looking into it.`,
            },
          ],
        },
      });
    } else {
      const added = ids.filter((id) => !open.incident.components.includes(id));
      if (added.length) {
        open.incident.components.push(...added);
        open.incident.title = titleFor(open.incident.components, components);
        open.incident.updates.push({
          time: at,
          status: 'investigating',
          text: `${listOf(added, components)} ${isAre(added)} not responding either.`,
        });
      }
    }
  } else if (open) {
    const ids = open.incident.components;
    open.recoveredAt = at;
    open.incident.status = 'resolved';
    open.incident.updates.push({
      time: at,
      status: 'resolved',
      text: `${listOf(ids, components)} ${isAre(ids)} responding again.`,
    });
  }
  return drafts;
}

// One check run: results are check.mjs probe results ({ id, status, error }), tls maps a host to
// { validTo, invalid } or { unreachable }, domains maps a domain to { expires } (only when looked up
// in this run), event is GITHUB_EVENT_NAME.
export function nextState(prevState, prevDrafts, input) {
  const { components, results, tls = null, domains = null, now, event, runId = null, alarmTest = false } = input;
  const prev = cleanState(prevState);
  const at = now.toISOString();
  const state = {
    updatedAt: at,
    components: {},
    alarm: null,
    tls: tls ?? prev.tls,
    domains: { ...prev.domains, ...(domains ?? {}) },
    expiry: { ...prev.expiry },
    run: null,
  };
  for (const result of results) {
    const before = isObject(prev.components[result.id]) ? prev.components[result.id] : {};
    state.components[result.id] =
      result.status === 'down'
        ? {
            failStreak: (Number(before.failStreak) || 0) + 1,
            downSince: before.downSince ?? at,
            lastError: result.error ?? null,
          }
        : { failStreak: 0, downSince: null, lastError: null };
  }

  const reasons = [];
  let fail = false;
  const failing = results.filter((r) => state.components[r.id].failStreak >= FAIL_STREAK).map((r) => r.id);
  if (failing.length) {
    const fresh = !prev.alarm.active || failing.some((id) => !prev.alarm.components.includes(id));
    state.alarm = {
      active: true,
      since: prev.alarm.active ? prev.alarm.since ?? at : at,
      components: failing,
      lastFailedRunAt: prev.alarm.lastFailedRunAt,
    };
    for (const id of failing) {
      const c = state.components[id];
      const why = c.lastError ? ` (${c.lastError})` : '';
      reasons.push(`${nameOf(id, components)} is down: ${c.failStreak} checks in a row since ${c.downSince}${why}`);
    }
    if (fresh || ago(prev.alarm.lastFailedRunAt, now) >= REMIND_MS || event === 'schedule') {
      fail = true;
      state.alarm.lastFailedRunAt = at;
    }
  } else {
    state.alarm = { active: false, since: null, components: [], lastFailedRunAt: null };
  }

  const expiring = expiryProblems(state, now);
  if (expiring.length) {
    reasons.push(...expiring);
    if (ago(prev.expiry.lastFailedRunAt, now) >= EXPIRY_REMIND_MS || event === 'schedule') {
      fail = true;
      state.expiry.lastFailedRunAt = at;
    }
  } else {
    state.expiry.lastFailedRunAt = null;
  }

  if (alarmTest) {
    fail = true;
    reasons.push("Alarm test: this run fails on purpose, to show that GitHub's failure mail reaches you.");
  }
  state.run = { id: runId, event, at, fail, reasons };
  return { state, drafts: nextDrafts(prevDrafts, state, { components, now }) };
}

// Markdown for the run's summary page: the decision, its reasons and the newest draft to publish.
export function describeRun(state, drafts, now) {
  const lines = ['### Status alarm', ''];
  const run = state?.run;
  if (!run) return [...lines, 'No check ran in this run.', ''].join('\n');
  lines.push(run.fail ? '**This run fails, so GitHub mails the person who started it.**' : 'No alarm in this run.');
  if (run.reasons.length) lines.push('', ...run.reasons.map((r) => `- ${r}`));
  const draft = (Array.isArray(drafts) ? drafts : []).find((d) => ago(d.recoveredAt ?? d.openedAt, now) < DAY_MS);
  if (draft) {
    lines.push(
      '',
      `### Incident draft (${draft.recoveredAt ? 'recovered' : 'open'}, not published)`,
      '',
      'To publish it, add this object to the list in `data/incidents.json` on `main` and edit the text as you like.',
      '',
      '```json',
      JSON.stringify(draft.incident, null, 2),
      '```',
    );
  }
  lines.push('');
  return lines.join('\n');
}
