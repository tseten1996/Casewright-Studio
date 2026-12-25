# Test plan format

One plan describes one Playwright test. It starts at a URL and runs an ordered list of interactions and assertions. The tester supplies the business rule. A recording can supply actions and candidate targets, but the current behavior may be wrong.

## Drift lint and approval

After import, a toast counts findings by severity. Choose **Approve test** to review the plan by step. The server also checks the generated Playwright spec by line when you submit.

| Severity | Plan rules | Generated spec rules |
| --- | --- | --- |
| Blocker | No assertion (`plan/no-assertion`) or an empty expected value | Missing or tautological assertions, fixed delays, focused or skipped tests, or code that cannot be parsed |
| Warning | Hardcoded data, checking the value just entered, only negative assertions, or positional locators | CSS chains, index-based selectors, XPath, or hardcoded fill data |
| Info | Locators that depend on visible text | None |

Warnings and info allow approval. For each blocker, fix the draft or check **Waive** and explain why the exception is acceptable in 10–500 characters after trimming whitespace. Keep secrets out of reasons. For example, a navigation smoke test might intentionally check only that the page opens. A waiver does not add an assertion or override plan validation.

Check the review box and choose **Approve version**. If the server reports unresolved blockers, Studio replaces the checklist and requires a fresh review. Export and execution require the server’s approval token. Waivers apply only to that version and are never saved in the project. Editing the plan resets approval.

### Comparing drafts with the last approval

Studio keeps the last approved version as a baseline in the current tab. Edits and inbox drafts keep that baseline until you approve a replacement. **New**, **Import** and opening another project clear it.

If Studio restarts or evicts the approval from memory, the tab warns that the baseline expired. You can keep your edits and review the full plan without a comparison. Studio asks before loading an inbox draft without the expired baseline. Your next approval establishes a new baseline.

With a baseline, **Open as draft** in the Approval Inbox shows **Baseline** and **Proposed** side by side. Cancel to keep the editor unchanged, or choose **Load draft** to review and edit the proposal. Without a baseline, the usual draft flow applies.

**Approve test** compares the current draft again. A renamed button can show **Changed step** without requiring extra consent. Review each **Weakened** row. The review checkbox explicitly states how many weakened or removed assertions you accept. **Approve version** stays disabled until you check it and resolve any lint blockers. The server verifies that sign-off matches this comparison before allowing export or execution.

## Example

A blank license number should show a validation message and leave the driver list empty. Both versions of the sample form display the same message. Only the faulty version adds a row.

```json
{
  "title": "Reject a blank license number",
  "url": "/demo",
  "steps": [
    {"action":"click","locator":{"by":"role","role":"button","name":"Add driver"}},
    {"action":"visible","locator":{"by":"role","role":"alert","name":""}},
    {"action":"text","locator":{"by":"role","role":"alert","name":""},"value":"Enter a license number"},
    {"action":"visible","locator":{"by":"role","role":"list","name":"Drivers"}},
    {"action":"count","locator":{"by":"role","role":"listitem","name":""},"value":"0"}
  ]
}
```

The [sample plan](../examples/sample.json) checks that the list exists before it counts items. A missing list could otherwise look like an empty list. This fixture contains just one list and updates synchronously. On a real page with multiple lists, a page-wide item count would be ambiguous. An asynchronous save also needs a reliable completion signal. Review those cases before using the generated test.

## Saving a workspace

**Save plan** downloads the validated plan alongside the original requirement and review notes in a JSON object with four keys. The `format` is `casewright/v1`, `plan` contains the object above, and `requirement` and `notes` are strings. Treat saved files as sensitive. **Import** accepts either this format or the plain plan. Both reopen as a draft. Approval tokens are never saved. The TypeScript generator only receives the inner plan.

## Fields

