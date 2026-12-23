# From local alpha to a supported release

1. **Reviewed regression loop.** Run one approved /demo plan on both builds, distinguish a broken baseline from missed coverage, and propose an extra assertion for review. Keep the example usable offline. An optional model can propose assertions after explicit consent. Never retry, export or approve a revision automatically.
2. **[Local projects](projects.md).** Save explicit snapshots of one scenario per project, including requirements, notes, review status and the latest sanitized outcome. Preview changes and restore without rewriting history. Test restart, stale writers and schema compatibility. Add a migration test for each future schema change.
3. **Project runner.** The [local worker](runner.md#local-application-runs) accepts a single configured loopback app with explicit confirmation, network restrictions, cancellation and a deadline. Test it against disposable fixtures. Require OS-level isolation and independent network policy before considering remote execution.
4. **Agent adapter.** Give a planner only typed proposal and sanitized result operations. The host owns validation, review, exact-version execution and export. Pause for each model request and each revised plan. Test refusal, prompt injection, cancellation, cost limits and trace privacy against mock providers before enabling an SDK.
5. **Release readiness.** Expand recorder fixtures, test supported OS and Node combinations, review the [keyboard and screen-reader audit](accessibility.md), document upgrades and threat boundaries, and publish reproducible release instructions with contributor and security triage procedures.

## SDK decision

The [agent interface](model.md#agent-proposals) accepts one structured proposal from the offline mock or the opt-in OpenAI adapter. Studio also supports [Claude and GitHub Copilot adapters](model.md#agent-adapters-and-self-healing) for locator repair only. They can select a trace candidate or decline to suggest a repair.

Studio validates each proposal, requires human approval of the resulting draft and controls execution. Multi-turn tool runtimes remain out of scope.
