# Turn a recording into a reviewed test

Use a disposable test account and synthetic data. Playwright writes the original recording to disk before Studio can mask anything. Avoid recording sign-in, customer records or live transactions.

## Try the bundled example

1. Open the [macOS app](../README.md#open-as-a-macos-app) or start Studio with `npm start`. Save any work you want to keep. Choose **Record actions**, enter `/demo` and click **Start recording**. Keep this tab open.
2. In the browser Playwright opens, leave **License number** empty and click **Add driver**. In the Inspector toolbar, choose the text assertion and select the validation message. Close the recorder.
3. Studio loads the recording as a draft. Review it before approval. To try the review flow without opening the recorder, import [recording.txt](../examples/recording.txt).
4. Check the target, expected message and exact names. Use `/demo` for the bundled runner. Add a count assertion for the role `listitem` with an empty name and expected count `0`. This checks that the rejected driver was never added.
5. Approve the reviewed plan. Try the healthy and faulty builds. Both show the same alert. The count check detects the extra row on the faulty build.
6. Delete raw captures when you finish. Keep only reviewed tests and synthetic fixtures in source control.

Choose **Cancel recording** in Studio to stop Playwright and keep the current plan and its review status. You can start another recording once Studio shows **Not recording**. Partial captures may remain in `~/.casewright/recordings/` for the macOS app or `recordings/` for a terminal launch.

To remove a capture, choose **Record actions** → **Manage raw recordings**. Match the filename to the session ID on a recorded step, choose **Delete**, and confirm permanent deletion. Cancelling keeps the file. Deletion leaves the current plan, approval and saved projects unchanged. Only original Studio recording filenames are listed. Remove renamed copies manually.

For a separate terminal workflow, run the following command and manually import the generated TypeScript file from `recordings/`. Adjust the port to match Studio.

```sh
npm run record -- http://127.0.0.1:4317/demo
```

The command opens the [Playwright test generator](https://playwright.dev/docs/codegen) on the desktop running the command. You can also import the raw action lines printed by [Playwright CLI](https://playwright.dev/agent-cli/commands/codegen). Remove the CLI headings and add a title and starting URL in Studio if missing.

## Replay before recording

Approve the current plan for `/demo` or your configured local application. Under **Other runs and evidence**, choose **Replay to step**, select the first step to leave unexecuted, and confirm the displayed destination. Choosing step 1 opens the starting page without running any actions. Earlier steps can change application data even if you cancel.

Wait for Playwright Inspector to open on the same browser session. If a step fails, Studio identifies it and stops before recording. Record new actions, then close the browser to insert them before the selected step. Studio keeps the existing steps in order and returns the plan to draft for review and approval. Cancel in Studio to leave the plan unchanged. If any line is unsupported, Studio lists the line numbers and inserts nothing. The temporary recording is removed when replay ends.

## Accepted recording format

The importer reads the TypeScript syntax tree without loading imports or running recording code. Supply one test as shown below, or just the awaited lines inside the callback. Comments are ignored.

```ts
import { test, expect } from '@playwright/test';

test('Reject a driver without a license number', async ({ page }) => {
  await page.goto('/demo');
  await page.getByRole('button', { name: 'Add driver', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Enter a license number');
  await expect(page.getByRole('listitem')).toHaveCount(0);
});
```

| Part | Accepted input |
| --- | --- |
| Navigation | One optional initial `page.goto` with an absolute HTTP(S) URL or `/demo`. Review the starting page after query and fragment removal. |
| Container | Optionally scope a target to one role with a literal text filter, as in `page.getByRole('listitem').filter({ hasText: 'Pear' }).getByRole('button', { name: 'Save', exact: true })`. Nested containers, expressions and additional filter options are rejected. |
| Target | Direct `page.getByRole`, `getByLabel`, `getByText` or `getByTestId` with literal strings. Use a role offered in the editor. Named role, text and label lookups use exact matching when exported. Append one optional `.first()` or `.nth(2)` with a zero-based nonnegative integer literal. |
| Actions | `click()`, `click({ button: 'right' })`, `click({ modifiers: ['Shift'] })`, `dblclick()`, `hover()`, `check()`, `uncheck()`, `fill(string)`, `selectOption(string)`, `press(key)`. Keys are Enter, Escape, Tab, Space, ArrowDown and ArrowUp. Shortcuts such as `ControlOrMeta+a` and `Shift+Tab` are also supported. See [plan fields](plan.md#fields). |
| Uploads | `setInputFiles(string)` or an array of up to 80 literal filenames. Studio keeps only the editable count. Approved runs and exports use synthetic text files created in memory. Zero clears the selection. Review tests that depend on file type, name or contents. |
| Page URL | `await expect(page).toHaveURL('/orders');` accepts a literal [page path](plan.md#page-url-check). The importer rejects predicates, including the predicate Studio exports for pathname matching. |
| Checks | `toBeVisible()`, `toBeHidden()`, `toBeChecked()`, `not.toBeChecked()`, `toBeEmpty()`, `toHaveText(string)`, `toHaveValue(string)`, `toHaveCount(integer)`, `not.toHaveText(string)`, `not.toHaveValue(string)`, `not.toHaveCount(integer)`. Studio converts `toContainText` to a full text check and warns you to review the expected string. |
| Review notes | `toMatchAriaSnapshot` with a literal string produces a note identifying its source location. Studio discards the snapshot. Add an equivalent check before approval. Each note counts toward the step limit. |
| Frames and popups | Studio marks steps inside `frameLocator(...)` or `locator(...).contentFrame()`, popup waits and actions on the resulting popup as review notes. It omits these operations from export. The main-page click that opens a popup stays editable. Each note counts toward the step limit. See the [sample recording](../examples/recorder-frames-popups.txt). |
| Limits | Up to 80 steps, a 160-character title and 512 characters per retained string. The importer caps source at 200,000 characters. The server also limits the JSON request to 256 KiB. |

An action-only recording is a draft. Add an assertion after the last action before approval. Avoid inferring the expected outcome from a recording that might demonstrate a bug.

## When import stops

Studio lists unsupported statements by line number in source order, with one explanation per affected line. It rejects the entire recording without running it or creating a partial draft. Fix the listed lines and import again. Split multiple tests into separate recordings. For other locator chains, CSS, XPath, regular expressions, dynamic inputs, negative assertions other than `not.toBeChecked()`, custom helpers or unsupported options, implement the behavior in your project or use a supported equivalent that preserves the requirement. Removing a check to make import succeed can hide a regression.

URLs with credentials or recognized sensitive path segments are rejected. Studio replaces likely sensitive fill and value-check inputs with `[REDACTED]`. Replace each marker with synthetic data before approval unless you intend to run with the literal placeholder. Studio skips trace capture when a marker remains. This heuristic can miss sensitive text in names, paths, titles or unusual fields. Inspect the entire recording before import and review all data again before using a model.

## Recording details

Each recorded step shows its original operation, target, environment and session ID. The in-app session ID matches the UUID in the capture filename. Pasted code and file imports have no verified browser ID, so Studio assigns a new UUID per import. The environment is `/demo` or the starting HTTP(S) origin. It reads `unknown` when the recording omits navigation and has no supplied start, or when the host looks sensitive.

Within a session, identical locators share a target number. For example, a fill and a value check on the same field might both show `label #1`. The number stays with the original target after edits, moves and deletions. It does not indicate the step's position.

Saved steps carry these details in `provenance` as `sessionId`, `environment`, `action`, `target` and `targetId`. This metadata excludes locator names, input and assertion values, URL paths outside the bundled demo, and raw source. Studio leaves it out of model prompts and generated TypeScript. Treat it as untrusted review information. It grants no approval.
