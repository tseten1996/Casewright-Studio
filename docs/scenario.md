# Scenario format

A scenario is a versioned JSON envelope that can hold a browser [plan](plan.md) or a typed draft of another kind of check. `src/scenario.ts` validates it. Studio has no screen for scenarios yet, and only the browser kind has a [runner](#running-a-scenario).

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

Add `"blueprint": { "digest": "..." }` to link the scenario to one exact version of a [blueprint](blueprint.md). The value is that version's 64-character lowercase digest. Studio checks its form, not whether the blueprint exists.

## Validation and approval

Every field is required except `blueprint`. Unknown kinds, versions and fields are rejected, and so are likely secrets and personal data. Outside browser plans, titles are limited to 160 characters and other text to 4,000. In every kind, including browser plans, the URL follows the plan rules and its path cannot contain a sensitive segment such as `token`, `auth` or `reset`. Studio checks the URL for secrets both as written and percent-decoded.

The scenario digest is a SHA-256 hash of the validated envelope. Key order does not affect it. Any change to the content, kind or blueprint link changes it, so an approval recorded for the old digest no longer applies. A scenario cannot contain its own approval, because anyone can compute a digest. The code that holds the approval passes the approved digest to `validateScenario`, which rejects a mismatch.

## Running a scenario

`runScenario` in `src/scenario-runner.ts` is the shared entry point for every kind. It has no server route or MCP tool yet. Each kind has one `ScenarioRunner` in a `RunnerRegistry`.

Pass the digest from the stored human approval as `approvedDigest`. Never compute it from the scenario being run. A missing digest throws `ApprovalRequiredError` and a different one throws `StaleApprovalError`, both before the runner starts. The caller still confirms a local application run, as described in the [runner guide](runner.md#local-application-runs).

- **Stopping:** the runner receives an `AbortSignal` that fires on cancellation or at the deadline. The default deadline is two minutes and the maximum is two hours. A runner that has not stopped after three more seconds is abandoned, and the message says so. It may still be working. A result that arrives after the deadline counts as timed out.
- **Result:** `verdict` is `passed`, `failed` or `cancelled`. A failed result can have the cause `timed out` or `runner error`. A stopped run never passes, but it keeps the evidence that the runner returned.
- **Scrubbing:** messages and evidence are scrubbed before the result is returned or saved. Configured keys and extra `secrets` of any length are replaced everywhere, including in evidence keys. So are values that a browser plan types, except that values under four characters are replaced only as whole words in text. The whole value of a sensitive field such as `password` is hidden, including nested data. Detection is heuristic, so use synthetic data.
- **Proof:** pass `proofs` to save `verdict.json` and `scrub-report.json` as a [Proof Pack](runner.md#pr-proof-packs). It has no `summary.md` or trace, and counts toward the ten packs that Studio keeps.

`browserRunner` runs `/demo` plans in the healthy demo and other plans on the configured local application. It refuses screenshot steps, which need a reviewed baseline, and data rows in the demo. Each demo runs in a separate process group, which is killed on cancellation or at the deadline. A trace still being saved at that point is discarded, for demo and local runs alike.

## Assertions

`evaluateAssertions(payload, assertions)` in `src/assertions.ts` checks any JSON payload, whichever runner produced it. It takes up to 100 assertions and calls no model. The runners do not call it yet, and assertions are not part of the scenario envelope or its digest. A caller that stores them must bind them to the approval itself.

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
