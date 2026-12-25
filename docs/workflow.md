# Casewright Studio workflow

Follow the bundled driver form from draft to saved test. Skip the agent and connected app steps if you’re working offline.

1. **Start**. Choose **Load example** to test what happens when a driver submits a blank license number. For your own test, choose **Record actions**, **Import**, **New test** or **Draft with AI**. See [Start a test](tour.md#start-a-test), [recording](recording.md) and [model setup](model.md). **Start URL, login and requirement** opens the fields below the test name. Studio starts in a dark theme. Choose **Light theme** to switch, and Studio remembers the choice in this browser.

2. **Agent proposals (MCP)**. A client can call `propose_plan` to queue an unsaved draft for review. Studio waits for human review. The client cannot save, approve, export or run the test. See [MCP client setup and tools](../README.md#read-workflows-and-propose-drafts-from-an-mcp-client).

3. **Approval Inbox**. Open **Approval inbox** in the sidebar (the number shows the count) and choose **Refresh**. With a previous approval in this tab, **Open as draft** shows **Baseline** and **Proposed** side by side. Choose **Load draft** after comparison or **Discard** in the inbox. Without a baseline the draft opens directly. Clients can read progress with `list_inbox` and `inbox_status`. Status grants no approval. See [Comparing drafts with the last approval](plan.md#comparing-drafts-with-the-last-approval).

   ![Approval inbox with two pending MCP proposals and Open as draft and Discard buttons](screenshots/inbox.png)

   **Open as draft** lets you inspect an agent proposal before deciding whether to approve it.

4. **Review and approve**. Select a step to highlight the code it generates. Its line label, such as **Line 7 in spec** or **Lines 7-18 in spec**, selects the step without opening the editor. A step with separate ranges shows the first range and how many more lines it has. The step description still opens **Edit step**. A duplicated step becomes the selected one. Labels show **Line unavailable** while Studio checks an edit or when the plan needs a fix. Selecting a step is not an edit and keeps approval.

   The **Human approval gate** sits between the code and **Test runs**. In Draft it holds **Approve test**. After approval it holds **Export test**. Choose **Approve test**. Drift lint reports blockers, warnings and info. Only blockers prevent approval. Fix each blocker or waive it with a 10–500 character reason. Waivers apply only to this version and are never saved. Review **Weakened** rows and explicitly sign off on weakened or removed assertions before choosing **Approve version**. The server issues the token required for **Export test** and execution. Edits clear approval. See [Drift lint and approval](plan.md#drift-lint-and-approval).

   ![Missing assertion blocker with Waive checked and Demo smoke test entered as the reason](screenshots/drift-lint.png)

   A waiver explains why this version can omit an assertion, but a human still needs to review and approve it.

   ![Baseline and proposed steps with the removed count assertion marked Weakened and sign-off unchecked](screenshots/weakened.png)

   Sign off only if you accept that the test will no longer check whether the driver list stays empty.

5. **Run**. Set **Run browser** and **Screen size**. Choose **Run** beside **Healthy build** or **Faulty build**, or choose **Compare both builds**. **Other runs and evidence** groups replay, proof, local run, baseline and evaluation actions. Only the faulty form adds an invalid driver. For a configured local app, select Chromium, choose **Run local app** and confirm the destination. See the [runner guide](runner.md) and [Catch a bug in the sample form](../README.md#catch-a-bug-in-the-sample-form).

6. **Evaluate repeat runs**. After approval, set **Attempts (k)** to 1–10 (default 3), choose an **Evaluation target** and select **Evaluate**. Plans with data rows or screenshot steps are ineligible. Confirm local runs first. **Cancel run** keeps partial results. Check `pass@k` and `Flaky` together to spot inconsistent results. See [Evaluate repeat runs](runner.md#evaluate-repeat-runs).

   ![Three healthy demo attempts with three passes, pass@k yes and Flaky no](screenshots/eval.png)

   At k = 3, **pass@k** confirms at least one pass and **Flaky** shows whether the attempts disagreed.

7. **Repair a broken locator**. If a target is missing, choose a **Repair adapter** (offline mock, OpenAI, Claude or GitHub Copilot) and select **Suggest repair with agent**. Confirm before any remote call. Review the replacement, then choose **Load repair as draft**. The unapproved draft changes only the failed locator and can never change assertions. Review and approve it before rerunning. Studio refuses repair when a local run points to a [likely app bug](runner.md#app-bug-or-broken-locator). It skips repairs you dismissed since it last started and can reuse one you approved earlier without calling a provider. A reused repair is still an unapproved draft. See [Rejected and approved repairs](model.md#rejected-and-approved-repairs) and [Agent adapters and self-healing](model.md#agent-adapters-and-self-healing).

8. **Proof Pack**. Choose **Request proof**, enter environment variable names whose values Studio should scrub, and confirm the run. Never enter the values themselves. Review every flagged screenshot and check **I reviewed every flagged screenshot** to enable **Copy PR summary**. See [PR proof packs](runner.md#pr-proof-packs).

   ![Proof Pack with a flagged screenshot, an unchecked review box and Copy PR summary disabled](screenshots/proof.png)

   Inspect every flagged screenshot for sensitive content before checking **I reviewed every flagged screenshot** to enable **Copy PR summary**.

9. **Optional delivery**. Composio intake only fills the request box. Review the text and choose **Submit request** to save it. For delivery, review the destination and exact summary text. After confirmation, Studio sends only the reviewed `summary.md` to an allow-listed destination such as `acme/store/issues/3` or `jira:PROJ-7`. Use the `jira:` prefix for Jira because Studio reads `PROJ-7` as a Linear key. See [Connected apps](../README.md#connected-apps-optional).

10. **Save and revisit**. Save a project revision to resume editing or choose **Save to knowledge base** to reuse an approved workflow. Use **Save to folder** for one spec or **Save approved specs** for a suite. Return to **Saved workflows** to find earlier work. See [local projects](projects.md) and [Revisit saved work](tour.md#revisit-saved-work).

**Monitor (read-only)**

After approving the test, set **Attempts (k)** above 1 and choose **Evaluate**. Open [**Dashboard**](dashboard.md) in the header. It opens a separate window and cannot approve, export or run anything. In **Evals**, filter by plan and compare **Pass@k** and **Flaky rate** with the failure causes. Open **Runs** for daily runs, and **Activity** for Agent Repairs and Proof Pack verdicts. **Workspace** opens a fresh view. Switch to the original window to resume unsaved edits.

![Evals for the blank license number plan showing pass@k, flaky rate and timeout counts across five evaluations](screenshots/dashboard-evals.png)

> **Safety model**
>
> Studio binds only to loopback (`127.0.0.1`). Use `CASEWRIGHT_TRUSTED_ORIGIN` only for private tailnet access, never with Funnel. The bar shows **Loopback** or **Private HTTPS** for the current connection. Treat imports, model output and MCP proposals as untrusted. A human must approve the current version before export or execution. Use only synthetic data and keep secrets out of plans. Studio collects no telemetry.

| Environment variable | Where to configure it |
| --- | --- |
| `CASEWRIGHT_TRUSTED_ORIGIN` | [Open Studio from your phone (Tailscale)](../README.md#open-studio-from-your-phone-tailscale) |
