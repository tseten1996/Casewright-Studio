# From local alpha to a supported release

1. **Reviewed regression loop (this branch).** Run one approved /demo plan on both builds, distinguish a broken baseline from missed coverage, and propose an extra assertion for review. Keep the example usable offline. An optional model can propose assertions after explicit consent. Never retry, export or approve a revision automatically.
2. **Reusable sessions.** Track requirement, versioned plans, review decisions and sanitized outcomes locally. Show a diff, support rollback and deletion, invalidate approvals on edits and reopen, and add migration tests. Keep credentials and raw browser reports out of history.
3. **Project runner.** Start with disposable local fixtures. Require explicit target selection, isolated workers, enforced network and redirect limits, timeouts and cancellation before supporting project targets. Keep arbitrary imports data-only. Test isolation and failure recovery in CI.
4. **Agent adapter.** Give a planner only typed proposal and sanitized result operations. The host owns validation, review, exact-version execution and export. Pause for each model request and each revised plan. Test refusal, prompt injection, cancellation, cost limits and trace privacy against mock providers before enabling an SDK.
5. **Release readiness.** Expand recorder fixtures, test supported OS and Node combinations, audit keyboard and screen-reader flows, document upgrades and threat boundaries, and publish reproducible release instructions with contributor and security triage procedures.

## SDK decision

Use a small host-controlled loop now. One structured completion can extend a plan. A general tool runtime would add permissions and session state without helping this bounded task. Keep the OpenAI-compatible transport replaceable and the default path offline.

The [OpenAI Agents JS SDK](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/) is the first candidate for multi-turn work because tool interruptions can resume from run state. An SDK decision must never substitute for Studio approval. [Copilot SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk/troubleshooting/compatibility) has permission handlers and CLI compatibility considerations. [Claude Agent SDK](https://platform.claude.com/cookbook/claude-agent-sdk-04-migrating-from-openai-agents-sdk) brings a coding runtime with file and shell tools. Neither capability is needed to propose JSON assertions. Reassess when workflows need multiple tools. This comparison is based on documentation, without live SDK or paid API tests.
