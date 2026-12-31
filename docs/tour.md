# Casewright Studio screenshot tour

The Playwright workflow is the verification half of the [local workbench](roadmap.md). Follow the bundled driver form through [setup](#start-a-test), [agent proposals](#review-agent-proposals), [review and export](#review-and-export), [review findings](#resolve-review-findings), [test runs](#run-the-test), [repeat runs](#evaluate-repeat-runs), [proof sharing](#share-proof) and [saved work](#revisit-saved-work). Then [map an agentic application](#map-an-agentic-application) and check its generated contracts. All examples use synthetic data. The images show Dark IDE, the default theme. **Light theme** in the bar switches to Crisp Daylight.

See the [full workflow](workflow.md) for the Approval Inbox, repeat-run evaluation, locator repair and Proof Packs.

## Find your way around

![Studio with step 5 selected in Test steps and line 9 highlighted in the Playwright preview, while the Human approval gate still requires review](studio.png)

The sidebar opens the inbox, agent history, **Blueprint** and saved work. In a window narrower than 800px it starts as a row of icons. Choose **Sidebar** to open it. **Scenario** and **Test steps** sit beside the **Playwright preview**. The **Human approval gate** and **Test runs** follow the code. Select a step to highlight the code it generates.

## Start a test

Choose one of these four starting points. Save any changes you want to keep before replacing a scenario.

### Load example

![Scenario and five steps for rejecting a blank license, each with its line in the spec](screenshots/example.png)

**Load example** restores the sample test. It clicks **Add driver** with a blank license, checks the alert and verifies that the list stays empty.

### Record actions

![Playwright recording dialog with the sample URL selected](screenshots/record.png)

**Record actions** opens the recorder setup. Start at `/demo`, perform the actions in Playwright and close its window to load a draft. [Recording guide](recording.md)

### Import

![Import dialog with recording.txt selected](screenshots/import.png)

**Import** accepts a file such as the [bundled recording](../examples/recording.txt) or pasted TypeScript or JSON. Review the imported draft for missing steps and assertions.

### New test

![New scenario with the start URL and requirement filled in and zero steps](screenshots/new-test.png)

**New test** clears the scenario and opens **Start URL, login and requirement**. Enter a name and start URL, describe the expected result and choose **Add step**.

### Review agent proposals

![Approval inbox with two pending MCP proposals and Open as draft and Discard buttons](screenshots/inbox.png)

Open **Approval inbox** in the sidebar. **Open as draft** lets you inspect an agent proposal before deciding whether to approve it.

## Review and export

Review the steps and code, choose **Approve test**, then export or run. Editing the plan requires approval again.

![Step 5 set to Has count with role listitem and value 0](screenshots/edit.png)

**Edit a step.** Choose the description of step 5 to change its assertion. A count of zero catches a form that shows the right error but still adds a driver.

![Approval dialog with the review checkbox unchecked](screenshots/approval.png)

**Approve test** in the **Human approval gate** asks you to confirm that you reviewed the steps, expected results and open questions. Check the box and choose **Approve version**.

![Approved code above the Human approval gate, which now offers Save to folder, Save to knowledge base and Export test](screenshots/export.png)

After approval, the gate shows the export controls. **Export test** downloads the approved TypeScript spec. **Save to folder** lets you review the destination before writing the file.

### Resolve review findings

![Missing assertion blocker with Waive checked and Demo smoke test entered as the reason](screenshots/drift-lint.png)

A waiver explains why this version can omit an assertion, but a human still needs to review and approve it.

![Baseline and proposed steps with the removed count assertion marked Weakened and sign-off unchecked](screenshots/weakened.png)

Sign off only if you accept that the test will no longer check whether the driver list stays empty.

## Run the test

**Test runs** sits below the approval gate. Its run buttons stay disabled until you approve the test.

### Compare the demo builds

![Healthy build passed and faulty build failed at step 5](screenshots/demo.png)

**Compare both builds** runs the same test twice. The faulty build leaves one list item where step 5 expects zero.

### Run a local app

![Local run confirmation showing the exact loopback URL](screenshots/local-confirm.png)

After [configuring a disposable local app](runner.md#local-application-runs), set its URL and approve the updated plan. **Run local app** under **Test runs** asks you to confirm the destination because the test can change data.

![Test runs for a local app, with a passing Chromium result and a successful GET request to /demo](screenshots/local.png)

**Test runs** shows the result and local requests. Here a separate loopback server served the sample form and all steps passed.

### Evaluate repeat runs

![Three healthy demo attempts with three passes, pass@k yes and Flaky no](screenshots/eval.png)

Open **Other runs and evidence**, set **Attempts (k)** and **Evaluation target**, then choose **Evaluate**. At k = 3, **pass@k** confirms at least one pass and **Flaky** shows whether the attempts disagreed.

## Share proof

Open **Other runs and evidence**, choose **Request proof**, then **Run proof**.

![Proof Pack with a flagged screenshot, an unchecked review box and Copy PR summary disabled](screenshots/proof.png)

Inspect every flagged screenshot for sensitive content before checking **I reviewed every flagged screenshot** to enable **Copy PR summary**.

## Review trends in the Dashboard

Approve the test, open **Other runs and evidence** and run **Evaluate** with **Attempts (k)** above 1. Open [**Dashboard**](dashboard.md) in the bar to review results in a separate, read-only window. It opens on **Evals**, followed by **Activity**, **Runs**, **Coverage** and **Connections**.

![Evals verdict “Some evaluations missed pass@k” for the blank license number plan, with 80% pass@k, 40% flaky rate and four timeouts across five evaluations](screenshots/dashboard-evals.png)

In **Evals**, select a plan and read the verdict first. Here, four of five evaluations met **Pass@k**, but two were flaky. The failure bars show that every failed attempt timed out.

![Activity showing three added and one discarded Agent Repair, and one passed and one cancelled Proof Pack](screenshots/dashboard-activity.png)

Open **Activity** to review Agent Repairs and recent Proof Pack verdicts. Open **Runs** for execution history, including daily runs and the top failure causes.

![Coverage at 50%, with the blank license requirement verified and the 10 driver limit unverified: no scenario, with negative and boundary cases not found](screenshots/dashboard-coverage.png)

Open **Coverage** to see which saved requirements lack a current passing scenario. Treat **Cases not found** and graph links as prompts for review, not proof.

Choose **Workspace** for a fresh Studio view, or switch to the original window to continue with your unsaved changes.

## Revisit saved work

![Local projects dialog previewing the first draft revision](screenshots/projects.png)

**Save revision** in the bar keeps a project snapshot. Open **Projects** in the sidebar and select a revision to preview it before opening it as a draft.

![New knowledge base entry with a workflow summary](screenshots/save-workflow.png)

**Save to knowledge base** in the approval gate stores an approved workflow. Choose a new entry or an existing workflow and review the optional summary before saving.

![Saved workflows sidebar showing a draft project and an approved knowledge base entry](screenshots/workflows.png)

**Saved workflows** lists the latest project revisions and knowledge base versions. Select a row to inspect its history without replacing your current plan.

![Knowledge base version with steps, expected outcome and spec download](screenshots/knowledge.png)

**Knowledge base** lets you inspect an approved version and download its original spec. **Open as draft** loads a copy for editing and resets approval.

## Map an agentic application

Choose **Blueprint** in the sidebar, then **Load example** to open a synthetic assistant for the driver form. You can also start with **New blueprint**, **Import blueprint**, **From saved workflow** or **Draft with AI**. [Compare the starting points](blueprint.md#starting-points)

![Mapping for the driver form assistant: three components, each with its agents, tools, skills, guardrails and seams](screenshots/blueprint-mapping.png)

**Mapping** shows each component with its agents and their tools, skills, guardrails and seams. **Findings** must be clear before you can approve. Any edit returns the blueprint to **Draft**.

1. Read **Blueprint preview**, choose **Approve blueprint** and confirm your review.
2. Choose **Preview scaffold** and read the generated files.
3. Choose **Run contract checks**, confirm that you reviewed the files, then choose **Run checks**.

![Two contract checks passed, one protocol check not run and five behavior tests to implement](screenshots/scaffold-checks.png)

A pass covers the generated contracts only. It does not show that a handler or behavior works. Protocol checks are not run, and each behavior test is still yours to implement. [What the checks cover](blueprint.md#contract-checks)
