# Contributing to Casewright Studio

A helpful change starts with a small example of what a tester needs to verify. Use a synthetic form, a short recording or a plan that another contributor can reproduce.

## Development setup

Follow the [local setup](README.md#start-locally). Run `npm start` for manual checks. Refresh the browser after changing files in `web/`. Restart the server after changing modules in `src/`.

| Command | What it checks |
| --- | --- |
| `npm run typecheck` | TypeScript checks the existing JavaScript and JSDoc without emitting files |
| `npm test` | Node tests, including the recording importer, plan compiler and mocked model adapter |
| `npm run test:e2e` | The browser workflow in Chromium |
| `npm run check` | Typecheck, Node tests and Chromium tests in sequence |

If port 4387 is busy, choose an unused loopback port with `CASEWRIGHT_TEST_PORT=14387 npm run check` in a POSIX shell. The suite starts its own server with an in-memory database and model access disabled.

## TypeScript migration

Today `npm start` runs the JavaScript directly. TypeScript checks the server, CommonJS helpers, browser modules, desktop scripts, tests and Playwright config. The `rootDirs` setting mirrors the desktop package layout, where `desktop/main.js` sits beside the copied `src/` directory.

Keep Node.js 22.15 support by compiling future TypeScript to JavaScript. With the first conversion, add a build config that extends `tsconfig.json`, enables emit and writes to a separate output directory. Have `npm start` build automatically before launching the compiled server. Tests and desktop packaging should use the same output, including the required static assets. Keep `.js` import paths, serve `/app.js`, `/projects.js` and `/filename.js` as JavaScript, and preserve the two CommonJS helpers as `.cjs` (use `.cts` if converting them).

## Where to make a change

| Area | Files |
| --- | --- |
| Scenario editor, preview and sample form | `web/` |
| Desktop recorder and TypeScript import | `src/record.js`, `src/importer.js` |
| Plan validation and TypeScript generation | `src/plan.js`, [plan format](docs/plan.md) |
| Optional model requests and response validation | `src/planner.js`, [model setup](docs/model.md) |
| Local revisions and rollback | `src/projects.js`, `web/projects.js`, [project storage](docs/projects.md) |
| Local app execution | `src/local-runner.js`, `src/local-worker.js`, `e2e/local.spec.js` |
| Local HTTP API, approval and demo execution | `src/server.js`, `src/runner.js` |

For a new action or assertion, update validation and compilation first. Add coverage for a valid plan and a rejected input. Check the editor, importer, model instructions and documentation for matching changes. If a recording cannot be represented faithfully, report the unsupported line or surface the conversion for review.

## Before opening a pull request

- Keep imports and model output as untrusted data. Preserve review before export and demo execution. Test with synthetic inputs and mock model calls.
- Run `npm run check`. For UI changes, try the sample against both builds. The complete plan should pass on the healthy form and catch the extra row on the faulty form.
- Describe the tester's problem, what changed and how you verified the result. Include a small reproduction for bugs and a sanitized screenshot for visual changes. Mention any checks you could not run.
- Leave credentials, private recordings, browser state and generated run artifacts out of the change.
