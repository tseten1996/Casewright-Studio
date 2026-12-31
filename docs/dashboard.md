# Dashboard

Dashboard is read-only. It cannot approve, export or run tests.

Open **Dashboard** in the Studio bar. The link opens a separate window with no
opener, leaving the original editor and unsaved changes in place. **Workspace** in the
bar loads a separate Studio view in the dashboard window. To resume an unsaved draft,
switch back to the original window.

Dashboard opens on **Evals**, followed by **Activity**, **Runs**, **Coverage** and **Connections**. Arrow
keys move between tabs. Radix keeps the selection in React state, so the URL stays at
`/dashboard` and a reload returns to Evals. The server matches the full request URL,
including any query string.

Dark IDE is the default. **Light theme** switches to Crisp Daylight. Studio and Dashboard remember
the choice in the same browser and origin, and a change in one open window appears in the other.
If browser storage is blocked, the choice lasts until the page closes. The desktop app starts with
a fresh profile, so it returns to Dark IDE on the next launch.

## Connections

The tab leads with how many connections are configured and names any that are unavailable.

Connections reads local configuration without contacting providers. Configured
means Studio recognizes the settings. It does not verify credentials or reachability.
The table shows status, a reason and setup instructions. Environment variable
values, even partial values, are never shown or returned by the dashboard API.

| Connection | Environment variables |
| --- | --- |
| Model planner | `MODEL_BASE_URL`, `MODEL_NAME`, `MODEL_API_KEY` |
| OpenAI | `CASEWRIGHT_AGENT_PROVIDER`, `OPENAI_API_KEY` |
| Claude | `CASEWRIGHT_AGENT_PROVIDER`, `ANTHROPIC_API_KEY` |
| GitHub Copilot | `CASEWRIGHT_AGENT_PROVIDER` |
| Offline mock | None required |
| Composio | `COMPOSIO_API_KEY`, `CASEWRIGHT_COMPOSIO_USER_ID`, `CASEWRIGHT_COMPOSIO_DESTINATIONS` |
| GitHub history | `CASEWRIGHT_GITHUB_REPO`, `CASEWRIGHT_GITHUB_PATH`, `CASEWRIGHT_GITHUB_TOKEN` |
| Local app | `CASEWRIGHT_APP_ORIGIN` |
| Trusted origin | `CASEWRIGHT_TRUSTED_ORIGIN` |
| Storage | `CASEWRIGHT_DB` |

