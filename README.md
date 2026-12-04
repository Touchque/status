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
2. Writes the results to `data/` and commits them with `[skip ci]` in the message.
3. Copies `site/` and the three data files into a Pages artifact and deploys it.
4. Checks `data/incidents.json` and fails the run with a clear message if it is malformed
   (the page is still deployed).

Runs never overlap: they share one concurrency group.

### Data files

- `data/status.json`: the latest result per component (`operational`, `degraded` or `down`,
  HTTP status, response time in ms), `checkedAt`, and `overall`. Overall is `down` if any
  component is down, `degraded` if any is degraded, otherwise `operational`.
- `data/history.json`: per component, per UTC day, the number of successful checks (`up`) and
  all checks (`total`). Degraded counts as up. Days older than 90 days are dropped.
- `data/incidents.json`: incidents, edited by hand (see below).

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
```

Preview the page by serving a folder that contains `site/index.html` with the files from
`data/` in a `data/` folder next to it.

## Domain

`status.touchque.com` is a `CNAME` record pointing to `touchque.github.io`. The custom domain
is set in the repository's Pages settings; `site/CNAME` records it as well.
