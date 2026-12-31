# Casewright Studio workflow

The Playwright workflow is the verification half of the [local workbench](roadmap.md). Follow the bundled driver form from draft to saved test. Skip the agent and connected app steps if you’re working offline.

1. **Start**. Choose **Load example** to test what happens when a driver submits a blank license number. For your own test, choose **Record actions**, **Import**, **New test** or **Draft with AI**. See [Start a test](tour.md#start-a-test), [recording](recording.md) and [model setup](model.md). **Start URL, login and requirement** opens the fields below the test name. Dark IDE is the default theme. **Light theme** in the bar switches to Crisp Daylight. Studio and Dashboard remember the choice in the same browser and origin. The desktop app starts with a fresh profile, so it returns to Dark IDE on the next launch.

2. **Agent proposals (MCP)**. A client can call `propose_plan` to queue an unsaved draft for review. Studio waits for human review. The client cannot save, approve, export or run the test. See [MCP client setup and tools](../README.md#read-workflows-and-propose-drafts-from-an-mcp-client).

3. **Approval Inbox**. Open **Approval inbox** in the sidebar (the number shows the count) and choose **Refresh**. With a previous approval in this tab, **Open as draft** shows **Baseline** and **Proposed** side by side. Choose **Load draft** after comparison or **Discard** in the inbox. Without a baseline the draft opens directly. Clients can read progress with `list_inbox` and `inbox_status`. Status grants no approval. See [Comparing drafts with the last approval](plan.md#comparing-drafts-with-the-last-approval).

   ![Approval inbox with two pending MCP proposals and Open as draft and Discard buttons](screenshots/inbox.png)

   **Open as draft** lets you inspect an agent proposal before deciding whether to approve it.

4. **Review and approve**. Select a step to highlight the code it generates. Its line label, such as **Line 7 in spec** or **Lines 7-18 in spec**, selects the step without opening the editor. A step with separate ranges shows the first range and how many more lines it has. The step description still opens **Edit step**. A duplicated step becomes the selected one. Labels show **Line unavailable** while Studio checks an edit or when the plan needs a fix. Selecting a step is not an edit and keeps approval.

   The **Human approval gate** sits between the code and **Test runs**. Review the steps and code, choose **Approve test**, then export or run. Editing the plan requires approval again. After approval, the gate replaces **Approve test** with **Save to folder**, **Save to knowledge base** and **Export test**.

   In the approval dialog, drift lint reports blockers, warnings and info. Only blockers prevent approval. Fix each blocker or waive it with a 10–500 character reason. Waivers apply only to this version and are never saved. Review **Weakened** rows and explicitly sign off on weakened or removed assertions before choosing **Approve version**. The server issues the token required for **Export test** and execution. See [Drift lint and approval](plan.md#drift-lint-and-approval).

   ![Missing assertion blocker with Waive checked and Demo smoke test entered as the reason](screenshots/drift-lint.png)

   A waiver explains why this version can omit an assertion, but a human still needs to review and approve it.

   ![Baseline and proposed steps with the removed count assertion marked Weakened and sign-off unchecked](screenshots/weakened.png)

   Sign off only if you accept that the test will no longer check whether the driver list stays empty.

5. **Run**. Under **Test runs**, below the gate, set **Run browser** and **Screen size**. Choose **Run** beside **Healthy build** or **Faulty build**, or choose **Compare both builds**. Open **Other runs and evidence** for replay, proof, baseline and evaluation actions. Only the faulty form adds an invalid driver. For a configured local app, select Chromium, choose **Run local app** and confirm the destination. See the [runner guide](runner.md) and [Catch a bug in the sample form](../README.md#catch-a-bug-in-the-sample-form).

6. **Evaluate repeat runs**. After approval, open **Other runs and evidence** under **Test runs**. Set **Attempts (k)** to 1–10 (default 3), choose an **Evaluation target** and select **Evaluate**. Plans with data rows or screenshot steps are ineligible. Confirm local runs first. **Cancel run** keeps partial results. Check `pass@k` and `Flaky` together to spot inconsistent results. See [Evaluate repeat runs](runner.md#evaluate-repeat-runs).

   ![Three healthy demo attempts with three passes, pass@k yes and Flaky no](screenshots/eval.png)

   At k = 3, **pass@k** confirms at least one pass and **Flaky** shows whether the attempts disagreed.

7. **Repair a broken locator**. If a target is missing, choose a **Repair adapter** (offline mock, OpenAI, Claude or GitHub Copilot) and select **Suggest repair with agent**. Confirm before any remote call. Review the replacement, then choose **Load repair as draft**. The unapproved draft changes only the failed locator and can never change assertions. Review and approve it before rerunning. Studio refuses repair when a local run points to a [likely app bug](runner.md#app-bug-or-broken-locator). It skips repairs you dismissed since it last started and can reuse one you approved earlier without calling a provider. A reused repair is still an unapproved draft. See [Rejected and approved repairs](model.md#rejected-and-approved-repairs) and [Agent adapters and self-healing](model.md#agent-adapters-and-self-healing).

8. **Proof Pack**. Open **Other runs and evidence**, choose **Request proof**, enter environment variable names whose values Studio should scrub, and confirm the run. Never enter the values themselves. Review every flagged screenshot and check **I reviewed every flagged screenshot** to enable **Copy PR summary**. See [PR proof packs](runner.md#pr-proof-packs).

   ![Proof Pack with a flagged screenshot, an unchecked review box and Copy PR summary disabled](screenshots/proof.png)

   Inspect every flagged screenshot for sensitive content before checking **I reviewed every flagged screenshot** to enable **Copy PR summary**.

9. **Optional delivery**. Composio intake only fills the request box. Review the text and choose **Submit request** to save it. For delivery, review the destination and exact summary text. After confirmation, Studio sends only the reviewed `summary.md` to an allow-listed destination such as `acme/store/issues/3` or `jira:PROJ-7`. Use the `jira:` prefix for Jira because Studio reads `PROJ-7` as a Linear key. See [Connected apps](../README.md#connected-apps-optional).

10. **Save and revisit**. Choose **Save revision** in the bar to resume editing later. In the approval gate, choose **Save to knowledge base** to reuse an approved workflow or **Save to folder** for one spec. **Saved workflows** in the sidebar lists earlier work and holds **Save approved specs** for a suite. See [local projects](projects.md) and [Revisit saved work](tour.md#revisit-saved-work).

**Agentic blueprint**

Choose **Blueprint** in the sidebar to describe an agentic application before any code exists. It has its own approval gate and leaves the open test unchanged. Approve the current version to show **Export blueprint** and **Preview scaffold**. Read the generated files, choose **Run contract checks**, then **Save scaffold** once they pass. Studio shows the full destination and every file before it creates the new folder. It never overwrites a folder, installs packages or runs the saved project. See [Use the Blueprint view](blueprint.md#use-the-blueprint-view).

**Monitor (read-only)**

After approving the test, open **Other runs and evidence**, set **Attempts (k)** above 1 and choose **Evaluate**. Open [**Dashboard**](dashboard.md) in the bar. It opens a separate window and cannot approve, export or run anything. It starts on **Evals**. Filter by plan, read the verdict, then compare **Pass@k** and **Flaky rate** with the failure causes. Open **Activity** for Agent Repairs and Proof Pack verdicts, **Runs** for execution history, and [**Coverage**](dashboard.md#coverage) for requirements without a current passing scenario. [Change impact](projects.md#change-impact) is a code-level report that no screen shows yet. **Workspace** opens a fresh view. Switch to the original window to resume unsaved edits.

![Evals verdict “Some evaluations missed pass@k” for the blank license number plan, with 80% pass@k, 40% flaky rate and four timeouts across five evaluations](screenshots/dashboard-evals.png)

> **Safety model**
>
> Studio binds only to loopback (`127.0.0.1`). Use `CASEWRIGHT_TRUSTED_ORIGIN` only for private tailnet access, never with Funnel. The bar shows **Loopback** or **Private HTTPS** for the current connection. Treat imports, model output and MCP proposals as untrusted. A human must approve the current version before export or execution, including scaffold checks and saves. Use only synthetic data and keep secrets out of plans. Studio collects no telemetry. The code-level [scenario runner](scenario.md#running-a-scenario) and [parallel worker pool](runner.md#parallel-scenario-jobs) refuse work without the matching digest from the stored human approval, and Studio still has no remote execution. Recorded [cassettes](scenario.md#cassettes) are scrubbed local files that a person must review before sharing or committing them.

| Environment variable | Where to configure it |
| --- | --- |
| `CASEWRIGHT_TRUSTED_ORIGIN` | [Open Studio from your phone (Tailscale)](../README.md#open-studio-from-your-phone-tailscale) |
