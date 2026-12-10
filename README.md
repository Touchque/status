# Touchque status

The public status page for Touchque: https://status.touchque.com

It runs entirely on GitHub (Actions for the checks, Pages for the site), so it keeps working
when Touchque's own servers are down.

## How it works

`.github/workflows/status.yml` runs every 5 minutes (GitHub may start scheduled runs a few
minutes late), on every push to `main`, and on demand from the Actions tab. Each run:

1. Runs `scripts/check.mjs` (plain Node, no dependencies), which sends one request to each
   component:

   | Component | id | Request | Expected |
   | --- | --- | --- | --- |
   | API | `api` | `GET https://api.touchque.com/health` | 200 |
   | Sign-in | `sign-in` | `GET https://sso.touchque.com/health` | 200 |
   | Dashboard | `dashboard` | `GET https://dashboard.touchque.com/` | 200 |
   | Website | `website` | `GET https://touchque.com/` | 200 |
   | Help center & support | `support` | `GET https://support.touchque.com/` | 200 |

   Each request has a 10 second timeout. A failed request is retried once after 3 seconds
   before the component is marked down. A component that answers 200 but takes more than
   3 seconds is marked degraded.
   It also reads the certificate of each component's host, of `mail.touchque.com` and of
   `status.touchque.com`, and once a day the registration date of `touchque.com` (RDAP).
2. Writes the results to `data/`, updates the alarm state and the incident drafts (see
   [Alarms](#alarms)) and commits them with `[skip ci]` in the message.
3. Copies `site/` and the three data files into a Pages artifact and deploys it.
4. Checks `data/incidents.json` and fails the run with a clear message if it is malformed
   (the page is still deployed).
5. Fails the run when the alarm says so, after the page is deployed.

Checks never overlap: they share one concurrency group. The wait before the next check runs in
a separate job outside that group, so it holds nothing up.

## Alarms

A failed workflow run is the alarm: GitHub mails the person who started the run. The run fails
when:

- an address failed two checks in a row (with the retry, that is four failed requests over about
  five minutes). While the outage lasts, a run fails again at most every 30 minutes, and every
  scheduled run fails;
- a certificate is not valid or expires within 14 days, or the domain registration expires
  within 30 days. These fail at most one run a day, and every scheduled run;
- someone runs the workflow by hand with **alarm_test** ticked (see below).

The run's summary lists the reasons. `data/alarm.json` keeps the state between runs.

Who gets the mail:

- Runs started by the workflow itself (the chain that keeps checks going every five minutes)
  belong to whoever owns the token that started them. With the repository's own token that is
  `github-actions[bot]`, and its failures mail **nobody**. So add a repository secret
  `STATUS_DISPATCH_TOKEN`: a fine-grained personal access token of the person who should get
  the alarms, for this repository only, with **Actions: Read and write**. Those runs, and their
  failure mails, are then that person's. When the token expires, the next run fails once with
  a clear error, and the chain goes on as the bot's until the secret is renewed.
- Scheduled runs mail whoever last edited the `cron` line of the workflow.
- Runs started by a push mail the person who pushed.

GitHub sends these to the account's notification email (Settings > Notifications > Actions:
"Failed workflows only"). Point it at a mailbox outside touchque.com: Touchque's own mail
runs on its servers, which may be what is down.

To see that the mail arrives: Actions > Status checks > Run workflow, tick **alarm_test**, run.
The run fails on purpose and the mail should arrive within a few minutes.

A dispatched check that has not finished within 15 minutes is treated as stuck: the next run
cancels it, so one run that GitHub never starts can no longer stop the chain.

### Incident drafts

Nothing is published automatically. When an alarm starts, `data/incident-drafts.json` gets a
draft incident in the format of `data/incidents.json`; addresses that go down later are added to
it, and when everything answers again it gets a `resolved` update. The run's summary shows the
draft. To publish it, copy its `incident` object into `data/incidents.json` (see below), edit the
text as you like, and commit. Drafts are kept for 30 days. They are not on the page, but this
repository is public, so they can be read here.

### Data files

- `data/status.json`: the latest result per component (`operational`, `degraded` or `down`,
  HTTP status, response time in ms), `checkedAt`, and `overall`. Overall is `down` if any
  component is down, `degraded` if any is degraded, otherwise `operational`.
- `data/history.json`: per component, per UTC day, the number of successful checks (`up`) and
  all checks (`total`). Degraded counts as up. Days older than 90 days are dropped.
- `data/incidents.json`: incidents, edited by hand (see below).
- `data/alarm.json`: failed checks in a row per component, the alarm, the certificates and the
  domain, and this run's decision. Not on the page.
- `data/incident-drafts.json`: incident drafts to publish by hand. Not on the page.

### The page

`site/index.html` is a single file with inline CSS and JavaScript. It loads the JSON files
from the same origin, makes no other requests, and refreshes itself every minute. It shows the
overall state, each component with a 90-day uptime bar, active and past incidents, and the
time of the last check in the visitor's local time zone. If the last check is more than
30 minutes old, it says that checks are running late.

## Posting an incident

1. On github.com, open `data/incidents.json` in this repository and click the pencil icon.
2. Add an entry (newest first is easiest to read, but the page sorts by time anyway):

   ```json
   [
     {
       "title": "Slow sign-ins",
       "status": "investigating",
       "components": ["sign-in"],
       "updates": [
         {
           "time": "2026-12-04T14:30:00Z",
           "status": "investigating",
           "text": "Some sign-ins are taking longer than usual. We are looking into it."
         }
       ]
     }
   ]
   ```

3. Click **Commit changes**, commit directly to `main`. The push starts the workflow and the
   page updates in about a minute.

To post an update, add another object to `updates` and change the incident's `status`. To
close the incident, set `"status": "resolved"` and add a last update saying what happened.

Fields:

- `title`: short, plain description.
- `status`: one of `investigating`, `identified`, `monitoring`, `resolved`. Anything not
  `resolved` is shown at the top of the page under "Active incidents".
- `components`: ids from the table above. Use `[]` if no single component fits.
- `updates`: each has `time` (ISO 8601 in UTC, ending in `Z`), `text`, and optionally
  `status`.

Resolved incidents are listed for 90 days after their last update. Keep the file valid JSON:
the list must stay inside `[ ... ]`, with commas between entries and no comma after the last
one. If the file is invalid, the workflow run fails and shows what is wrong.

## Changing the checks

Edit the `COMPONENTS` list in `scripts/check.mjs`. To try it locally (Node 18 or newer):

```sh
node scripts/check.mjs
node scripts/check.mjs --validate-incidents
node scripts/check.mjs --alarm
node --test scripts/alarm.test.mjs
```

`node scripts/check.mjs` rewrites the files in `data/`; run it in a copy if you do not want to
commit them. The alarm rules are in `scripts/alarm.mjs` and its tests in
`scripts/alarm.test.mjs`.

Preview the page by serving a folder that contains `site/index.html` with the files from
`data/` in a `data/` folder next to it.

## Domain

`status.touchque.com` is a `CNAME` record pointing to `touchque.github.io`. The custom domain
is set in the repository's Pages settings; `site/CNAME` records it as well.
