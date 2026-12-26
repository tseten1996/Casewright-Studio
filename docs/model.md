# Optional model planning

Casewright works with planning disabled. Import, edit, preview, approve, export and run the bundled demo without a model. To try natural language, choose an approved endpoint that accepts OpenAI-compatible Chat Completions with JSON object mode. The adapter uses Node's built-in fetch. It does not use a Copilot subscription.

## Configure the server

Set these variables in the server process before starting the app. The model name and provider origin appear in the workspace. Use public identifiers there.

| Variable | What to provide |
| --- | --- |
| `MODEL_BASE_URL` | API root including its version prefix, such as `http://127.0.0.1:11434/v1`. Casewright appends `/chat/completions`. HTTPS is required except on localhost, 127.0.0.1 or IPv6 loopback. Omit credentials, query and fragment. |
| `MODEL_NAME` | Model identifier available at that endpoint. |
| `MODEL_API_KEY` | Optional bearer token. Inject it through the server environment using a secret manager. Keep it out of source, URLs, plans and browser settings. |

For example, with a running local [Ollama server](https://docs.ollama.com/api/openai-compatibility) on its default port and an installed model that supports JSON output, use a POSIX shell in the project directory. Replace the model name with one from `ollama list`. Choose a locally hosted model if data must stay on your machine.

```sh
unset MODEL_API_KEY
export MODEL_BASE_URL=http://127.0.0.1:11434/v1
export MODEL_NAME=your-installed-model
npm start
```

Restart with the variables unset to disable the adapter. Configuration status does not confirm server reachability, authorization or compatibility. The automated planner tests mock fetch. No live provider was exercised.

## Try one scenario

Start a new plan at `/demo` with no recorded steps. Enter this requirement.

> Start with a blank License number field and an empty driver list. Click Add driver. Verify that the alert reads “Enter a license number” and that the count of list items is zero.

Review the data before consenting. With a recording, remove stray interactions first. Existing steps remain in order and the model can only append. Review the proposed locators and expected outcomes against the requirement. In the demo, an alert check alone misses the deliberately faulty build. Include the zero count for the listitem role. Resolve questions before approving.

## What crosses the network

A draft request sends the trimmed requirement, the starting URL's path, and validated step actions, locators and values. It also includes a fixed instruction and the configured model identifier. The adapter omits the target origin and rejects starting URLs with queries, fragments or embedded credentials. It sends no screenshots, repository contents, raw recordings, browser cookies or local files.

Use synthetic data throughout. The planner blocks redaction markers, common secret patterns and inputs with labels such as password, email or API key. Heuristics can miss sensitive text, names and IDs in requirements, paths, labels and values. Review every field. For sensitive scenarios, skip model planning. Provider logging, retention and charges depend on the chosen deployment. A loopback endpoint can still forward requests to another service.

## API contract

The local workspace reads `GET /api/info` to inspect `provider`, which contains `enabled`, `model` and `origin`. The browser submits a same-origin JSON `POST /api/draft` with the `X-Casewright: studio` header and a body of this form.

```json
{
  "consent": true,
  "requirement": "Click Add driver. Expect an alert reading Enter a license number and zero list items.",
  "url": "/demo",
  "steps": []
}
```

The provider receives one nonstreaming request with system and user messages and `response_format` set to `{"type":"json_object"}`. Its first choice must contain a string in `message.content` encoding a JSON object with `title`, `append`, `questions` and `warnings`. The server validates the combined steps and responds to the browser with a draft like this.

```json
{
  "plan": {
    "title": "Reject a blank license without creating a driver",
    "url": "/demo",
    "steps": [
      {"action": "click", "locator": {"by": "role", "role": "button", "name": "Add driver"}},
      {"action": "text", "locator": {"by": "role", "role": "alert", "name": ""}, "value": "Enter a license number"},
      {"action": "count", "locator": {"by": "role", "role": "listitem", "name": ""}, "value": "0"}
    ]
  },
  "questions": [],
  "warnings": ["Confirm the page has no other list items."]
}
```

Only the original target URL is used. A draft grants no approval and triggers no browser action. The adapter has no repository, shell or browser tools. Limits are 4,000 requirement characters, 80 total steps, an assertion at the end, up to eight questions and eight warnings, 45 seconds and 128 KiB of provider response. Redirects and automatic retries are disabled. If a draft is rejected, check the endpoint prefix, model JSON support, credentials, expected outcome and step count. Provider errors are intentionally kept out of the browser.

## Blueprint drafts

In the [Blueprint view](blueprint.md#draft-with-ai), **Draft with AI** asks the same configured model for one blueprint. `POST /api/blueprint/draft` requires `consent: true` and a `description`. Studio shows the exact description, the provider origin and the model name first.

The request sends the trimmed description, a fixed instruction and the model identifier. It does not send the open test, the open blueprint, saved workflows, repository contents or files. Before sending, Studio rejects descriptions that contain configured keys, likely credentials, email addresses, any number of 10 or more digits (including one grouped with spaces, dots, parentheses or dashes, such as a card number), redaction markers or full URLs. This is a heuristic, so use synthetic data.

The reply must be a JSON object with only `blueprint`, `questions` and `warnings`. Studio discards the whole reply if it is larger than 128 KiB, contains a likely secret or full URL, has an unknown field such as `approved`, or fails [blueprint validation](blueprint.md#validation). It allows up to eight questions and eight warnings of 512 characters each.

Test drafts, revisions, check ranking and blueprint drafts share one request at a time. A second request returns 409. The 45-second timeout applies, and nothing is retried automatically. A draft grants no approval and gives the model no tools.

## Ranking observed checks

After a passing healthy demo run or comparison, choose **Rank checks with model** to preview the requirement and observed checks. **Send and rank** authorizes one request. Studio verifies the approved plan, token and exact suggestion list locally at `POST /api/rank`. Only the requirement and observed suggestions go into the provider’s user message.

The model returns a JSON object such as `{"indexes":[2,0]}` to show the third check first and the first check second. An empty array omits all checks. If the model returns duplicate or unknown indexes, extra fields or a malformed reply, Studio shows a notice and the original list. Provider failures have the same fallback. Running only the faulty build keeps the last healthy suggestions available for the same approved plan. You can always review the full list offline. Select checks to add, then review and approve the changed draft before export or execution. Ranking leaves the comparison revision available.

## Comparison feedback

After both demo builds pass in one comparison, the editor can request a revision via `POST /api/revise`. Studio checks the approved plan and token against in-memory comparison state and requires fresh consent. The server consumes the revision when it starts the provider request. Local validation failures, a disabled planner, missing consent and a busy planner do not consume an attempt. An error response with `revisionConsumed: true` means the provider request started and another comparison is required. No request is retried automatically. Editing the scenario or requirement still clears approval. The provider receives the usual drafting fields plus a summary that both builds passed. The summary adds the known faulty-build behavior only when the steps establish a blank license submission. The token, report and title stay local. Studio requires at least one appended assertion, rejects new interactions and validates the existing title in place of any model-suggested title. Existing steps stay intact. Check for redundant or contradictory assertions before approving.

## Agent proposals

Studio uses a local mock by default, including when planner credentials or an OpenAI key are present. To use the OpenAI Agents SDK for JavaScript, supply `OPENAI_API_KEY` through the server environment and run `CASEWRIGHT_AGENT_PROVIDER=openai npm start`. Keep the key out of plans and recordings. Restart without `CASEWRIGHT_AGENT_PROVIDER` to restore the mock. These settings are independent of the planner’s `MODEL_*` variables.

Confirm each request before Studio sends data to OpenAI’s Responses API using `gpt-4.1-mini`. API charges may apply. The server allows one turn with no tools, tracing or automatic retries and requests `store: false`. A missing key blocks remote proposals. Refusal, cancellation and invalid output produce no draft. Review and approve a changed draft before export or execution.

### Demo check

Load the sample, delete step 5, approve the shortened plan and choose **Compare both builds**. When both pass, select **Try mock agent** or **Try OpenAI agent** and review the observation before choosing **Request draft**. Only the displayed comparison observation goes into the user message. This uses the comparison’s single revision opportunity, shared with the planner. The only allowed operations are `appendEmptyDriverCheck` and `refuse`. Studio supplies the zero-count assertion from the bundled sample.

### Locator repair

For a missing target, `POST /api/repair` verifies the trace belongs to the approved run and reads the candidates again from that trace. The agent receives only the action and each candidate’s index, locator type and optional role. Names, values and page text stay local. The mock picks index zero. Both providers must return only `choice`, either a zero-based integer within the list or `"refuse"`. Studio validates the proposed plan and checks it for secrets before showing the change for review. The reviewer decides whether to load the draft.

## Agent adapters and self-healing

After an approved run reports **target not found**, choose a **Repair adapter** beside the trace candidates and select **Suggest repair with agent**. Studio checks availability at startup. Restart Studio after changing the server environment.

| Adapter | Setup |
| --- | --- |
| Offline mock | Always available. Picks the first ranked candidate locally. |
| OpenAI | Set `CASEWRIGHT_AGENT_PROVIDER=openai` and `OPENAI_API_KEY`. The SDK ships with Studio. |
| Claude | Install the optional `@anthropic-ai/claude-agent-sdk` package and set `CASEWRIGHT_AGENT_PROVIDER=claude` and `ANTHROPIC_API_KEY`. |
| GitHub Copilot | Install the optional `@github/copilot-sdk` package, set `CASEWRIGHT_AGENT_PROVIDER=copilot` and authenticate with Copilot, for example through `COPILOT_GITHUB_TOKEN`. |

Keep credentials in the server environment. For each remote repair, Studio asks for confirmation before sending the action, candidate indexes, locator types and roles. Locator names, field values, page text, the plan and the trace stay local. The adapter can choose a listed index or refuse.

Studio checks the approval and trace, validates the choice and shows the failed step’s before and after locators. **Dismiss** leaves the plan unchanged. **Load repair as draft** replaces only that locator and clears approval. Review and approve the draft before exporting or running it. Studio never applies a suggestion or reruns the plan automatically.

### Likely app bugs

When a local run points to a [likely app bug](runner.md#app-bug-or-broken-locator), `POST /api/heal` and `POST /api/repair` return HTTP 409 with the explanation. Studio refuses before it checks earlier repairs or creates a provider, so nothing is sent and an approved repair is not reused. The plan and its approval stay unchanged.

The rules use only error counts, step numbers and local history, so they can be wrong. If the locator really changed, edit it yourself and approve the new version. A new run without app errors makes repair available again.

### Rejected and approved repairs

Both repair routes check your earlier decisions before calling a provider. The approval, adapter and consent checks still come first, so a remote adapter needs consent even when Studio can answer locally.

- **Rejected candidates.** Dismissing a repair excludes that candidate for the same start URL and failed locator. Studio removes it from the list the provider receives. Undoing a loaded repair also rejects it, and redoing it makes the candidate available again. When every candidate was rejected, Studio reports **No repair available** without calling a provider.
- **Session only.** Studio keeps the latest 256 rejections in server memory and never saves them. It can record a dismissal for any of the latest 1,024 repair drafts. Restarting Studio clears them.
- **Approved repairs.** Studio reuses a repair you approved earlier for the same start URL and failed locator when exactly one eligible locator remains. That locator must be among the current trace candidates, must not be rejected and must not have failed in its latest recorded result. Otherwise the selected provider is asked as usual, including when local memory cannot be read.

A reused repair makes no network request and appears in **Agent history** with the provider `memory`. It is a new draft, so loading it clears approval and it needs review like any other. Studio never reuses a repair to change an assertion.

The editor also discards a proposal that arrives after the plan, approval or run report has changed. Studio treats that as a rejection, so a candidate you never reviewed can be skipped until you restart Studio.
