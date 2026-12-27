# Run the sample in a browser

The bundled form lets you check whether the generated test can catch a real difference in page behavior. The same TypeScript runs against both versions.

## Try the blank license case

Use Node.js 22.15 or later. From the project root, run the following commands.

```sh
npm ci
npx playwright install chromium
npm start
```

If you already have a compatible Chromium executable, you can set `CHROMIUM_PATH` to its absolute path before starting the server and skip the browser download. The Playwright-managed browser is the default.

1. Open the local address printed by the server and load the [sample plan](../examples/sample.json).
2. Review the steps and assertions. The expected behavior is that a blank submission shows “Enter a license number” and leaves the driver list empty. Approve the plan.
3. Choose **Run browser**. Chromium is the default. To add Firefox and WebKit, run `npx playwright install firefox webkit` in the project root. Both builds in a comparison use the selected browser. The choice applies only to demo runs and stays out of the plan and exported spec.
4. Run the healthy version, then run the faulty version without changing the plan.

| Build | Alert | Driver rows | Expected test result |
| --- | --- | --- | --- |
| Healthy | Enter a license number | 0 | Pass |
| Faulty | Enter a license number | 1 | Step 5 fails because the test expected zero rows |

The faulty version intentionally inserts a row labeled “Missing license”. A test that only checked the alert would pass on both builds. Keep the count assertion when the requirement says the list must remain empty.

## How the run works

The [server](../src/server.ts) checks that the approval token matches the current plan. It provides the loopback origin and allows one run at a time. The [demo runner](../src/runner.ts) accepts only the built-in `/demo` path. A separate worker handles explicitly configured local applications.

`runDemo(plan, baseURL, faulty = false)` revalidates the [plan](plan.md) through the compiler. It writes the generated TypeScript and a separate Playwright configuration to a unique directory under the system temporary folder. Selecting the faulty build adds the `X-Casewright-Fixture` header to the browser context. The server uses this header to choose the variant on the initial page request.

The runner launches the installed Playwright CLI directly with one headless worker for the selected browser, zero test retries and a limited environment. Assertions can wait up to two seconds for the page to match. The test timeout is 12 seconds, Playwright's overall limit is 20 seconds, and the parent stops the CLI after 25 seconds.

On a completed run, the UI receives a pass flag, elapsed milliseconds and a short message. A missing browser or invalid setup raises an error. A failed check returns a test failure. The runner includes a step number when Playwright identifies the source line. It reports numerical count mismatches and withholds raw text, source snippets and file paths.

Each demo result includes `stepChanges`. The temporary test reads the page after navigation and after each attempted step, including a failed assertion. It compares visible alerts, statuses, list item counts and field values by position within each group (up to 20 per group). Each entry includes the step number, changed values and current list counts, so a rejected submission can show zero drivers even when the count stayed the same. A missing page snapshot skips that comparison.

Studio masks suspected sensitive values with `[REDACTED]` and keeps these observations local to the run. It makes no model call and leaves exported tests, saved projects and knowledge versions unchanged.

