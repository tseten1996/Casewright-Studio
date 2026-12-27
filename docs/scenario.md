# Scenario format

A scenario is a versioned JSON envelope that can hold a browser [plan](plan.md) or a typed draft of another kind of check. `src/scenario.ts` validates it. Studio cannot run scenarios of other kinds yet, and there is no screen for them.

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