| Field | Constraint |
| --- | --- |
| `title` | Nonblank string, at most 160 characters. Validation trims surrounding whitespace. |
| `url` | The built-in `/demo` or an absolute HTTP or HTTPS URL. Credentials, queries and fragments are rejected. |
| `loginStatePath` | Optional relative path such as `playwright/.auth/reviewer.json` (160 characters maximum). Use one filename directly under `playwright/.auth/` with ASCII letters, digits, underscores, hyphens and single dots between parts. |
| `steps` | Array of 1–80 steps. End with an assertion, including when checking a page immediately after navigation. |
| `steps[].action` | One operation from the table below, a [screenshot comparison](#screenshot-comparisons), an [accessibility scan](#accessibility-scans), a [page URL check](#page-url-check) or a [request check](#request-checks). |
| `steps[].provenance` | Optional recording metadata. Studio preserves the original session, environment, operation and target when editing a recorded step. See [recording details](recording.md#recording-details). |
| `steps[].method`, `steps[].path` | Request checks require both. Page URL checks require only `path`. |
| `steps[].status` | Required for `request` only. |
| `steps[].locator` | One supported locator except for page URL and request checks. Optional for accessibility scans and screenshot comparisons. |
| `steps[].locator.container` | Optional. Choose **Inside** in the editor and enter nonblank text, for example `{"role":"listitem","hasText":"Pear"}`. Playwright searches descendants of matching containers. Text matching uses a case-insensitive substring, including child text. Choose text that identifies the intended row. |
| `steps[].locator.position` | Optional. Use `"first"` for `.first()` or a zero-based nonnegative safe integer for `.nth(index)`. For example, `2` selects the third match after any container filter. |
| `steps[].value` | A string only when specified below. Omit the field for operations that take no value. |

Strings have a default limit of 512 UTF-16 code units. The shorter title limit applies before trimming. Extra fields, including approval status, are rejected. Studio previews and runs `[REDACTED]` in titles, locator names and text values literally and skips trace capture. Replace markers with synthetic data before saving a project or using model planning. Never put actual secrets or personal information in any field, including the URL path. Generated tests contain literal strings.

## Operations

| Action | Value | Playwright method |
| --- | --- | --- |
| `click` | Omit | `click()` |
| `dblclick` | Omit | `dblclick()` |
| `hover` | Omit | `hover()` |
| `fill` | Input text, possibly empty | `fill(value)` |
| `press` | `Enter`, `Escape`, `Tab`, `Space`, `ArrowDown` or `ArrowUp`. For shortcuts, prefix a listed key, ASCII letter or digit with one or more distinct modifiers (`Alt`, `Control`, `ControlOrMeta`, `Meta`, `Shift`) joined by `+`, as in `ControlOrMeta+a`. | `press(value)` |
| `check` | Omit | `check()` |
| `uncheck` | Omit | `uncheck()` |
| `selectOption` | One nonblank option value or label | `selectOption(value)` |
| `visible` | Omit | `toBeVisible()` |
| `hidden` | Omit | `toBeHidden()` passes if the element is hidden or absent. |
| `text` | Nonblank expected text | `toHaveText(value)` |
| `value` | Expected form control value, possibly empty | `toHaveValue(value)` |
| `count` | Decimal digits such as `"0"` within the JavaScript safe integer range | `toHaveCount(number)` |
| `notText` | Nonblank text to exclude | `not.toHaveText(value)` |
| `notValue` | Form control value to exclude, possibly empty | `not.toHaveValue(value)` |
| `notCount` | Count to exclude, same format as `count` | `not.toHaveCount(number)` |
| `accessibility` | Omit | Axe scan with zero violations |
| `unchecked` | Omit | `not.toBeChecked()` |
| `empty` | Omit | `toBeEmpty()` |
| `checked` | Omit | `toBeChecked()` |

The operations from `visible` through `checked` are retrying Playwright assertions. Text comparisons follow Playwright's whitespace normalization. Include a separate visibility assertion when visibility matters. Counts are canonicalized, so `"003"` becomes `"3"` in the plan and the number `3` in the generated code.

## Page URL check

Choose **Page URL path equals** after an interaction to check where the browser arrived.

```json
{"action":"url","path":"/orders"}
```

Studio exports `await expect(page).toHaveURL(url => url.pathname === "/orders");`. Playwright retries until the pathname matches exactly, including case and trailing slashes. The actual origin, query and fragment do not affect this assertion. Enter a plain path starting with a single slash. Omit credentials, sensitive segments, escapes, dot segments, queries and fragments.

## Request checks

Choose **Request status** immediately after the action that sends the request. For example, after clicking Save, add this assertion.

```json
{"action":"request","method":"POST","path":"/api/items","status":201}
```

Choose **Request not sent** after an action that should stay in the browser, such as submitting an invalid form. Omit the status field.

```json
{"action":"noRequest","method":"POST","path":"/api/items"}
```

Both checks start watching before the preceding step. Consecutive request checks share that trigger. Checks at the start watch navigation. Only the plan’s origin, method and exact pathname count. Query strings on actual requests are ignored. Background requests can match too, so choose a distinctive endpoint.

- **Request status** checks the response status of the first matching request within four seconds.
- **Request not sent** fails if a matching request starts during the trigger, even if no response arrives. It keeps listening through one browser round trip after the trigger resolves so pending request events can arrive. Requests observed during that round trip also count. Later requests fall outside this check.

Use GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS. For **Request status**, enter an integer from 100 to 599. Use a plain path beginning with one slash, with ASCII letters, digits, slashes, dots, underscores, hyphens or tildes. Omit credentials, sensitive segments, dot segments, escapes, queries and fragments. The local runner still blocks redirects. To reopen these checks, import the JSON plan. The recording importer does not support generated request checks.

## Locators

| JSON | Behavior |
| --- | --- |
| `{"by":"role","role":"button","name":"Save"}` | Match the role and exact accessible name. |
| `{"by":"role","role":"alert","name":""}` | Match by role alone. An empty name omits the name filter. |
| `{"by":"label","name":"License number"}` | Match the exact label. |
| `{"by":"text","name":"Saved"}` | Match exact text after Playwright normalizes whitespace. |
| `{"by":"testId","name":"save-button"}` | Match the test ID in the target project's configured attribute. |

Supported roles are `button`, `link`, `textbox`, `combobox`, `heading`, `alert`, `status`, `checkbox`, `radio`, `option`, `tab`, `menuitem`, `list`, `listitem`, `spinbutton`, `switch`, `dialog`, `row`, `cell`, `region`, `paragraph` and `searchbox`.

Choose a unique target for single-element operations. The compiler cannot determine which elements exist on the target page. It supports no CSS or XPath selectors, regular expressions, nested containers, custom JavaScript or arbitrary Playwright calls.

## Library interface

From [src/plan.ts](../src/plan.ts), `validateUrl`, `validateStep` and `validatePlan` return validated data or throw an error. `roles` is a frozen array. `compilePlan(plan)` revalidates its input and returns TypeScript source for `@playwright/test`. The same validated plan produces the same source. These functions perform no network requests or test execution.

`compilePlanWithLines(plan)` takes the same arguments and returns `{ code, stepLines }`. `code` is exactly the string that `compilePlan` returns. `/api/preview` and `/api/approve` return both fields.

`stepLines[i]` lists the 1-based lines of `code` that belong to zero-based step `i`, in ascending order without duplicates. Every step has at least one line:

- An accessibility scan of one element includes every line of its block.
- `request` and `noRequest` include their setup before the trigger and their final assertion. `noRequest` also includes its `page.off` line.
- Data rows add their lines from each generated test to the same step entry.

The map leaves out imports, `test.use`, test wrappers, blank lines, the initial navigation, the shared root `waitFor` line and the demo runner's observation code. It is display data. Studio does not save it with projects or include it in the approval hash.

The application controls approval independently. The demo runner supplies Playwright's `baseURL` for `/demo`. The [local app runner](runner.md#local-application-runs) accepts absolute URLs on one configured loopback origin. Other destinations are for export. Validate the destination and test data before running an exported spec in an authorized test environment. Plan validation checks syntax and supported operations. It cannot verify the business requirement, prevent every sensitive input, or prove that the page has reached its final state.

## Screenshot comparisons

Choose **Compare screenshot** and enter a unique **Snapshot name**. **Whole page** uses the page's current viewport. For **One element and its contents**, choose a locator that resolves to one element.

```json
{"action":"screenshot","value":"checkout.png"}
```

```json
{"action":"screenshot","value":"summary_1.png","locator":{"by":"testId","name":"summary"}}
```

The plan stores only the filename in `value`. Start with an ASCII letter or digit, use only ASCII letters, digits, hyphens and underscores in the stem, and end with `.png`. The limit is 100 characters including the extension. Paths and reserved device names are rejected.

Snapshot names must be unique across page and element checks in a plan, ignoring case. For data rows, the export prefixes each filename with the row number. For example, `checkout.png` becomes `row-1-checkout.png` and `row-2-checkout.png`. Review affected baselines after inserting, deleting or reordering rows.

Approve the plan and run the healthy demo or your configured local app. Studio waits for two identical captures at least half a second apart, up to four seconds. If content loads later, add an assertion for the expected text or visible element before the screenshot. Studio stops at the first missing baseline. A mismatch fails its row and later rows still run. Each batch includes images for up to four differences to limit memory use. Resolve earlier differences and run again to review more. Faulty runs require confirmed baselines for all screenshot steps. Inspect the captured image, then choose **Save baseline** or **Cancel**. Only the latest pending capture is available for review. A cancelled review saves nothing. Run again to check for an exact PNG match or a difference and to reach any remaining screenshot steps. A difference fails the run. Compare the baseline and new image side by side. Pink pixels mark changes in the difference view. Choose **Cancel** to keep the baseline, or **Replace baseline…** and **Confirm replacement** to use the new image. The failed run stays in history. Run again to verify the change.

Studio stores confirmed images in its private local database (by default `~/.casewright/projects.sqlite`). Each exact plan, browser, screen size and data row has separate baselines. Identical plans share them. Under **Other runs and evidence**, choose **Delete local baselines** to clear the approved plan's images. Deleting a project clears baselines for every readable saved revision. To remove images from unsaved edits or damaged revisions, open **Projects** and choose **Delete all local baselines**. This also clears every other plan’s baselines.

Exported Playwright tests use their own `toHaveScreenshot()` baselines. Studio never exports or commits the local images. Keep the operating system, fonts and browser consistent between runs.

Use synthetic data only. Keep baselines and failure images local. Ignore `*-snapshots/` and `test-results/` in the receiving project and never commit screenshots.

## Accessibility scans

Choose **Accessibility scan** after the page reaches the state you want to review. Use **Whole page** or select **One element and its contents** and enter a supported locator.

```json
{"action":"accessibility"}
```

```json
{"action":"accessibility","locator":{"by":"role","role":"dialog","name":"Checkout"}}
```

A scoped scan requires a single match outside shadow roots. Playwright can locate elements inside open shadow roots, but the CSS selector used to scope axe cannot reach them. Choose **Whole page** or scope the scan to the shadow host instead. The test temporarily marks that element with a random data attribute for axe and removes it after scanning. The assertion fails if axe reports any violations. Passing automated checks still leaves accessibility questions for manual review.

After you approve the plan and confirm a local run, Studio stops at the first failing scan. The report lists each violated axe rule, its impact and the number of affected elements. The scan uses the local runner’s existing origin restrictions.

Install `@axe-core/playwright` in the receiving Playwright project with `npm install --save-dev @axe-core/playwright`. The recording importer reports unsupported axe statements by line number. Add the scan manually after importing the other steps.
