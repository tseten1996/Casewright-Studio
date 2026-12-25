# Contributing to Casewright Studio

A helpful change starts with a small example of what a tester needs to verify. Use a synthetic form, a short recording or a plan that another contributor can reproduce.

## Development setup

Follow the [local setup](README.md#start-locally). Run `npm start` for manual checks. Restart with `npm start` after changing files in `web/` or `src/`.

| Command | What it checks |
| --- | --- |
| `npm run typecheck` | Checks TypeScript and JavaScript with JSDoc without emitting files |
| `npm test` | Node tests, including the recording importer, plan compiler and mocked model adapter |
| `npm run test:e2e` | The browser workflow in Chromium |
| `npm run check` | Typecheck, Node tests and Chromium tests in sequence |

If port 4387 is busy, choose an unused loopback port with `CASEWRIGHT_TEST_PORT=14387 npm run check` in a POSIX shell. The suite starts its own server with an in-memory database and model access disabled.

## TypeScript migration

`npm run build` compiles TypeScript and JavaScript into `dist/build/` for Node.js 22.15 and copies the browser assets and example fixtures. Startup, tests, recording, MCP and desktop packaging build automatically. Edit source files in the checkout. Each build replaces the output directory.

Keep `.js` import paths in TypeScript. The two CommonJS helpers must still emit as `.cjs` (use `.cts` when converting them). The `rootDirs` setting mirrors the desktop package layout, where `desktop/main.js` sits beside the compiled `src/` directory.

## Where to make a change

| Area | Files |
| --- | --- |
| Scenario editor, preview and sample form | `web/` |
| Read-only Studio Dashboard | `dashboard/`, `src/dashboard-api.ts`, `src/connections.ts`, `e2e/dashboard.spec.js`, [Dashboard](docs/dashboard.md) |
| Desktop recorder and TypeScript import | `src/record.ts`, `src/importer.ts` |
| Plan validation and TypeScript generation | `src/plan.ts`, [plan format](docs/plan.md) |
| Optional model requests and response validation | `src/planner.ts`, [model setup](docs/model.md) |
| Local revisions and rollback | `src/projects.ts`, `web/projects.ts`, [project storage](docs/projects.md) |
| Local app execution | `src/local-runner.ts`, `src/local-worker.ts`, `e2e/local.spec.js` |
| Local HTTP API, approval and demo execution | `src/server.ts`, `src/runner.ts` |

Run `CASEWRIGHT_DOCS_SCREENSHOTS=1 npm run test:e2e -- docs-screenshots` to refresh the main Studio screenshot (`docs/studio.png`) and the workflow and Dashboard screenshots in `docs/screenshots/`.

For a new action or assertion, update validation and compilation first. Add coverage for a valid plan and a rejected input. Check the editor, importer, model instructions and documentation for matching changes. If a recording cannot be represented faithfully, report the unsupported line or surface the conversion for review.

## Before opening a pull request

- Keep imports and model output as untrusted data. Preserve review before export and demo execution. Test with synthetic inputs and mock model calls.
- Run `npm run check`. For UI changes, try the sample against both builds. The complete plan should pass on the healthy form and catch the extra row on the faulty form.
- Describe the tester's problem, what changed and how you verified the result. Include a small reproduction for bugs and a sanitized screenshot for visual changes. Mention any checks you could not run.
- Leave credentials, private recordings, browser state and generated run artifacts out of the change.