Demo, comparison and local app reports show one cause for each failure. Studio uses local Playwright diagnostics and the worker’s network block flag. A locator that never resolves is labeled **target not found**. Multiple matches for a single target give **target not unique**. Other labels are **assertion did not match**, **blocked network request**, **timed out** and **unknown** when the evidence is insufficient. Classification makes no model call and does not affect confidence counts. Local reports also separate a [likely app bug from a broken locator](#app-bug-or-broken-locator).

## Local files and data

For a failed step, the report shows the main page before and after the operation as plain-text outlines of elements and text. Studio reads these on demand from the local trace without replaying the page or saving a separate copy. Large outlines are truncated. Missing snapshots, expired traces, archives over 64 MiB or browser event logs over 16 MiB can make the preview unavailable.

Studio skips trace capture for the entire run when it detects a sensitive field, a sensitive value or a `[REDACTED]` marker in the plan. The report explains why and omits the download and page outlines. This applies to both builds in a comparison. Detection is heuristic and can miss private data, including content supplied by the page. Local apps still reject suspected secret values and sensitive URLs before execution.

For other runs, choose **Download trace** in a completed demo or local app report. A comparison has one link per build. Open the downloaded ZIP locally from the Studio checkout with `npx playwright show-trace /path/to/casewright-run.zip`. A cancelled run or a browser that cannot start may leave no trace.

Studio keeps the latest 10 traces across passing and failing runs in `~/.casewright/traces/`, outside saved workflows and exported projects. Each new trace removes older archives beyond that limit. The folder uses mode `0700` and files use `0600` where supported. Downloaded copies are separate and must be deleted manually.

For **target not found**, Studio lists up to five candidate locators from the after snapshot, favoring the failed role when available. Names are estimates from page markup. Check that a candidate identifies the intended element before editing the plan. Viewing suggestions makes no model call and leaves the plan, approval and saved history unchanged.

Studio refuses repair when a local run points to a [likely app bug](#app-bug-or-broken-locator). Otherwise, choose **Ask mock agent for a repair** to review the first ranked candidate alongside the failed step’s current locator. The local mock makes no paid API call. With the [OpenAI adapter](model.md#agent-proposals) enabled, choose **Ask OpenAI for a repair** and confirm the request to have the model select a candidate. Cancel to keep the approved plan, or choose **Load repair as draft** to replace only that locator. Review the draft and approve it again before export or execution.

Use synthetic data only. Traces can include screenshots, DOM snapshots, input values and network data including cookies, headers and bodies. The report's request filtering does not redact traces. Studio never uploads traces or sends them to a model. Never commit or share them. The runner removes its temporary working directory after completion. An abrupt shutdown may leave temporary files.

Keep Studio on loopback. `CASEWRIGHT_TRUSTED_ORIGIN` changes only which browser origin may call the API, so run destinations remain on loopback. Never use it to run arbitrary websites or uploaded code.

## Local application runs

The local app runner is off by default. Set `CASEWRIGHT_APP_ORIGIN` in the Studio server environment to exactly `http://127.0.0.1:PORT`, with a port from 1024 through 65535 different from Studio’s. Omit the trailing slash. Restart Studio to change the target. The terminal shows the accepted origin or a configuration warning. Imports and model responses cannot change it.

1. Start a trusted app with a disposable database. Serve all assets and APIs on that origin. Use a static or test build without hot reload, login redirects or external fonts.
2. Use an absolute start URL on that origin. If **Run local app** is absent, compare the scheme, IP and port with the startup message. A hostname such as `localhost` is a different origin. Remote sites remain export-only.
3. Review and approve the plan. Confirm the destination on every run. The server checks approval and the configured destination, then issues a single-use confirmation for that plan. Starting a run consumes the confirmation, even if the run fails or is cancelled. The comparison and AI revision workflow remains specific to the demo.
4. Inspect the result. Check the failing step in the editor or consult your app’s own logs. Save a revision to retain the latest completed pass/fail label. Cancellation, timeout and browser errors cannot reverse changes to the app.

### App bug or broken locator

Each failed local report includes a verdict in the response field `triage`. Fixed rules choose it without a model call. The first match wins.

| Evidence | Verdict |
| --- | --- |
| A missing or duplicate target, a timeout or a failed assertion, with an HTTP 5xx response or uncaught page error during the failed step or the one before | `likely-app-bug` |
| A failed assertion without those errors, when the same approved plan has an earlier passing local run | `likely-app-bug` |
| A missing or duplicate target without those errors | `selector-drift` |
| Anything else | `undetermined` |

Initial navigation counts as step zero. The report also counts recent console errors and earlier passes of the failed locator. These never decide the verdict, because console errors are often unrelated.

For **Likely app bug**, the report explains the verdict and Studio refuses [locator repair](model.md#likely-app-bugs) for that run. If the plan can produce a [proof pack](#pr-proof-packs), choose **Request proof** to capture evidence. You can use the reviewed summary for an issue draft. Studio creates neither one automatically. The other verdicts change nothing.

A verdict is a hint, so check your app's logs before filing a bug. Keep these limits in mind.

- An unrelated 5xx response or page error near the failed step also gives `likely-app-bug`. An older error does not. Studio counts a response during the step when it arrives, which can be later than the step listed for its request. Responses beyond the 500 listed requests still count.
- A page URL or request check that fails has the cause **unknown**, so its verdict is `undetermined`. The same applies when the start page itself returns an error status.
- Each data row gets its own verdict. Earlier passing runs are ignored for plans with rows, because Studio does not record which row passed.
- If local history cannot be read, Studio uses the current run only. It keeps the latest 2,000 run results.
- Demo runs and evaluation attempts have no verdict.

The worker records only the number of 5xx responses per step, and the kind and step of the latest 50 page and console errors. Error text stays out of reports and saved history, but a downloaded trace can contain it.

### Execution boundaries

The [parent](../src/local-runner.ts) starts a dedicated Node process with a temporary working directory and a limited set of environment variables. Model settings, approval tokens and project history are excluded. The [worker](../src/local-worker.ts) starts a fresh Chromium instance and context. It executes validated locator operations directly using the compiler’s operation table. It never runs imported source, project configuration or generated TypeScript. Exported tests use the receiving project's own Playwright environment and do not inherit these controls.

Studio refuses Firefox and WebKit for local apps because the worker relies on Chromium launch flags to restrict proxy bypass, DNS resolution and WebRTC traffic. Chromium is configured with a local proxy that closes connections. A Playwright route handler fetches matching HTTP requests with redirect following disabled. Cross-origin requests, redirects and WebSockets are rejected. The worker also marks proxy connections as blocked and refuses SharedWorker and WebRTC construction, even for same-origin use. Apps requiring those APIs should use an exported test in an isolated environment. Service workers and persistent downloads are disabled. A page can still issue requests to any path on the permitted origin. Test-only app configuration remains essential. The worker shares the local user account and provides no OS-level containment.

The **Local requests** section lists HTTP requests to the configured origin in start order, including navigation, assets and API calls. Each line shows the step running when the request started, followed by the method, path and HTTP status. Requests before the first step show **Navigation**. A delayed request can appear under a later step than the action that triggered it. **No response** means no status was available when the run ended. Redirects show their original status. Studio excludes blocked destinations, query strings, fragments, headers, cookies and bodies. These details stay out of saved workflow history.

The report lists up to 500 requests and counts any additional requests. Unrecognized methods appear as **OTHER**. Malformed, potentially sensitive or long paths (over 512 characters) appear as **[redacted]**. Detection is heuristic. Keep secrets out of paths and use synthetic data.

Actions time out after four seconds and assertions after two. Initial navigation has six seconds. The parent requests shutdown at 25 seconds, on cancellation or when the run connection closes. Deadline errors identify the last step started or indicate that the first step had not begun. It allows 1.5 seconds for cleanup before forcibly stopping the worker. One run can be active at a time. Application logs, browser messages and response bodies are excluded from the result.

## Parallel scenario jobs

`runParallelJobs(jobs, options)` in [`src/worker-pool.ts`](../src/worker-pool.ts) runs several approved [scenarios](scenario.md#running-a-scenario) at once on this computer. It is a code-level interface. Studio has no screen, route or MCP tool for it, and the Studio server still allows one run at a time.

Each job has an `id`, a `scenario`, the `approvedDigest` from the stored human approval and an optional `timeoutMs`. If any job in the batch is invalid, unapproved or changed since approval, the whole batch is refused before anything runs. The caller still confirms local application runs. If an approval is cleared while its job waits, call `cancel(id)` on the `WorkerPool`.

- **Concurrency:** `maxConcurrency` is 2 by default and at most 8. Each browser job starts its own Node.js process and Chromium, so raise the limit only if the computer has memory to spare. A runner that ignores its abort signal keeps its worker until it stops. If such runners hold every worker, the remaining jobs are cancelled.
- **Independent jobs:** jobs can run in any order. Do not run jobs in parallel if they change the same application data.
- **Job IDs:** use 1 to 64 lowercase letters, digits or hyphens. Submitting the same job again to a pool returns the first result, even if it failed or was cancelled. Use a new ID to retry. Reusing an ID for different work is refused. A pool remembers its jobs only while it exists.
- **Deadlines:** each deadline starts when its job starts. The default is two minutes and the maximum is two hours.
- **Cancellation:** `cancel()` or the batch's `signal` aborts every active job and cancels every waiting one. `cancel(id)` stops one job.
- **Artifacts:** each job gets a new private folder, `job-<id>`, under `artifactRoot`. `registryFor` receives this folder. Pass it to the runner's trace store, because a shared store keeps only ten traces. If the folder already exists, the job fails and leaves it unchanged. The pool never deletes these folders.
- **Totals:** results keep the order in which jobs were submitted. `totals` counts each verdict and adds the job durations. `elapsedMs` is the time for the whole batch. A runner can report its cost in US dollars as `usage.costUsd` in its evidence. `totals.costUsd` adds the reported costs, and `totals.unmetered` counts jobs that ran without a valid one. Costs are the runner's own figures, not a bill or a spending limit.

Folders and processes keep jobs from mixing their files. They are not a security boundary, because every job runs under your user account.

### Remote workers

Studio has no remote execution. `RemoteJob` and `RemoteWorker` in the same file describe the contract that a future opt-in worker would have to meet. Nothing implements or calls them, no setting turns them on, and a job with any extra field is refused. Studio keeps listening on `127.0.0.1`.

A remote worker would send the scenario, and possibly application data, to another machine. Before one is added, all of the following must be in place.

| Threat | Requirement |
| --- | --- |
| A job escapes and reaches the host or another job | Run each job in a new container with its own kernel sandbox, or in a microVM. Use an unprivileged user, a read-only base image, limits on CPU, memory and processes, and no host mounts. Destroy it after the job. A separate process or user account is not enough |
| A job reaches private networks or cloud metadata | Deny outbound traffic by default. Allow only the destination that a human confirmed |
| Unapproved or altered work runs | A human approves the scenario and separately confirms the remote destination. The worker computes the digest itself and refuses a mismatch |
| Secrets leave the computer | Send only the fields of `RemoteJob`. Never send environment variables, model keys, project history or approval tokens. Use short-lived credentials limited to one job |
| Someone impersonates the worker or replays a job | Authenticate both sides over TLS. The worker rejects expired jobs and treats the job ID as an idempotency key |
| A worker returns false or hostile output | Treat the outcome as untrusted. Limit its size, validate and scrub it locally, and render it as text |
| Lost connections leave work running or repeat charges | The worker enforces `timeoutMs` and `maxCostUsd` itself, and stops the job when the caller disconnects |
| The remote service opens a path into Studio | Studio makes the outbound connection. It never binds to another address or accepts callbacks |

Remote execution must stay off by default, and the local pool must keep working without any cloud account or service.

## GitHub history for failed runs

History is off by default. To try it with the faulty demo, start Studio from a checkout whose commit is on GitHub.

```sh
CASEWRIGHT_GITHUB_REPO=tseten1996/Casewright-Studio \
CASEWRIGHT_GITHUB_REF="$(git rev-parse HEAD)" npm start
```

The generated demo spec is temporary. Studio checks the bundled application file `web/demo.html` for both demo builds, including comparisons. For a local app, configure one related spec or application file relative to its repository root.

```sh
CASEWRIGHT_APP_ORIGIN=http://127.0.0.1:3000 \
CASEWRIGHT_GITHUB_REPO=owner/repository \
CASEWRIGHT_GITHUB_PATH=tests/cart.spec.ts \
CASEWRIGHT_GITHUB_REF=main npm start
```

Use the tested commit SHA for reproducible results. Omitting the ref uses the repository's current default branch. The same path applies to every local scenario in that server session. Restart with a new path when switching features. The link identifies file history and does not establish the cause of the failure.

After a failure, Studio makes read-only requests to api.github.com for the latest commit touching the file, its associated merged pull request and the first verified issue referenced in the PR title or description. It checks up to ten distinct references such as `Closes #13`, `owner/repo#13` or GitHub issue URLs. It does not fall back to older changes. Missing matches and API failures leave the test outcome intact. The lookup has a five-second timeout.

Public repositories work anonymously within GitHub's rate limits. For private history, supply a read-only `CASEWRIGHT_GITHUB_TOKEN` through the server environment. Keep it out of plans, notes and recordings. GitHub receives repository names, the configured file path and revision, commit and reference identifiers. Studio does not send plan contents or test reports.

When a lookup finds an issue, Studio saves the repository, issue number and title in plaintext with a project revision or knowledge-base version saved under that approval. If the knowledge-base version was already saved, Studio updates its issue after the lookup. Project revisions keep their status and issue as of the save. The sidebar reads these details locally, so older entries without issue metadata show **No GitHub issue linked**.

## Evaluate repeat runs

Approve a test without data rows or screenshot steps. Open **Other runs and evidence** under **Test runs**. Set **Attempts (k)** to 1–10 (default 3), choose **Demo** or a configured **Local app** under **Evaluation target**, then choose **Evaluate**. Confirm before running against a local app. Each attempt can change app data. **Cancel run** stops evaluation and keeps partial results.

In the report, `pass@k` means at least one of k attempts passed. `Flaky` means at least one pass and at least one failure. For example, two passes and one failure give `yes` for both.

## PR proof packs

Approve a single test without data rows, then choose **Request proof**. Proof requires a trace. Check the target and the first 12 characters of the plan digest before continuing. Studio runs desktop Chromium once against the configured local app or the healthy demo. A local run can change app data.

To scrub additional values, enter comma-separated environment variable names such as `API_KEY, TEST_PASSWORD`. Set the variables in the environment that starts Studio. Never enter their values in the plan or dialog. **Cancel** leaves the test unrun. **Run proof** creates a local folder under `~/.casewright/proof/<id>/`. Studio retains the ten newest packs.

| File | Contents |
| --- | --- |
| `verdict.json` | Verdict, plan digest, target and review counts |
| `summary.md` | Markdown for a pull request |
| `scrub-report.json` | Redactions by category and flagged paths |
| `trace.zip` | Scrubbed Playwright trace, including images that may contain sensitive information |
| `screenshots/` | Up to ten extracted PNG or JPEG previews, when available |

Review the redaction counts and every flagged screenshot, including images inside the trace. Text scrubbing cannot remove secrets from pixels. Download the trace to check files without previews. If anything sensitive remains, keep the pack private and rerun with safe test data.

Check **I reviewed every flagged screenshot** to enable **Copy PR summary**. This copies Markdown to your clipboard. You decide what to paste or attach. Studio never uploads the pack. With optional [connected apps](../README.md#connected-apps-optional), you can send only the reviewed `summary.md` to an allow-listed destination after confirmation.
