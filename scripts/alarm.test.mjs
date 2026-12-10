// node --test scripts/
import assert from 'node:assert/strict';
import test from 'node:test';
import { COMPONENTS, validateIncidents } from './check.mjs';
import { DRAFT_KEEP_MS, describeRun, expiryProblems, nextState } from './alarm.mjs';

const T0 = Date.parse('2026-12-10T10:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60_000);
const up = (id) => ({ id, status: 'operational', error: null });
const down = (id, error = 'HTTP 502') => ({ id, status: 'down', error });
const allUp = () => COMPONENTS.map((c) => up(c.id));
const withDown = (...ids) => COMPONENTS.map((c) => (ids.includes(c.id) ? down(c.id) : up(c.id)));

// Runs the checks in order, carrying state and drafts like the committed files do.
function runs(steps, start = {}) {
  let state = start.state ?? {};
  let drafts = start.drafts ?? [];
  return steps.map(({ minute, results, event = 'workflow_dispatch', ...rest }) => {
    ({ state, drafts } = nextState(state, drafts, { components: COMPONENTS, results, now: at(minute), event, ...rest }));
    return { state, drafts };
  });
}

test('one failed check is not an alarm; two in a row are, and open a draft', () => {
  const [first, second] = runs([
    { minute: 0, results: withDown('api') },
    { minute: 5, results: withDown('api') },
  ]);
  assert.equal(first.state.components.api.failStreak, 1);
  assert.equal(first.state.alarm.active, false);
  assert.equal(first.state.run.fail, false);
  assert.deepEqual(first.drafts, []);

  assert.equal(second.state.alarm.active, true);
  assert.deepEqual(second.state.alarm.components, ['api']);
  assert.equal(second.state.run.fail, true);
  assert.match(second.state.run.reasons[0], /^API is down: 2 checks in a row since 2026-12-10T10:00:00.000Z \(HTTP 502\)$/);
  assert.equal(second.drafts.length, 1);
  assert.equal(second.drafts[0].recoveredAt, null);
  assert.equal(second.drafts[0].incident.title, 'API is unavailable');
  assert.deepEqual(validateIncidents([second.drafts[0].incident]), []);
});

test('a failure between successes never alarms', () => {
  const out = runs([
    { minute: 0, results: withDown('api') },
    { minute: 5, results: allUp() },
    { minute: 10, results: withDown('api') },
  ]);
  assert.ok(out.every((r) => !r.state.run.fail && !r.state.alarm.active));
  assert.equal(out[2].state.components.api.failStreak, 1);
  assert.equal(out[2].state.components.api.downSince, '2026-12-10T10:10:00.000Z');
});

test('a long outage fails a run at most every 30 minutes, but every scheduled run', () => {
  const steps = [0, 5, 10, 15, 20, 30, 49, 50, 51].map((minute) => ({ minute, results: withDown('sign-in') }));
  steps[4].event = 'schedule';
  const out = runs(steps);
  // Fails when it starts (5), on the scheduled run (20), then 30 minutes after that one (50).
  assert.deepEqual(
    out.map((r) => r.state.run.fail),
    [false, true, false, false, true, false, false, true, false],
  );
  assert.equal(out.at(-1).state.alarm.since, '2026-12-10T10:05:00.000Z');
  assert.equal(out.at(-1).drafts.length, 1);
  assert.equal(out.at(-1).drafts[0].incident.updates.length, 1);
});

test('another address going down is a new alarm and joins the open draft', () => {
  const out = runs([
    { minute: 0, results: withDown('api') },
    { minute: 5, results: withDown('api') },
    { minute: 10, results: withDown('api', 'dashboard') },
    { minute: 15, results: withDown('api', 'dashboard') },
  ]);
  assert.equal(out[2].state.run.fail, false);
  assert.equal(out[3].state.run.fail, true);
  const { incident } = out[3].drafts[0];
  assert.deepEqual(incident.components, ['api', 'dashboard']);
  assert.equal(incident.title, 'API and Dashboard are unavailable');
  assert.equal(incident.updates.at(-1).text, 'Dashboard is not responding either.');
  assert.deepEqual(validateIncidents([incident]), []);
});

test('recovery ends the alarm and resolves the draft, which stays a valid incident', () => {
  const out = runs([
    { minute: 0, results: withDown('support') },
    { minute: 5, results: withDown('support') },
    { minute: 10, results: allUp() },
    { minute: 15, results: withDown('support') },
    { minute: 20, results: withDown('support') },
  ]);
  const recovered = out[2];
  assert.equal(recovered.state.alarm.active, false);
  assert.equal(recovered.state.run.fail, false);
  assert.equal(recovered.drafts[0].recoveredAt, '2026-12-10T10:10:00.000Z');
  assert.equal(recovered.drafts[0].incident.status, 'resolved');
  assert.equal(recovered.drafts[0].incident.updates.at(-1).status, 'resolved');
  assert.deepEqual(validateIncidents([recovered.drafts[0].incident]), []);
  // The next outage fails at once and gets a draft of its own.
  assert.equal(out[4].state.run.fail, true);
  assert.equal(out[4].drafts.length, 2);
  assert.equal(out[4].drafts[0].recoveredAt, null);
});

test('more than three addresses down read as several services', () => {
  const ids = COMPONENTS.map((c) => c.id);
  const out = runs([
    { minute: 0, results: withDown(...ids) },
    { minute: 5, results: withDown(...ids) },
  ]);
  assert.equal(out[1].drafts[0].incident.title, 'Several Touchque services are unavailable');
  assert.match(out[1].drafts[0].incident.updates[0].text, /^API, Sign-in, Dashboard, Website and Help center & support are not responding/);
});

test('certificates: under 14 days or not valid warn once a day and on every scheduled run', () => {
  const soon = new Date(T0 + 10 * 86_400_000).toISOString();
  const later = new Date(T0 + 60 * 86_400_000).toISOString();
  const tls = {
    'api.touchque.com': { validTo: soon, invalid: null },
    'touchque.com': { validTo: later, invalid: null },
    'mail.touchque.com': { unreachable: 'ECONNREFUSED' },
  };
  const out = runs([
    { minute: 0, results: allUp(), tls },
    { minute: 5, results: allUp(), tls },
    { minute: 10, results: allUp(), tls, event: 'schedule' },
    { minute: 24 * 60 + 5, results: allUp(), tls },
    { minute: 24 * 60 + 10, results: allUp(), tls },
  ]);
  // A day after the last failing run (the scheduled one at minute 10), not before.
  assert.deepEqual(out.map((r) => r.state.run.fail), [true, false, true, false, true]);
  assert.deepEqual(out[0].state.run.reasons, [`api.touchque.com: the certificate expires in 10 days (${soon})`]);
  assert.deepEqual(out[0].drafts, []);

  const bad = { 'sso.touchque.com': { validTo: later, invalid: 'CERT_HAS_EXPIRED' } };
  assert.deepEqual(expiryProblems({ tls: bad }, at(0)), ['sso.touchque.com: the certificate is not valid (CERT_HAS_EXPIRED)']);
  const [fine] = runs([{ minute: 0, results: allUp(), tls: { 'touchque.com': { validTo: later, invalid: null } } }]);
  assert.equal(fine.state.run.fail, false);
  assert.equal(fine.state.expiry.lastFailedRunAt, null);
});

test('the domain warns under 30 days; a lookup from an earlier run is kept', () => {
  const expires = new Date(T0 + 20 * 86_400_000).toISOString();
  const out = runs([
    { minute: 0, results: allUp(), domains: { 'touchque.com': { expires, checkedAt: at(0).toISOString() } } },
    { minute: 5, results: allUp(), domains: {} },
  ]);
  assert.equal(out[0].state.run.fail, true);
  assert.deepEqual(out[0].state.run.reasons, [`touchque.com: the domain registration expires in 20 days (${expires})`]);
  assert.equal(out[1].state.domains['touchque.com'].expires, expires);
  assert.equal(out[1].state.run.fail, false);
  const far = new Date(T0 + 200 * 86_400_000).toISOString();
  assert.deepEqual(expiryProblems({ domains: { 'touchque.com': { expires: far } } }, at(0)), []);
});

test('the alarm test fails the run and changes nothing else', () => {
  const [r] = runs([{ minute: 0, results: allUp(), alarmTest: true, runId: '42' }]);
  assert.equal(r.state.run.fail, true);
  assert.equal(r.state.run.id, '42');
  assert.match(r.state.run.reasons[0], /^Alarm test/);
  assert.equal(r.state.alarm.active, false);
  assert.deepEqual(r.drafts, []);
});

test('drafts older than 30 days are dropped; broken files are read as empty', () => {
  const old = {
    openedAt: new Date(T0 - DRAFT_KEEP_MS - 1).toISOString(),
    recoveredAt: new Date(T0 - DRAFT_KEEP_MS).toISOString(),
    incident: { title: 'x', status: 'resolved', components: [], updates: [] },
  };
  const [r] = runs([{ minute: 0, results: allUp() }], { state: [], drafts: [old, null, 'x'] });
  assert.deepEqual(r.drafts, []);
  for (const broken of [null, 'x', [], { components: 'x', alarm: 'x', tls: [], domains: 3, expiry: null }]) {
    const [s] = runs([{ minute: 0, results: withDown('api') }], { state: broken });
    assert.equal(s.state.components.api.failStreak, 1);
  }
});

test('the run summary shows the decision and the newest draft to publish', () => {
  const out = runs([
    { minute: 0, results: withDown('api') },
    { minute: 5, results: withDown('api') },
  ]);
  const text = describeRun(out[1].state, out[1].drafts, at(6));
  assert.match(text, /This run fails/);
  assert.match(text, /- API is down: 2 checks in a row/);
  assert.match(text, /Incident draft \(open, not published\)/);
  assert.ok(text.includes(JSON.stringify(out[1].drafts[0].incident, null, 2)));
  assert.match(describeRun(null, [], at(6)), /No check ran in this run/);
  assert.doesNotMatch(describeRun(out[1].state, out[1].drafts, at(60 * 25)), /Incident draft/);
});
