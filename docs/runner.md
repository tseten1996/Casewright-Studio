# Run the sample in Chromium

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
3. Run the healthy version, then run the faulty version without changing the plan.

| Build | Alert | Driver rows | Expected test result |
| --- | --- | --- | --- |
| Healthy | Enter a license number | 0 | Pass |
| Faulty | Enter a license number | 1 | Step 5 fails because the test expected zero rows |

The faulty version intentionally inserts a row labeled “Missing license”. A test that only checked the alert would pass on both builds. Keep the count assertion when the requirement says the list must remain empty.

## How the run works

The [server](../src/server.js) checks that the approval token matches the current plan. It provides the loopback origin and allows one run at a time. The [runner](../src/runner.js) accepts only the built-in `/demo` path. Tests for other URLs can be exported for review and execution in your own authorized test environment.

`runDemo(plan, baseURL, faulty = false)` revalidates the [plan](plan.md) through the compiler. It writes the generated TypeScript and a separate Playwright configuration to a unique directory under `.casewright-runs/`. Selecting the faulty build adds the `X-Casewright-Fixture` header to the browser context. The server uses this header to choose the variant on the initial page request.

The runner launches the installed Playwright CLI directly with one headless Chromium worker, zero test retries and a limited environment. Assertions can wait up to two seconds for the page to match. The test timeout is 12 seconds, Playwright's overall limit is 20 seconds, and the parent stops the CLI after 25 seconds.

On a completed run, the UI receives a pass flag, elapsed milliseconds and a short message. A missing browser or invalid setup raises an error. A failed check returns a test failure. The runner includes a step number when Playwright identifies the source line. It reports numerical count mismatches and withholds raw text, source snippets and file paths.

## Local files and data

Use synthetic test data. The temporary spec and JSON report can contain plan values while the test runs. The runner disables screenshots, video and tracing and removes its working directory after success or failure. An abrupt shutdown can leave files in `.casewright-runs/`. After stopping the app and any active tests, you can safely remove that directory.

The runner is designed for the trusted local sample. It provides no sandbox for arbitrary websites or uploaded code. Keep the server on loopback.
