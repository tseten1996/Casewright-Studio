# Casewright Studio screenshot tour

Follow the bundled driver form through [setup](#start-a-test), [agent proposals](#review-agent-proposals), [review and export](#review-and-export), [review findings](#resolve-review-findings), [test runs](#run-the-test), [repeat runs](#evaluate-repeat-runs), [proof sharing](#share-proof) and [saved work](#revisit-saved-work). All examples use synthetic data. The project, knowledge base and local-run images show the earlier light theme.

See the [full workflow](workflow.md) for the Approval Inbox, repeat-run evaluation, locator repair and Proof Packs.

## Start a test

Choose one of these four starting points. Save any changes you want to keep before replacing a scenario.

### Load example

![Scenario and five steps for rejecting a blank license](screenshots/example.png)

**Load example** restores the sample test. It clicks **Add driver** with a blank license, checks the alert and verifies that the list stays empty.

### Record actions

![Playwright recording dialog with the sample URL selected](screenshots/record.png)

**Record actions** opens the recorder setup. Start at `/demo`, perform the actions in Playwright and close its window to load a draft. [Recording guide](recording.md)

### Import

![Import dialog with recording.txt selected](screenshots/import.png)

**Import** accepts a file such as the [bundled recording](../examples/recording.txt) or pasted TypeScript or JSON. Review the imported draft for missing steps and assertions.

### New test

![Driver scenario with a requirement and zero steps](screenshots/new-test.png)

**New test** clears the scenario. Enter a name and start URL, describe the expected result and choose **Add step**.

### Review agent proposals

![Approval inbox with two pending MCP proposals and Open as draft and Discard buttons](screenshots/inbox.png)

**Open as draft** lets you inspect an agent proposal before deciding whether to approve it.

## Review and export

![Step 5 set to Has count with role listitem and value 0](screenshots/edit.png)

**Edit a step.** Select step 5 to change its assertion. A count of zero catches a form that shows the right error but still adds a driver.

![Approval dialog with the review checkbox unchecked](screenshots/approval.png)

**Approve test** asks you to confirm that you reviewed the steps, expected results and open questions. Approval is required before export or execution. Editing the plan resets it.

![Approved Playwright preview with Save to folder and Export test controls](screenshots/export.png)

**Export test** downloads the approved TypeScript spec. **Save to folder** lets you review the destination before writing the file.

### Resolve review findings

![Missing assertion blocker with Waive checked and Demo smoke test entered as the reason](screenshots/drift-lint.png)

A waiver explains why this version can omit an assertion, but a human still needs to review and approve it.

![Baseline and proposed steps with the removed count assertion marked Weakened and sign-off unchecked](screenshots/weakened.png)

Sign off only if you accept that the test will no longer check whether the driver list stays empty.

## Run the test

### Compare the demo builds

![Healthy build passed and faulty build failed at step 5](screenshots/demo.png)

**Compare both builds** runs the same test twice. The faulty build leaves one list item where step 5 expects zero.

### Run a local app

![Local run confirmation showing the exact loopback URL](screenshots/local-confirm.png)

After [configuring a disposable local app](runner.md#local-application-runs), set its URL and approve the updated plan. **Run local app** asks you to confirm the destination because the test can change data.

![Passing Chromium run with a successful GET request to /demo](screenshots/local.png)

**Test runs** shows the result and local requests. Here a separate loopback server served the sample form and all steps passed.

### Evaluate repeat runs

![Three healthy demo attempts with three passes, pass@k yes and Flaky no](screenshots/eval.png)

At k = 3, **pass@k** confirms at least one pass and **Flaky** shows whether the attempts disagreed.

## Share proof

![Proof Pack with a flagged screenshot, an unchecked review box and Copy PR summary disabled](screenshots/proof.png)

Inspect every flagged screenshot for sensitive content before checking **I reviewed every flagged screenshot** to enable **Copy PR summary**.

## Review trends in the Dashboard

Approve the test and run **Evaluate** with **Attempts (k)** above 1. Open [**Dashboard**](dashboard.md) in the Studio header to review results in a separate, read-only window.

![Evals for the blank license number plan showing pass@k, flaky rate and timeout counts across five evaluations](screenshots/dashboard-evals.png)

In **Evals**, select a plan. Here, four of five evaluations met **Pass@k**, but two were flaky. The failure bars show that every failed attempt timed out.

![Activity showing daily runs, a timeout, Agent Repair decisions and recent Proof Pack verdicts](screenshots/dashboard-activity.png)

Open **Activity** to compare runs per day, review Agent Repairs and check recent Proof Pack verdicts.

Choose **Back to Studio** for a fresh Studio view, or switch to the original window to continue with your unsaved changes.

## Revisit saved work

![Local projects dialog previewing the first draft revision](screenshots/projects.png)

**Save revision** keeps a project snapshot. In **Projects**, select a revision to preview it before opening it as a draft.

![New knowledge base entry with a workflow summary](screenshots/save-workflow.png)

**Save to knowledge base** stores an approved workflow. Choose a new entry or an existing workflow and review the optional summary before saving.

![Saved workflows sidebar showing a draft project and an approved knowledge base entry](screenshots/workflows.png)

**Saved workflows** lists the latest project revisions and knowledge base versions. Select a row to inspect its history without replacing your current plan.

![Knowledge base version with steps, expected outcome and spec download](screenshots/knowledge.png)

**Knowledge base** lets you inspect an approved version and download its original spec. **Open as draft** loads a copy for editing and resets approval.
