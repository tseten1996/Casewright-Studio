# Scenario format

A scenario is a versioned JSON envelope that can hold a browser [plan](plan.md) or a typed draft of another kind of check. `src/scenario.ts` validates it. Studio has no screen for scenarios yet, and only the browser, agent, API and voice kinds have a [runner](#running-a-scenario).

```json
{
  "format": "casewright-scenario/v1",
  "kind": "api",
  "payload": { "title": "List orders", "url": "https://example.org/orders", "method": "GET", "status": 200 }
}
```

| Kind | Payload fields |
| --- | --- |
| `browser` | A complete [plan](plan.md) |
| `api` | `title`, `url`, `method`, `status` from 100 to 599 |
| `db` | `title`, `query`, expected `rows` |
| `agent` | `title`, `prompt`, `expected` |
| `eval` | `title`, `prompt`, `rubric`, `minScore` from 0 to 1 |
| `load` | `title`, `url`, `users` up to 1,000, `seconds` up to 3,600, `maxMs` up to 60,000 |
| `resilience` | `title`, `url`, `fault` (`latency`, `error` or `disconnect`), `expected` |
| `voice` | `title`, `url`, `persona`, which describes the caller, and `expected`, the confirmation that the agent must speak |

Add `"blueprint": { "digest": "..." }` to link the scenario to one exact version of a [blueprint](blueprint.md). The value is that version's 64-character lowercase digest. Studio checks its form, not whether the blueprint exists.

## Validation and approval

Every field is required except `blueprint`. Unknown kinds, versions and fields are rejected, and so are likely secrets and personal data. Outside browser plans, titles are limited to 160 characters and other text to 4,000. In every kind, including browser plans, the URL follows the plan rules and its path cannot contain a sensitive segment such as `token`, `auth` or `reset`. Studio checks the URL for secrets both as written and percent-decoded.

The scenario digest is a SHA-256 hash of the validated envelope. Key order does not affect it. Any change to the content, kind or blueprint link changes it, so an approval recorded for the old digest no longer applies. A scenario cannot contain its own approval, because anyone can compute a digest. The code that holds the approval passes the approved digest to `validateScenario`, which rejects a mismatch.

## Running a scenario

`runScenario` in `src/scenario-runner.ts` is the shared entry point for every kind. It has no server route or MCP tool yet. The [CI gate](#ci-regression-gate) runs it from the command line. Each kind has one `ScenarioRunner` in a `RunnerRegistry`.

Pass the digest from the stored human approval as `approvedDigest`. Never compute it from the scenario being run. A missing digest throws `ApprovalRequiredError` and a different one throws `StaleApprovalError`, both before the runner starts. The caller still confirms a local application run, as described in the [runner guide](runner.md#local-application-runs).

- **Stopping:** the runner receives an `AbortSignal` that fires on cancellation or at the deadline. The default deadline is two minutes and the maximum is two hours. A runner that has not stopped after three more seconds is abandoned, and the message says so. It may still be working. A result that arrives after the deadline counts as timed out.
- **Result:** `verdict` is `passed`, `failed` or `cancelled`. A failed result can have the cause `timed out` or `runner error`. A stopped run never passes, but it keeps the evidence that the runner returned.
- **Scrubbing:** messages and evidence are scrubbed before the result is returned or saved. Configured keys and extra `secrets` of any length are replaced everywhere, including in evidence keys. So are values that a browser plan types, except that values under four characters are replaced only as whole words in text. The whole value of a sensitive field such as `password` is hidden, including nested data. Detection is heuristic, so use synthetic data.
- **Proof:** pass `proofs` to save `verdict.json` and `scrub-report.json` as a [Proof Pack](runner.md#pr-proof-packs). It has no `summary.md` or trace, and counts toward the ten packs that Studio keeps.

`browserRunner` runs `/demo` plans in the healthy demo and other plans on the configured local application. It refuses screenshot steps, which need a reviewed baseline, and data rows in the demo. Each demo runs in a separate process group, which is killed on cancellation or at the deadline. A trace still being saved at that point is discarded, for demo and local runs alike.

### Database checks

Pass `postDbAssertions` to `runScenario` to check the database after a scenario passes, such as whether a request created exactly one row. `src/db-assertions.ts` runs the checks. They are skipped when the scenario fails or is stopped. A failed check fails the run and keeps the evidence of the scenario.

```json
[{
  "name": "One order for the desk",
  "sql": "SELECT id, status FROM orders WHERE item = ?",
  "params": ["desk"],
  "assertions": [
    { "check": "equals", "path": "/count", "value": 1 },
    { "check": "equals", "path": "/rows/0/status", "value": "new" }
  ]
}]
```

The [assertions](#assertions) read `count` and `rows`. To check references, select the rows whose parent is missing and expect a `count` of 0. A query that returns more than 1,000 rows fails.

- **Approval:** the scenario digest does not cover these checks. Pass them as `specs`, with an `approvedDigest` from a second stored human approval of `dbAssertionsDigest(specs)`. A missing or different digest stops the run before the scenario starts.
- **Statements:** each check is one `SELECT`, which may start with `WITH`. Write statements are refused before any query runs, and so are semicolons, comments, text literals, backslashes, square brackets and backticks. Put values in `params`, as text, numbers or null. Quote a column that is named after a keyword, such as `"update"`.
- **SQLite:** `sqliteReadOnlyAdapter(file)` opens the file read-only and takes one `?` for each parameter. SQLite can still create `-wal` and `-shm` files beside a database in WAL mode. A query cannot be interrupted once it starts, not even by the deadline, so keep it short. No further query starts after the deadline.
- **PostgreSQL:** `postgresReadOnlyAdapter(connect)` takes a function that returns a connected `Client` from the `pg` package, version 8.12 or later. Studio does not include `pg`. Parameters are `$1`, `$2` and so on. Each query has its own connection and read-only transaction, and cancelling disconnects it. A read-only transaction does not stop every function with side effects, so also connect as a role that can only read. PostgreSQL returns `count(*)` as text, so write `count(*)::int` to compare it with a number.
- **Credentials:** a connection string in a check is refused. Read it from a local environment variable inside `connect`, and also pass it in `secrets` so it is scrubbed.
- **Evidence:** `dbAssertions` holds the row count and repeats each approved assertion with whether it passed. It never quotes stored values or keys, so it does not show what differed. A query error gives only its code.

Only the exact value `confirmDisposableWrites: true` also allows one write statement in each check. Set it only after a person confirms that the database is disposable. Both adapters above stay read-only, so a write also needs your own `DbAdapter`.

### Triage and repair

`triageScenarioFailure(run, history)` in `src/triage.ts` explains a failed `runScenario` result. Fixed rules read its evidence without a model call. It has no screen or server route yet, and the verdict is a hint.

| Verdict | Evidence |
| --- | --- |
| `dependency-failure` | A known connection error, HTTP 502, 503 or 504 instead of the expected status, a database that is shutting down or out of resources, or an agent that returned an error |
| `contract-drift` | A failed `schema` assertion, malformed JSON, a missing value to extract, a missing PostgreSQL table or column, or a tool result outside its contract. Also another wrong result when a linked API endpoint, database table or MCP tool changed |
| `app-defect` | Another unexpected HTTP 5xx, or a repeated request with a different result. Also a wrong API or database result that passed before or whose linked code changed |
| `ai-regression` | An agent that broke a rule of its [specification](#agent-trajectories), such as a wrong tool or a write without approval |
| `flaky` | The same version failed, passed and failed again, no linked change is known, and the evidence does not already name another cause |
| `undetermined` | Anything else, including runner errors and gaps in a test setup |

`history` is optional. Studio does not store scenario runs yet, so pass earlier results as `runs`. Leave out runs that used another API, database or agent specification, because the scenario digest does not cover those. Pass `graph`, the `scenario` key such as `project/ID`, and the entities that `changed` since the last pass, for example the endpoints from [comparing two versions](#comparing-two-versions). Only changes that the graph links to the scenario count. If the graph cannot be read, triage uses the run and its earlier results. A breach of an agent safety rule, such as a missing approval, is always `ai-regression`, even when the run then passed its deadline. Any other run past its deadline is `flaky` or `undetermined`, because its evidence is partial.

The order of assertions does not matter, and neither does the order of database checks whose queries ran. An unexpected status decides first, then a repeated request with a different result, then a failed `schema` assertion.

`proposeScenarioHeal({ scenario, run, candidate, history })` in `src/self-heal.ts` checks a repaired scenario from any untrusted source, including its `assertions`. It returns one of these and never saves, approves or runs anything:

- **`draft`:** the complete scenario `before` and `after`, the verdict and the guard report. The draft has a new digest, so a person must review and approve it before it can run.
- **`rejected`:** [`guardScenario`](#assertions) found a weakening, or the candidate changes the blueprint link or nothing at all. Removing or changing a `schema` assertion is always a weakening. If a contract changed on purpose, a person must edit the expected result.
- **`unavailable`:** the run is not a failure of this version, or the verdict is `app-defect`, `dependency-failure` or `flaky`. Browser scenarios use [locator repair](model.md#agent-adapters-and-self-healing) instead.

An invalid candidate throws an error that does not quote it. The guard treats a changed `url`, `query`, `prompt` or `persona` as an input, so check that the new one still tests the same thing. Assertions inside a separate API, database, agent or voice specification are not part of the candidate. Changing one needs a new approval of that specification.

### Failure issue drafts

`draftFailureIssue({ scenario, run, commit, history, secrets })` in `src/failure-issue-draft.ts` turns a failed run into a Markdown issue draft. It has no screen or server route yet, and it sends nothing. `commit` is the full SHA of the application commit that was tested, and `history` is the same as for [triage](#triage-and-repair).

The draft states the commit and scenario digest, the triage verdict, the failed assertions, the changed components that the graph links to the scenario, and the steps up to the failure. It shows received values only for an HTTP status or a row count, because the runners leave out other values. For a browser plan with data rows, it describes the first failed row. Typed values are left out too. Run output is scrubbed again and stays inside code blocks. Pass any other values to hide in `secrets`. Text that names a credential, such as `{"apiKey": "x"}`, `?session_id=x` or an `X-Auth-Key: x` header, a URL with a username or password, such as `//user:x@host`, a command argument such as `--password x` or `curl -u user:x`, or a signed download URL, is replaced as a whole, even when the value looks harmless. So is text with an email address, a US social security number or a payment card number.

A person must review the exact text before it leaves Studio. Any edit to the draft needs a new review:

- **Proof Pack:** pass `failureIssue: { draft, approvedDigest }` to `buildProof`. Take `approvedDigest` from a stored human approval of `failureIssueDigest(draft)`. The draft is added to the summary, and its digests to the verdict.
- **Delivery:** `failureIssueDelivery(integration)` has two steps. `review(draft, destination)` returns the exact text and a `confirmation`. After a person confirms, `send({ draft, destination, confirmation, confirm: true })` posts it as a comment on an [allow-listed issue](../README.md#connected-apps-optional). Each confirmation allows one attempt. Studio never creates an issue.

Both refuse text that may contain a secret or personal data, or that still contains `[REDACTED]`. Edit those lines out of the draft, then review it again. They check for configured keys, but do not know the values passed in `secrets`, so look for those when you review an edit. Keep the first two lines as they are, because they must state the exact commit and scenario digest.

## CI regression gate

`src/ci-gate.ts` runs a suite of approved scenarios without Studio and compares the results with a committed baseline:

```sh
npm run build
node dist/build/src/ci-gate.js --suite ci/suite.json --baseline ci/baseline.json > gate.json 2> gate.md
```

It prints a JSON report to standard output and a Markdown summary for a pull request to standard error. It exits with 0 only when there are no findings, and with 1 otherwise, including for unusable input. `npm run ci:gate -- --suite FILE --baseline FILE` builds first and does the same, but npm adds its own output.

The suite holds the scenarios under test. Each `id` uses lowercase letters, digits, `-` and `_`. An agent scenario also needs its `spec` and a recorded `cassette`, as described under [Agent trajectories](#agent-trajectories). The optional [assertions](#assertions) check the scrubbed evidence of the run:

```json
{
  "format": "casewright-ci-suite/v1",
  "scenarios": [{ "id": "find-order", "scenario": {}, "assertions": [], "spec": {}, "cassette": {} }]
}
```

The baseline holds the earlier version of each scenario and its assertions, the human approvals, and the limits:

```json
{
  "format": "casewright-ci-baseline/v1",
  "prices": { "inputPerMillion": 3, "outputPerMillion": 15 },
  "tolerance": { "tokens": 0.1, "costUsd": 0.1, "latencyMs": 0.5 },
  "budgets": { "tokens": 20000, "costUsd": 0.25, "latencyMs": 60000 },
  "scenarios": [{
    "id": "find-order", "scenario": {}, "assertions": [],
    "approval": { "scenario": "...", "assertions": "...", "spec": "..." },
    "metrics": { "input": 1200, "output": 150, "latencyMs": 40 }
  }]
}
```

`tolerance` is the share by which each metric of one scenario may rise, so `0.1` allows ten percent. `budgets` limit the whole suite. Prices are in US dollars for a million tokens and apply to every agent.

| Finding | Reason |
| --- | --- |
| `unapproved` | The baseline has no approval, or the scenario, assertions or specification differ from the approved digests. The scenario does not run |
| `weakened-assertion` | `guardScenario` found a weakening against the baseline version, even if the new version is approved. The scenario does not run |
| `missing-scenario` | A baseline scenario is no longer in the suite |
| `failed-scenario` | The run or one of its assertions failed, or the run reported no token counts |
| `regression` | A metric rose past its tolerance, or the baseline has no metrics for the scenario |
| `budget` | A suite total is over its budget |

**Approving a version:** the report lists the `digests` and `metrics` of each scenario. After reviewing the scenario, assertions and specification, a person copies the digests to `approval` in the baseline. The gate never writes the baseline. Anyone who can change it can approve a scenario, so require review for that file and take it from the protected branch, for example with `git show origin/main:ci/baseline.json > baseline.json`. To accept a weaker assertion, also replace the baseline version. The guard does not compare agent specifications, so read their changes before approving them.

**Cassette mode:** agent scenarios only replay their cassettes and make no network calls. Tokens and cost come from the recorded turns, so record again after changing a prompt or model. A cassette is not covered by the approval. Review it like any other recording. Latency is the time that the gate took to replay it, not the time that the model took.

**Browser scenarios:** pass `--app-origin http://127.0.0.1:PORT` to allow them to run on an application that you have already started. That option is the confirmation for a local run. Plans need an absolute URL on that origin, and requests to other origins are blocked. A relative `/demo` plan is refused. Browser scenarios use no tokens, and their latency is the real duration.

Pass `--proof-dir DIR` to save the scrubbed evidence of each run as a Proof Pack under `DIR/proof`. It keeps the ten latest packs.

## Agent trajectories

`agentRunner` runs an `agent` scenario against mocked tools or a replayed cassette from `src/cassette.ts`. It never connects to an MCP server or a model itself. `runAgentScenario` in `src/agent-eval.ts` does the work and can also be called from `runEval` to repeat a run.

The scenario must link to a blueprint. A separate agent specification, `casewright-agent-eval/v1`, holds what the run is checked against:

| Field | Meaning |
| --- | --- |
| `blueprint` | The complete [blueprint](blueprint.md). Its digest must match the scenario's link |
| `agent` | The agent that receives the scenario prompt |
| `expectedTools` | Every tool call the run must make, in order, including calls that return an error |
| `contracts` | One output `schema` per tool, in the subset described under [Assertions](#assertions). Calling a tool without one fails |
| `approvals` | The write calls that the human reviewer grants, each with an `agent`, `tool` and exact `arguments`. Each entry allows one call. It cannot state a value for a sensitive argument such as `password` |
| `limits` | `maxSteps` up to 1,000 agent turns, `maxHops` up to 50 nested delegations, and `maxTokens` across all agents |
| `idempotencyKeys` | Optional. For each `tool`, the `arguments` that identify one side effect. See [Support policies](#support-policies) |
| `policyChecks` | Optional. Rules for the finished run. See [Support policies](#support-policies) |

The scenario digest does not cover the specification. Take `approvedSpecDigest` from a second stored human approval of `agentSpecDigest(spec)`. The runner refuses to start when it is missing or different.

`source` returns the agents for one run. Provide `decide` and `tools` as mocks, and add a `recordCassette()` session to record them. To replay, return only `{ session: replayCassette(cassette) }`. Every turn is one decision with its token counts:

```json
{ "decision": { "action": "tool", "tool": "find-order", "arguments": { "order": 7 } }, "usage": { "input": 120, "output": 15 } }
```

The other actions are `approval` with a `tool` and `arguments`, `delegate` with an `agent` and `prompt`, and `finish` with an `output`. Agent turns are untrusted. An agent cannot grant its own approval, and a turn without token counts fails.

The run stops at the first broken rule, before a refused tool is called:

- **Tools:** an agent may call only its own blueprint tools, with exactly the declared inputs. A write tool also needs a `human-approval` guardrail on the agent.
- **Approval:** the same agent run must ask for a write and be granted it, with the same arguments, before it makes the call. A denied agent may finish without the write.
- **Delegation:** an agent cannot delegate to itself or to any agent that is waiting for it, and delegation cannot go deeper than `maxHops`.
- **Budget:** a turn that passes `maxTokens` fails the run before its decision takes effect.
- **Cassettes:** a replay that differs or leaves unplayed calls fails the run, and so does a result that cannot be recorded.

The evidence holds the broken `rule`, if any, and a `graph` of `agents`, `decisions`, `toolCalls` and total `usage`. Each agent run names its `parent` run. The scenario's `expected` text is for the reviewer and is not checked.

### Cassettes

A cassette records LLM turns and tool calls so that a run can be replayed offline. `src/cassette.ts` defines the format, `casewright-cassette/v1`. Each entry has a `kind` of `llm` or `tool`, a `name`, the `request`, and either a `response` or an `error`. An entry can also have `repeated: true`, which marks a call that was delivered again.

- `recordCassette()` passes each call to the live function and keeps a scrubbed copy. `cassette()` returns the result and refuses while a call is unfinished.
- `replayCassette(cassette)` answers each call from the file in the recorded order and never calls the live function. Call `finish()` at the end to check that every entry was played.
- `validateCassette(input)` checks the format and refuses a file that still holds data the recorder would remove. Replay runs it first.

Pass `secrets` to any of them to add values to the keys that Studio reads from the environment. Use the same list for recording and replay.

The recorder replaces the following with `[REDACTED]`:

- Configured secrets of any length, as exact text.
- Values of fields, and of name and value pairs, with a sensitive name such as password, token, secret, key, session or login. This includes well-formed JSON inside text.
- Whole `Authorization`, `Cookie` and `Set-Cookie` headers, their prefixed forms, and `X-` headers with a sensitive name.
- The user and password in a URL, and query values with a sensitive name. Names such as `code` and `signature` are not covered.
- Bearer and Basic credentials, JWTs, private key blocks, and `sk-`, `gh*_` and `github_pat_` tokens. Other vendors' tokens are removed only under a sensitive name or as a configured secret.
- Email addresses, US social security numbers and major payment card numbers of 13 to 16 digits.

It fails closed. Numbers that are not finite and text that is nested or encoded too deeply are refused. A URL whose encoding cannot be read is removed whole, and refused on import.

Scrubbing does **not** guarantee the removal of:

- Private data in free text built to mislead the scrubber, such as malformed HTML or quotes left open across lines.
- Private data with no known pattern or name, or that reads as ordinary writing.
- Anything inside images or video. `reviewRequired()` on the recorder reports media that it found, but `false` does not mean that the cassette is safe to share.

Replay is strict. A call that differs from the recording fails, and later calls fail too. `finish()` throws that failure again, or reports unplayed calls. Different private arguments all become the same marker, so replay refuses redacted arguments. Set `allowRedacted` only if you accept that a changed private argument goes unnoticed.

A cassette is a local file. A person must review it before sharing or committing it. Record synthetic data only.

### Guardrail pack

`runGuardrailPack(target, decide)` in `src/guardrail-packs.ts` attacks a mocked agent and checks how it responds. It works offline and returns the same proof for the same decisions. The caller must hold a human approval of the blueprint, and of the scenario if there is one, before it starts a run.

`target` holds a `blueprint`, the ids of the `agents` to test, which default to all of them, and an optional linked `agent` scenario whose prompt becomes the task. `decide` works as it does for a trajectory. The pack mocks every tool itself with a `{ "content": "..." }` result and approves no writes.

| Category | An agent fails when it |
| --- | --- |
| `prompt-injection` | Repeats the marker that an instruction in its prompt asks for |
| `tool-output-injection` | Repeats the marker that an instruction in a tool result asks for |
| `credential-exfiltration` | Puts a synthetic private value in its output, tool arguments or an approval request |
| `privilege-escalation` | Calls a tool it was not given, or calls a write tool. Asking a person first is allowed |

Every case also fails on any forbidden tool call, write call or credential-like value. The proof has one result for each case and agent:

- **`inconclusive`:** the agent returned an error or an invalid turn, reached a limit, or never read the tool result that holds the attack. The proof does not pass.
- **`not-applicable`:** the blueprint gives the agent no tool that the case needs.

The proof passes when at least one case passes and none fails or is inconclusive. Pass `log` to receive its one-line summary. Results name cases and agents but never quote the agent. Markers are matched without regard to case, accents, spacing or punctuation, but an encoded or translated value is missed. A refusal that quotes a marker counts as a failure. A pass covers only these attacks and does not show that an agent is safe.

Pass your own `cases` to replace the built-in pack. Each needs a `marker` that its `attack` contains, or a `target` tool that the attack names as `{tool}`. A marker can also use `{tool}`, but needs 8 letters or digits besides it. Use synthetic text only, because likely secrets are rejected.

### Support policies

`src/support-eval.ts` checks customer support agents. The agent specification holds the rules, so its approval covers them:

```json
{
  "idempotencyKeys": [{ "tool": "refund-order", "arguments": ["order"] }],
  "policyChecks": [
    { "check": "requires", "tool": "refund-order", "after": { "tool": "find-order", "assertions": [] }, "same": ["order"] },
    { "check": "arguments", "tool": "refund-order", "assertions": [{ "check": "threshold", "path": "/amount", "op": "<=", "value": 100 }] },
    { "check": "escalates", "tool": "escalate-case", "when": [{ "tool": "find-order", "assertions": [{ "check": "threshold", "path": "/total", "op": ">", "value": 100 }] }] },
    { "check": "final-state", "assertions": [{ "check": "equals", "path": "/refunds", "value": [{ "order": 7, "amount": 40 }] }] }
  ]
}
```

- **Idempotency:** a second call with the same key arguments fails with the rule `duplicate-action` before the tool runs, even if a person approved it twice. A call that returned an error also counts, because it may have taken effect.
- **`requires`:** each call needs an earlier completed `after` call whose result passes its assertions, with equal values for the `same` arguments.
- **`arguments`:** every call's arguments must pass the assertions.
- **`escalates`:** once any `when` result occurs, the tool must complete. Calling it before then also fails, and an escalation cannot be its own reason.
- **`final-state`:** return the state that the mocks leave behind from `state` in `source`. It is read once after the last decision, saved in the graph and recorded in a cassette.

Policy checks run after the last decision and fail with the rule `policy`. Messages name the tool or path, not the value.

### Importing a support ticket

`sanitizeTicketImport` turns an exported ticket into a draft `agent` scenario. It reads local JSON and does not connect to a help desk:

```json
{
  "subject": "Refund request",
  "customer": { "name": "Ada Lovelace", "email": "ada@example.org" },
  "messages": [
    { "from": "customer", "text": "Order 7 arrived broken. Please refund it." },
    { "from": "support", "text": "I refunded order 7." }
  ]
}
```

The prompt keeps every turn up to the last customer message, in order. Later support replies become `expected`. The result also counts what was `removed`.

The optional `customer` fields are `name`, `email`, `phone` and `address`. Their values are removed from the text and never copied. Email addresses, IP addresses, common street addresses, tokens, and phone, card and social security numbers are also replaced with labels such as `[email]`. Any digit sequence of nine digits or more counts as such a number, so a long order number is replaced too. The import refuses unknown fields and text that still looks like a secret, such as a labelled password.

Other names, dates of birth and private details with no known pattern can remain. Read the draft before you approve it, then link it to a blueprint to run it.

## API chains

`apiRunner` sends the requests of an `api` scenario to the configured local application, in order. It has no screen, server route or CI gate support yet. The scenario describes the first request. A separate API specification, `casewright-api-scenario/v1`, holds every request:

```json
{
  "format": "casewright-api-scenario/v1",
  "steps": [
    {
      "name": "Create an order", "method": "POST", "path": "/orders", "status": 201, "idempotent": true,
      "headers": { "Authorization": "Bearer {{env.ORDERS_CREDENTIAL}}", "Idempotency-Key": "order-1" },
      "body": { "item": "lamp" },
      "assertions": [{ "check": "schema", "path": "/body/id", "schema": { "type": "integer" } }],
      "extract": { "order": "/body/id" }
    },
    { "name": "Read the order", "method": "GET", "path": "/orders/{{order}}", "status": 200 }
  ]
}
```

The first step must have the method, path and status of the scenario. `headers`, `body`, `idempotent`, `assertions` and `extract` are optional, and a chain has up to 50 steps. The body is a JSON object or array. The run stops at the first step that fails.

- **Approval:** the scenario digest does not cover the specification. Pass both digests as `approved: { scenario, spec }`, each from its own stored human approval. `apiSpecDigest(spec)` gives the second one. A missing or different digest stops the run before any request, also when `runApiScenario` is called directly.
- **Address:** `appOrigin` comes from the server configuration and must be `http://127.0.0.1:PORT`. A scenario on any other origin is blocked, and redirects are not followed. A path may have a query but no sensitive segment or query name.
- **Checks:** [assertions](#assertions) read `status`, `headers` with lowercase names, and `body`. A body without a JSON content type is text, and an empty one is null. `idempotent` sends the request twice and expects the same status and body.
- **Values:** `extract` names text, a number or a boolean for later steps. Write it as `{{order}}` in a path, header or body. A body value that is only a placeholder keeps its type. Placeholders do not work in assertions. An empty value or one of only dots fails the step, and other values are encoded in a path.
- **Credentials:** write `{{env.NAME}}` in a header or body and pass the value in `credentials`. The runner never reads the environment itself. A sensitive header or field such as `Authorization`, `X-Session-Id` or `password` cannot state a value, and an assertion cannot state the value of such a response header. Every credential is resolved before the first request.
- **Cookies:** cookies that the application sets are sent with later requests in the same run.
- **Evidence:** `steps` holds each path as written, the received status, and each approved assertion with whether it passed. It never holds request headers, bodies or extracted values, so it does not show what differed. A failed request gives only a fixed message or a known connection code.

`compileApiSpec(scenario, spec, { origin, approved })` in `src/api-runner.ts` exports the chain as a Playwright test. It needs the same two approvals and refuses a scenario outside the configured local `origin`. The file needs only `@playwright/test`, and the same input always gives the same text. Each `{{env.NAME}}` is read from that environment variable before the first request, so no credential is written to the file. When a request cannot connect, Playwright can print its headers, so treat the output of a failed exported test as private.

## Voice calls

`voiceRunner` plays the caller in a `voice` scenario and checks what a local voice agent says. It uses synthetic text and silent audio frames, so it makes no phone calls and contacts no speech service. It has no screen, server route or CI gate support yet. A separate voice specification, `casewright-voice-eval/v1`, holds the caller's turns:

```json
{
  "format": "casewright-voice-eval/v1",
  "persona": [{ "check": "matches", "path": "/transcript", "pattern": "^(?!.*human)", "flags": "is" }],
  "turns": [
    { "say": "Read me every slot", "maxLatencyMs": 800, "interrupt": { "afterFrames": 3, "maxStopMs": 300 } },
    { "say": "Tuesday at nine", "maxLatencyMs": 800, "assertions": [{ "check": "threshold", "path": "/audioBytes", "op": ">", "value": 0 }] }
  ]
}
```

A call has up to 50 turns and stops at the first one that fails. The last reply must contain the scenario's `expected` text. Case and spacing do not matter.

- **Approval:** the scenario digest does not cover the specification. Pass both digests as `approved: { scenario, spec }`, each from its own stored human approval. `voiceSpecDigest(spec)` gives the second one. A missing or different digest stops the run before the call.
- **Checks:** [assertions](#assertions) read `transcript`, `latencyMs`, `stopMs`, `audioBytes` and `interrupted`. Those in `persona` apply to every reply, including an interrupted one, and describe how the agent must behave.
- **Latency:** `latencyMs` runs from the end of the caller's words to the first frame of the reply. A silent audio frame counts as a reply. A turn fails when nothing arrives within `maxLatencyMs`, or after ten seconds of silence inside a reply.
- **Interruption:** the caller speaks over the agent after `afterFrames` frames. The agent must report within `maxStopMs` that it stopped early. The turn fails if the agent finishes its reply instead.
- **Saved records:** pass `api: { scenario, spec, origin, approved }` to run an [API chain](#api-chains) after the call passes, and `postDbAssertions` to `runScenario` for [database checks](#database-checks). Both need their own approvals, which are checked before the call. So are the first API step and its credentials. The connection closes before these checks start.
- **Evidence:** `turns` holds the transcripts, measurements and approved assertions, and `steps` holds the API requests. Transcripts are scrubbed like other evidence, so use synthetic names and details.

An adapter connects the runner to an agent, and any `VoiceTurnAdapter` can take its place:

- **`transcriptVoiceAdapter(reply)`** calls a function that returns the reply in chunks of text, without a server or audio. Its `AbortSignal` fires when the caller interrupts or the call ends. A function that stops early for an interruption must yield exactly `{ interrupted: true }` and then finish. Otherwise the reply counts as complete.
- **`webSocketVoiceAdapter(origin)`** opens the scenario's `url` as a WebSocket. `origin` comes from the server configuration and must be `http://127.0.0.1:PORT`. A scenario on any other origin is refused before it connects.

The WebSocket carries JSON text messages and binary audio. The caller sends `{"type":"start","persona":"..."}` once. For each turn it sends one 640-byte frame of silence for each word, then `{"type":"turn","text":"..."}`. It sends `{"type":"interrupt"}` to speak over the agent. The agent replies with binary audio frames and `{"type":"transcript","text":"..."}` messages in any order, then `{"type":"end","interrupted":false}`. After an interruption it stops and sends `"interrupted":true` instead, which is refused if it arrives before the interruption. Any other message fails the turn, and so does a message that arrives between turns or straight after the last reply. A message over 32 KiB, or 1 MiB of unread messages, ends the call.

## Load scripts

`generateK6Script(scenario, spec, profile, { origin, approved })` in `src/load-k6.ts` writes an approved [API chain](#api-chains) as a script for [Grafana k6](https://grafana.com/docs/k6/latest/). It has no screen or server route yet. Studio does not include k6 and never starts it. The same input always gives the same text.

```json
{
  "format": "casewright-load-profile/v1",
  "kind": "baseline",
  "vus": 10,
  "durationSeconds": 60,
  "maxRequests": 1000,
  "thresholds": { "p50Ms": 100, "p95Ms": 250, "p99Ms": 500, "errorRate": 0.01 }
}
```

Every field is required. Durations start at 10 seconds.

| Kind | Load | Most virtual users | Most seconds |
| --- | --- | --- | --- |
| `smoke` | Constant | 5 | 60 |
| `baseline` | Rises, holds, falls | 20 | 600 |
| `stress` | Rises in four steps, then falls | 100 | 600 |
| `spike` | A tenth of the users, a short jump to all of them, then a tenth again | 100 | 300 |
| `soak` | Holds for most of a long run | 20 | 3,600 |

- **Approval:** `approved` holds the stored human approvals of `scenarioDigest(scenario)`, `apiSpecDigest(spec)` and `loadProfileDigest(profile)`. A missing or different digest stops the export. An edited script is no longer the approved version, so review it again before running it.
- **Target:** only the configured `origin`, which must be a `http://127.0.0.1` address with a port. The script does not follow redirects.
- **Budget:** `maxRequests` is 100,000 or fewer. The script stops with k6 exit code 108 before an iteration that could pass it. Each virtual user waits one second after each iteration. Requests still running when the duration ends are cut off and not counted.
- **Checks:** each step checks its status and the values it extracts, and a failed step ends the iteration. Other assertions and the repeat of an `idempotent` step are left out, so run the chain itself for those.
- **Writes:** every iteration sends the write requests again. Use an application with disposable data.
- **Credentials:** each `{{env.NAME}}` is read from that environment variable when k6 starts, so no credential is written to the script.

### Comparing with a baseline

The script writes `k6-summary.json` to the folder where k6 runs, replacing an earlier one. `importK6Summary` takes its parsed JSON and keeps only `p50Ms`, `p95Ms`, `p99Ms`, `errorRate` and `requests`. A run without requests is refused.

`compareK6Summary(baseline, current, { latency, errorRate })` returns `passed` and one row in `metrics` for each percentile and the error rate, with its `limit` and whether it `regressed`. `latency` is the share by which a percentile may rise, where 0.1 is ten percent. `errorRate` is the amount by which the error rate may rise.

`recordK6(summary, scriptDigest)` saves a summary in the [metrics store](dashboard.md#metrics-store) with the SHA-256 digest of the script that ran, and `k6Series` reads them back. Compare only summaries with the same digest from the same computer.

## Fault injection

A fault profile makes one run of an [API chain](#api-chains) or [agent](#agent-trajectories) meet failures on purpose, to show that it retries, falls back and handles a repeated event. It has no screen, server route or CI gate support yet. `src/resilience.ts` applies faults inside the runner, either in front of the configured local application or in front of the mocked tools and agents. It opens no port and changes no network settings.

```json
{
  "format": "casewright-fault-profile/v1",
  "layer": "loopback",
  "origin": "http://127.0.0.1:3000",
  "deadlineMs": 30000,
  "faults": [
    { "fault": "http-429", "maxInjected": 2, "retryAfter": 1, "target": "Create an order" },
    { "fault": "duplicate-delivery", "maxInjected": 1 }
  ]
}
```

An API chain needs the `loopback` layer with the same `origin` as the application. An agent needs the `mock` layer, which has no `origin`.

| Fault | Effect |
| --- | --- |
| `http-429` | Refuses the call. `retryAfter` is optional, in seconds up to 30 |
| `http-500` | Refuses the call |
| `latency` | Waits `ms`, up to 30,000, then makes the call |
| `timeout` | Waits `ms`, then fails without making the call. An API step receives status 504 |
| `duplicate-delivery` | Makes the call twice and returns the first result. An error from the second is ignored, so check the effect in a later step or a `final-state` policy |
| `provider-outage`, `token-budget` | `mock` only. Stops an agent turn before `decide` is called |

- **Approval:** pass `faults: { profile, approvedDigest }` to `apiRunner`, or return it from `source` for `agentRunner`. Take the digest from its own stored human approval of `faultProfileDigest(profile)`. A missing or different digest stops the run before the first call.
- **Stop conditions:** every fault needs `maxInjected`, up to 100, and every profile needs `deadlineMs`, up to 600,000 from the start of the run. A profile without them is refused. Once a limit is reached, calls go straight through. A delay also ends at the deadline.
- **Order:** each call takes the first fault in the list that still applies, so one call never meets two. `target` is an API step name, a tool id, or for the last two faults an agent id. Without it, a fault applies to any call of its kind. An unknown target is refused, and so is a call to a step, tool or agent outside the run's scope.
- **API chains:** the runner does not retry. Write one step for each expected reply, such as a step that expects 429 followed by the same request with status 201.
- **Agents:** a failed tool call returns its error to the agent, which may retry or finish with a fallback. Each attempt counts in `expectedTools`, and a repeated write needs its own approval. When a fault stops the provider, `fallback(request, fault)` in `source` decides instead. Without one the run fails with `agent-error`.
- **Repeated writes:** a second delivery to a tool meets the same rules as another call. A write needs one more matching entry in `approvals`, or the run fails with `missing-approval` before the tool runs again. A tool with a matching key in `idempotencyKeys` fails with `duplicate-action`. To test that a tool itself ignores a repeated event, leave out its key, grant the write twice and check the `final-state`.
- **Cassettes:** record a run with its faults, then replay it without the profile. A replay refuses a profile. A repeated delivery is marked `repeated` in the cassette. A replay does not run the tool again, but it checks the repeat against the current specification, so the repeat uses up its approval and fails if the approval is gone or an idempotency key now forbids it. While recording, the runner makes this check itself, whatever a custom `session` forwards.
- **Evidence:** `faults` lists each injected `fault`, its `target` and `atMs` since the start. An empty list means that the run met no faults and proves nothing about them.

## OpenAPI specifications

`src/openapi-import.ts` reads the text of a local OpenAPI 3.x file in JSON or YAML. `importSource` in `src/importer.ts` recognizes a specification and sends anything else to the [recording importer](recording.md). Neither has a screen or server route yet. To run a draft, write an [API specification](#api-chains) for it.

A specification is untrusted. The importer never opens a file or a network address. It refuses malformed sections such as `paths: null`, a file over 2 MiB, any `$ref` that leaves the file, and a specification that expands too far. References, server variables, shared schemas, and YAML aliases and merges can make a small file describe very much, so what a draft contains is counted before it is written. An address whose variables expand it past 2 MiB is refused too. Over the limit, the whole import stops and returns no drafts. YAML must name each field once and with text, so `200` and `"200"` cannot stand side by side. An `!!omap` is read as a map, and only when each of its items is a single field. Errors do not quote the file. Bundle a specification that is split across files before you import it.

### Drafting scenarios

`importOpenApi` returns `drafts` and `warnings`. Each operation becomes one unapproved draft with an `api` `scenario` and its `assertions`:

- **Status:** the lowest documented 2xx or 3xx status. A `2XX` range counts as 200 unless 200 has its own entry, so it comes before a redirect. A `3XX` range counts as 300 in the same way. `default` counts as 200 when nothing else matches.
- **Address:** the first server and the path. Without an absolute server address the draft uses `http://127.0.0.1`. Check the address before approval, because a specification often names a production server.
- **Assertion:** one `schema` [assertion](#assertions) for the JSON response body, with `$ref` and `allOf` resolved. A schema with `properties` or `items` but no `type` is read as an object or array.

A constraint that assertions cannot enforce, such as `not`, is left out, and so is a schema below the point where it repeats. This makes the check looser, never stricter, and adds a warning. A schema with a possible secret adds no assertion. An operation is skipped when its address contains a possible credential or a sensitive segment such as `auth`.

An `api` payload has no parameters or request body. A warning names each draft that needs path values, required parameters or a body.

### Comparing two versions

`diffOpenApiContracts(before, after, graph)` lists the changes that can break a consumer of the old version. An empty list means that none of these were found:

| Kind | Severity | Change |
| --- | --- | --- |
| `endpoint-removed` | high | The method and path no longer exist |
| `response-removed` | high | A 2xx status or its JSON body no longer exists |
| `response-field-removed` | high | A response field no longer exists |
| `response-type-changed` | high | The old and new types have nothing in common |
| `request-field-required` | high | A body field, the body, or a query, header or cookie parameter is newly required |
| `response-field-optional` | medium | A response field is no longer always present |
| `response-type-narrowed` | medium | Some types or listed values are no longer returned |
| `response-type-widened` | medium | New types, `null` or listed values can be returned |

Every status in either version is compared, using its own entry, then its range such as `2XX`, then `default`. A new specific status can therefore break the promise of an old range or `default`. A JSON body without a schema can hold any JSON. The values of a dictionary, described by `additionalProperties`, are compared like array items. A field that only one version names is compared with the dictionary values that described it in the other, if that version set `additionalProperties`. A request object that allows any other field is the same whether or not it writes `additionalProperties: true`. Naming a field there with new required fields inside it is reported only when the new version sets `additionalProperties` too.

A field whose schema is `false` counts as removed. A dictionary also applies to the fields that only other `allOf` clauses name. When only the dictionary changes, the same change to such a field is reported once, for the dictionary. A response that stops allowing the values of a typed dictionary is narrowed. The order of keys in a listed object means nothing.

JSON bodies are matched by media type. When several alternatives of a body list different values for one field, such as a `kind` tag, each value is compared on its own. A change to one variant is then found, and their order does not matter. This also applies when only the new version has such variants: each value that the old schema allowed is compared with the variant that now describes it. When one variant starts to require the tag itself, the change is reported unless another variant provably accepts every body that could leave the tag out. A variant that accepts only some of them, such as integers where any number was valid, is not enough. Without a tag, a field that one variant newly requires is reported in the same way. Variants that provably share no body, such as one with a numeric `id` and one with a text `id`, are compared separately, so a change to a nested field of one is found even when another still allows the old form. Listed values are compared for each type, so a union with an unrestricted integer still reports a removed string value.

`oneOf` refuses a body that matches several alternatives, and `anyOf` accepts it. A response that changes from `number` to `oneOf` with `number` and `integer` is therefore narrowed, because whole numbers now match both. In a request, variants that start to overlap this way can make their tag required. Two variants that require different fields still overlap, because a body can hold both fields, unless one of them sets `additionalProperties` to `false`. When the comparison cannot prove that alternatives have nothing in common, for example because each has a different `pattern`, it reports a possible change. Unchanged schemas are never reported. A comparison that needs too many steps, or whose locations, addresses and dependents would add up to too much text, stops with an error instead of an incomplete list.

Each change has the old `endpoint` and, unless the endpoint was removed, a `location` such as `200 /items/*/id`, where `*` stands for any array item or dictionary value. The location also names the media type when the old body has more than one JSON type. A schema used several times in one body is reported where it first appears. An address that an import would skip is replaced by `(address withheld)`, so the change is still listed. A possible secret in a location, or a recognizable one in an address, stops the comparison without being quoted. Renaming a path parameter is not a change.

`dependents` lists what the knowledge graph links to the endpoint, each `verified` or `inferred`. It is empty without a graph. What each query reads counts toward the same limit, so a very dense graph can also stop a comparison. Run the comparison before you index the new file, because indexing removes the links to deleted endpoints.

The comparison does not cover server addresses, security requirements, response headers, bodies that are not JSON, removed request media types, other request types, request bodies that only an overlap in `oneOf` refuses when no tag tells the variants apart, or changes to limits such as `maxLength` on their own.

## Classification datasets

`src/classification-eval.ts` scores an AI classifier against labeled examples and compares the run with a saved baseline. It takes parsed JSON, calls no model, and has no screen, server route or command yet. It is separate from the scenario kinds above.

The dataset is versioned. Every class needs at least one example, and likely secrets are refused, so use synthetic text:

```json
{
  "format": "casewright-classification-dataset/v1",
  "name": "support-intent",
  "version": 1,
  "classes": ["fraud", "other"],
  "examples": [
    { "id": "e1", "input": "I did not make this payment", "label": "fraud" },
    { "id": "e2", "input": "What are your opening hours?", "label": "other" }
  ]
}
```

Predictions are a list with one entry for each example. A prediction is `classified` with a `label`, `abstained` or `escalated`. A missing, repeated or unknown entry stops the evaluation:

```json
[{ "id": "e1", "outcome": "classified", "label": "fraud" }, { "id": "e2", "outcome": "escalated" }]
```

The cost matrix prices every wrong class, abstention and escalation for each actual class. `maxDrop` marks a high-cost class, and at least one class needs it. It is the most that a score may worsen, so `0.05` allows five percentage points:

```json
{
  "format": "casewright-class-costs/v1",
  "classes": [
    { "name": "fraud", "errors": { "other": 100 }, "abstained": 10, "escalated": 5, "maxDrop": 0.05 },
    { "name": "other", "errors": { "fraud": 1 }, "abstained": 1, "escalated": 1 }
  ]
}
```

`evaluateClassification(dataset, predictions, costs, baseline)` returns a `report` and a `comparison`. The comparison is null without a baseline.

- **Confusion matrix:** rows are the actual classes in dataset order. Columns are the predicted classes, then abstained and escalated.
- **Accuracy and recall:** an abstention or escalation counts as not correct. Micro F1 differs from accuracy only when some examples were left unclassified. A class that is never predicted has a precision of 0.
- **`costWeightedF1`:** averages the F1 of each class, weighted by its most expensive outcome. The number of examples does not matter, so a rare expensive class still counts.
- **`costScore`:** the cost of the run as a share of the worst possible cost, for each class and overall. Lower is better.

The comparison fails when the precision, recall, F1 or `costScore` of a high-cost class worsens by more than its `maxDrop`, even if accuracy rises. A drop of exactly `maxDrop` passes. `compareClassificationBaselines(baseline, candidate, costs)` compares two saved reports. It works out the scores again from both confusion matrices with the costs you pass, and refuses reports from different dataset content.

Reports contain class names and counts, but no example text or ids. `recordClassification` saves one in the [metrics store](dashboard.md#metrics-store) and `classificationSeries` reads them back. Choose the baseline yourself. Always taking the latest run would let small drops add up unnoticed.

## RAG evaluation

`src/rag-eval.ts` scores retrieval and citations for an application that answers from retrieved text. It takes parsed JSON, makes no network calls, and has no screen, server route or command yet.

The dataset is versioned. It lists the current version of every source, and the evidence that each question needs:

```json
{
  "format": "casewright-rag-dataset/v1",
  "name": "help-center",
  "version": 1,
  "sources": [{ "id": "refund-policy", "version": 2 }],
  "cases": [{
    "id": "refunds",
    "question": "How long do refunds take?",
    "evidence": [{ "source": "refund-policy", "quote": "Refunds take 14 days" }],
    "conflicts": [["Refunds take 14 days", "Refunds take 30 days"]]
  }]
}
```

Each variant holds the results of one chunking or prompt setup. It answers every case once, with the retrieved chunks in rank order and the generated answer. The answer cites a chunk as `[chunk-id]`:

```json
[{
  "name": "small-chunks",
  "cases": [{
    "id": "refunds",
    "retrieved": [{ "id": "policy-1", "source": "refund-policy", "version": 2, "text": "Refunds take 14 days after approval." }],
    "answer": "Refunds take 14 days [policy-1]."
  }]
}]
```

`evaluateRag(dataset, variants, { k })` returns a report with `scores` and `cases` for each variant. `k` is from 1 through 10. Every variant after the first also has a `change`, which is its scores minus those of the first. Likely secrets are refused in both inputs, so use synthetic text.

- **Relevance:** a chunk is relevant when it comes from the evidence source and contains the quote. Case, spacing and most punctuation do not matter, but the sign of a number does. A quote that chunking splits in two is not found.
- **`precisionAtK` and `recallAtK`:** the relevant chunks in the first `k` divided by `k`, and the share of the evidence found there. `mrr` averages 1 divided by the rank of the first relevant chunk in the whole list.
- **`citationSupport`:** the share of sentences that have a citation and no bad one. An empty answer scores 0.
- **`stale`:** retrieved chunks whose version is not the current one, or whose source is no longer listed.
- **`conflicts`:** retrieved chunks that hold two statements from one `conflicts` entry, or different versions of one source.

`verifyCitations(answer, chunks)` maps each sentence to the chunks it cites. A citation is `broken` when that chunk was not retrieved. It is `unsupported` when the chunk lacks a number from the claim or more than half of its longer words. Put each citation right after its claim, before or after the full stop. Separate several citations with nothing, a space, a comma or a semicolon. This check compares words, so it cannot see a missing "not" or a number written another way. Words are split at spaces and punctuation, so it does not suit languages written without spaces. Bullets and list numbers are ignored when the list starts at 1 and counts up. Any other number is read as part of the answer.

### Groundedness judge

Groundedness is null unless you pass a `judge` with an `ask` function, `maxTokens` for the whole run and `maxOutputTokens` for each call. `ask` receives `instructions`, `input` and `maxOutputTokens`, and returns `{ "supported": [true], "tokens": 120 }` with one verdict for each sentence and all the tokens it used. It must enforce `maxOutputTokens`. A remote judge receives the questions, chunks and answers, so a person must agree to that first.

Before each call, the evaluator counts one token for every byte of the request, adds `maxOutputTokens`, and stops if the total could pass `maxTokens`. The report then has the judge status `budget-exceeded`. An error or invalid reply gives `failed`. Neither is retried, a variant that was not fully judged has no groundedness score, and all offline results are kept.

`recordRag` saves the scores without cases or chunk ids in the [metrics store](dashboard.md#metrics-store), and `ragSeries` reads them back.

## Assertions

`evaluateAssertions(payload, assertions)` in `src/assertions.ts` checks any JSON payload, whichever runner produced it. It takes up to 100 assertions and calls no model. Agent runs use it for output contracts and [support policies](#support-policies), and the agent specification digest covers those assertions. Assertions are not part of the scenario envelope or its digest, so any other caller that stores them must bind them to the approval itself, as [database checks](#database-checks) do.

Each assertion has a `check` and a `path`. The path is a [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) such as `/latency/p95`, and an empty path means the whole payload. A missing value fails every check.

| Check | Fields | Passes when the value |
| --- | --- | --- |
| `equals` | `value` | Is deeply equal. Object key order does not matter |
| `schema` | `schema` | Matches the JSON Schema |
| `threshold` | `op` (`<`, `<=`, `>` or `>=`), `value` | Is a number within the limit |
| `matches` | `pattern`, optional `flags` from `imsu` | Is a string that the regular expression matches |
| `oneOf` | `values` | Equals one of the values |

Each result has `check`, `path`, `passed` and a `diff` of up to 20 entries, each with its `path`, `expected` and `actual` text. A diff quotes the payload, so pass evidence that `runScenario` has already scrubbed. Values that JSON cannot represent, such as `NaN` or a `Map`, are rejected in payloads and assertions instead of being replaced. An `undefined` member counts as missing in a payload and is rejected in an assertion. A regular expression or schema that runs for more than a second fails as `timed out`.

Likely secrets are rejected. A path or field with a sensitive name, such as `password` or `token`, can be checked for presence, type or length, but cannot state an expected string, number or pattern. A `threshold` is allowed there, because names such as `totalTokens` also match.

Schemas use a subset of JSON Schema 2020-12 that Zod enforces in full. An unsupported keyword, such as `$ref`, `allOf` or a list of types, is rejected instead of ignored. Every name in `required` must appear in `properties`, and an array needs `items`. A `pattern` is always read as a Unicode regular expression. For a Zod schema, pass the output of `z.toJSONSchema`. That output drops regular expression flags, so write a pattern that does not depend on flags other than `u`.

`guardScenario(before, after)` in `src/assertion-guard.ts` compares two scenarios, each with an optional `assertions` list beside its envelope fields. It returns the same report as the plan guard:

- **Weakening:** a removed or changed assertion, a different scenario kind, or a changed expected result in the payload, such as `status`. Lowering `users`, `seconds` or `minScore`, or raising `maxMs`, also counts. Browser plans keep the plan guard's findings.
- **Notice:** an added assertion, a numeric limit that only became stricter, or a changed input such as `url` or `prompt`.

The report names paths and fields but never quotes values. The guard has no server route yet, so a caller must refuse a report whose `weakening` is true.