`CASEWRIGHT_COMPOSIO_DESTINATIONS` accepts comma-separated issue references in
the forms `owner/repo/issues/N` (GitHub), `TEAM-N` (Linear) and `jira:PROJ-N` (Jira).
Invalid destinations make Composio **Unavailable**. The row shows the reason
from [src/composio.ts](../src/composio.ts). See [Connected apps](../README.md#connected-apps-optional).

Storage reports only “default location”, “custom file” or “in-memory”.

## Evals

Evals reads the latest 200 evaluations from `GET /api/dashboard/evals` and
plots them oldest first. Choose a plan to filter the verdict, measures and charts locally.
A short digest identifies each plan even when labels match or are missing.

The verdict at the top uses only the evaluations in the selection. It applies no score or
threshold:

| Verdict | Condition |
| --- | --- |
| All evaluations met pass@k | Every evaluation met pass@k and none was flaky |
| All evaluations met pass@k, with flaky results | Every evaluation met pass@k and at least one was flaky |
| Some evaluations missed pass@k | At least one evaluation missed it |
| No evaluation met pass@k | Every evaluation missed it |

Below the verdict are the counts and the cause with the most failed attempts. A tie goes to
the cause listed first in `knownCauses` in
[metrics.ts](../dashboard/src/features/evals/metrics.ts). If no cause was recorded, the
verdict says so.

**Recent evaluations** shows the latest 60 evaluations in the selection, oldest first, with one
segment each. The summary above it gives both totals, such as “Latest 60 of 200: 48 passed,
7 flaky, 5 failed”. Color and shape both show the outcome:

| Outcome | Condition | Segment |
| --- | --- | --- |
| Passed | Met pass@k and was not flaky | Full height |
| Flaky | Had both passing and failing attempts | Split in two |
| Failed | Missed pass@k | Short |

Hover over or focus a segment for its date, plan, pass rate and k. The strip is one Tab stop that
starts at the latest evaluation. Left and Right move between segments, Home and End jump to
the ends, and Escape closes the tooltip.

- Pass rate is the share of completed attempts that passed in one evaluation.
  Hover over a point for the exact counts, such as 1 of 3. Its accessible name gives the same counts.
  **Pass@k** means at least one attempt passed out of up to k attempts.
  The measure shows the share of evaluations meeting that condition.
- **Flaky** means the evaluation had both passing and failing attempts.
  These evaluations also meet pass@k. The measure covers the full selection.
  Each rolling point uses the current evaluation and up to nine preceding
  evaluations in the selection, dividing by the number available.
- Median duration is the median of reported evaluation medians, excluding
  missing durations.
- Failure causes lists active causes by failed attempts, then mutes the causes with none.
  The bars stack the same counts over time. A cause Dashboard does not know appears as
  plain text with a neutral color.

The Pass rate chart can mark merged pull requests. If an evaluation row has a `pull` field with a
positive whole number, an amber line marks the first evaluation in the selection with that
number, and a list below the chart gives each number and date. When labels would overlap, the
newer one stays. `GET /api/dashboard/evals` does not return `pull` today, so no markers appear.
`workflowVersion` describes the saved test plan and is never shown as a pull request.

Run Evaluate in Studio after approving the plan. Reopen Evals to refresh.

![Evals verdict “Some evaluations missed pass@k” for the blank license number plan, with 80% pass@k, 40% flaky rate and four timeouts across five evaluations](screenshots/dashboard-evals.png)

## Activity

Activity covers Agent Repairs and Proof Packs. [Runs](#runs) covers execution history.
Activity reads `GET /api/dashboard/activity` when you open the tab.

Each panel leads with its answer: how many proposals await a decision, and how many of the
retained Proof Packs passed.

Agent Repairs groups proposals by kind, provider, acceptance and decision.
The accepted flag is separate from the decision. A missing decision appears
as “Unspecified”.

Proof Pack counts and recent verdicts cover only the newest `proofLimit` (10)
bundles. Activity is read-only and offers no downloads or actions.

![Activity showing three added and one discarded Agent Repair, and one passed and one cancelled Proof Pack](screenshots/dashboard-activity.png)

## Runs

Runs covers execution history. It reads the same `GET /api/dashboard/activity` response. It shows the latest 500
recorded runs by UTC day, kind and browser, plus the five most frequent failure causes.
The tab leads with how many of those runs passed.
Approval Inbox runs stay in memory and are not shown.

## Coverage

Coverage maps saved requirements to the scenarios that prove them. It reads
`GET /api/dashboard/coverage` when you open the tab and has no controls. Change requirements and
scenarios in Studio.

![Coverage at 50%, with the blank license requirement verified and the 10 driver limit unverified: no scenario, with negative and boundary cases not found](screenshots/dashboard-coverage.png)

A requirement is the **Requirement** text of a project's current revision. Projects with the same text,
ignoring spacing, share one requirement. Requirements declared in the
[workspace graph](projects.md#change-impact) also count, but a graph link is only a guess.

The percentage is the share of requirements that are verified. A requirement is verified when a
scenario saved with it is passing and none of its scenarios is failing. Otherwise the tab gives the reason:

| Reason | Condition |
| --- | --- |
| no scenario | No saved scenario names the requirement |
| failing | The latest run of at least one of its scenarios failed |
| inferred only | Only graph links lead to its scenarios |
| no current pass | None of the scenarios saved with it is passing |

A scenario is **passing** when its current plan passed a local app run in the last 7 days. Demo runs do
not count. The other states are:

| State | Condition |
| --- | --- |
| failing | The latest run failed, or one of the latest runs did when the plan has data rows |
| lint blocker | A check in the browser plan cannot prove anything, such as an empty expected value |
| not run | The current plan has no local run. Editing a plan starts again from here |
| data rows | The plan has data rows, and runs do not record which row they used |
| older than 7 days | The latest pass is out of date |
| workflow missing | The graph still names a deleted scenario |

**Cases not found** lists the kinds of scenario a requirement seems to lack. Studio reads only the structure
of each scenario, so treat this as a prompt for review:

- **negative**: a hidden element, a negated check, a request that must not happen, a request or API
  status of 400 or above, a count of zero, an alert, or an injected fault.
- **boundary**: an empty or zero input, or an input within one of a number in the requirement.

When a plan has data rows, both use the row values instead of the values in the steps.

**Duplicate scenarios** pairs scenarios with the same start URL, steps and data, ignoring titles and
recording details. Several copies are each paired with the first one. A library copy of a project is not a duplicate.

**Dependencies** lists indexed routes, endpoints, tables, agents and tools with the saved scenarios
that reach them. Links come from the last workspace index and do not prove coverage.

## Metrics store

Studio writes two local tables in `projects.sqlite` after approved actions. The others hold
reports that a caller saves, such as [classification reports](scenario.md#classification-datasets).
Each insert and its retention cleanup commit together. If storage fails, Studio
still returns the original result. Reads skip invalid rows and show newest first.

- `eval_runs` keeps 500 reports. Each row records the timestamp, plan digest,
  target, faulty flag, requested attempts, pass and failure counts, pass rate,
  pass-at-k, flaky, all-passed and cancelled flags, median duration in milliseconds,
  failure counts by cause and an optional saved workflow ID and version.
  `GET /api/dashboard/evals` reads the latest 200. The label comes from the
  validated saved version at read time or is null.
- `run_events` keeps 2,000 results. Each row records the timestamp, plan digest,
  demo or local kind, browser, pass status and optional cause, failed step and
  duration in milliseconds. Comparisons record both builds. Local batches record
  each completed row. Replay and pending baseline reviews add no events.
  `GET /api/dashboard/activity` reads the latest 500 results, groups agent history
  by kind, provider, acceptance and decision, and counts verdicts from up to ten
  retained Proof Packs. Recent proofs include only timestamps and verdicts.
- `classification_runs` keeps 500 reports. Each row records the timestamp, whether the
  run passed its baseline comparison (null without a baseline) and the report: the
  dataset name, version and digest, class names, confusion matrix and scores.
  `classificationSeries` in `src/metrics-store.ts` reads the latest 200. The dashboard does not show them yet.
- `rag_runs` keeps 500 summaries. Each row records the timestamp, the dataset name,
  version and digest, `k`, the judge status and token count, and the name and scores of
  each variant. `ragSeries` reads the latest 200. The dashboard does not show them yet.
- `k6_runs` keeps 500 [load summaries](scenario.md#comparing-with-a-baseline). Each row records the
  timestamp, script digest, p50, p95 and p99 latency in milliseconds, error rate and request count.
  `k6Series` reads the latest 200. The dashboard does not show them yet.

No table stores titles, URLs, steps, selectors, requirements, notes,
proposals, traces, file paths, Proof Pack IDs, approval tokens, confirmations or
dataset examples.
Existing workflow counters stay separate.

## Offline build and CSP

Run `npm ci` and `npm run build`. The dashboard has its own TypeScript project,
checked by `npm run typecheck`. esbuild bundles React, the shadcn/ui tabs and
cards, and the Recharts helpers into a single production module. Tailwind v4
compiles local styles to CSS. The HTML references these two files, the shared
`/theme.js` and `/theme.css`, and the favicon, all from the same origin.

Studio serves two bundled Latin variable fonts from its own loopback server, so
neither page downloads fonts from the internet:

| File in `web/fonts/` | Use | Source package | License |
| --- | --- | --- | --- |
| `host-grotesk.woff2` | Reading text | `@fontsource-variable/host-grotesk` 5.3.1 | SIL Open Font License 1.1, `host-grotesk-LICENSE.txt` |
| `atkinson-hyperlegible-mono.woff2` | Code | `@fontsource-variable/atkinson-hyperlegible-mono` 5.3.1 | SIL Open Font License 1.1, `atkinson-hyperlegible-mono-LICENSE.txt` |

The build and desktop packages include the fonts and their license files. If a
font cannot load, both pages use the system fonts. Characters outside the Latin
files also use the system fonts.

The shell and both assets inherit the default Studio policy unchanged:

```text
default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'
```

The components come from the [shadcn/ui new-york-v4 registry](https://ui.shadcn.com/r/styles/new-york-v4/tabs.json).
The chart wrapper omits the dynamic style element. Pass a static color token from
[dashboard/src/styles.css](../dashboard/src/styles.css) to series fills or strokes:

| Token | Meaning |
| --- | --- |
| `--chart-1` | Passed |
| `--chart-2` | Machine readings, such as the flaky rate |
| `--chart-5` | Failed |
| `--chart-cause-1` to `--chart-cause-5` | Known failure causes, from light to dark in each theme |
| `--color-primary` | Decisions made by a person |
| `--accent` | Merged pull requests |
| `--color-muted-foreground` | Unknown causes and cancelled proofs |
| `--color-input` | Causes Dashboard does not recognize |

The colors come from `web/theme.css`, which Studio shares. `web/theme.js` runs before the
styles and applies the saved theme. Keep chart colors as CSS variables so that an open chart
follows a theme change.
Show a text label or count beside each color.

Dashboard surfaces use three more tokens from `web/theme.css`. Studio does not use them.

| Token | Use |
| --- | --- |
| `--glass` | Panels on the page ground, through the `glass` class |
| `--glass-strong` | The sticky bar and tooltips, where content passes underneath, through the `glass-strong` class |
| `--glass-line` | 1px panel borders |

Both classes start from the opaque `--panel` color. They become translucent only when the browser
supports `backdrop-filter`, and return to opaque when the system asks for reduced transparency.
Do not show a grid background through 1px gaps, because it would tint the translucent cells.
Use borders instead.

Avoid scroll-lock components that inject styles. The browser test checks for
CSP violations and off-origin requests on the shell and during chart hover and resize.

## Read boundary

The route map in [src/dashboard-api.ts](../src/dashboard-api.ts) registers five local reads.

- `GET /api/dashboard/connections`
- `GET /api/dashboard/evals`
- `GET /api/dashboard/activity`
- `GET /api/dashboard/impact`
- `GET /api/dashboard/coverage`

The impact read returns the time, risk, safe flag and counts of the latest
[change impact report](projects.md#change-impact), or null when there is none since Studio
started. It leaves out file and workflow names. No tab shows it yet.

The coverage read returns requirement text, scenario titles and entity names, but no steps, locators,
notes or URLs of saved plans.

For a new reader, call `getJson` with an exact local path and register it in the route map. The
server validates Host first. The dashboard guard rejects non-GET methods (405)
and any conflicting Origin or Sec-Fetch-Site header (403) before lookup.
Unknown routes return 404. Keep untrusted
values as text and keep approval, export and execution in Studio.

## How the dashboard ships in the Mac, Windows and Linux apps

Each desktop build runs the web build first. The shared `stageStudio()` copies
`dist/build/web`, including `dashboard/index.html`, `app.js`, `app.css` and
`THIRD-PARTY-LICENSES.txt`, into the app resources. Its install step omits dev
dependencies. The bundled browser loads the assets from the same loopback
server as Studio. No build tools or separate dashboard server run on the user's
machine.

The Windows and Linux workflow smoke test opens the packaged dashboard and
checks the Dashboard and Runs headings and CSP. On a Mac, run `npm run package:mac`, launch the
built app and open Dashboard from the bar.
