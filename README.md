# Casewright Studio

The local workbench for architecting and verifying agentic software.

**Today:** Studio turns requirements and Playwright recordings into reviewed tests. Edit the steps, check the expected outcome, approve the test and export a TypeScript spec for your project.

Studio also maps an agentic application as a [blueprint](docs/blueprint.md) of components, agents, tools, skills, guardrails and seams. Review it, approve it and export it as JSON. From an approved blueprint, Studio generates a starter project, checks its contracts and [saves it to a new folder](docs/blueprint.md#save-the-scaffold) that you review first. You implement the tool handlers and behavior tests. See the [roadmap](docs/roadmap.md) for what comes next.

**Alpha · Single-user desktop workflow · Optional AI · MIT**

![Studio with the final count check selected in Test steps and its line highlighted in the Playwright preview, above the Human approval gate and Test runs](docs/studio.png)

Studio opens in Dark IDE. Choose **Light theme** in the bar to switch to Crisp Daylight. Studio and Dashboard remember the choice in the same browser and origin.

[Take the screenshot tour](docs/tour.md) to see how to start, edit, approve, export, run and revisit a test, and how to map an agentic application.

[See the whole workflow](docs/workflow.md) from draft through evaluation, repair and proof.

[Open the Studio Dashboard](docs/dashboard.md) to review connection status, evaluation trends, run activity and requirement coverage without changing anything.

## Open as a macOS app

To build once on a Mac, use Node.js 22.15 or later and npm in the project directory.

```sh
npm ci
npx playwright install chromium
npm run package:mac
```

Double-click **Casewright Studio.app** in **dist**. You can move the whole app to Applications. The default local build is unsigned and specific to the build architecture. It includes Node, Chromium and the Playwright recorder. Launching it needs no terminal, separate browser or npm installation.

Studio chooses a free port on `127.0.0.1` and opens a dedicated Chromium window. Closing the workspace stops its server and discards its temporary browser profile, so the app returns to Dark IDE on the next launch. Saved projects share the command-line version’s database. Raw recordings, including partial captures, stay in `~/.casewright/recordings/`. Delete them when finished. Finder launches use the default settings unless you configure the app environment separately.

### Sign and notarize a release

Leave both variables below unset for an unsigned local build. For distribution, install the Xcode command line tools and configure the build Mac’s unlocked Keychain. Supply these two references through the build environment only.

- `CASEWRIGHT_SIGN_IDENTITY` selects a **Developer ID Application** certificate with its private key. Use the certificate fingerprint from `security find-identity -v -p codesigning`.
- `CASEWRIGHT_NOTARY_PROFILE` names a saved `notarytool` Keychain profile. Create one interactively with `xcrun notarytool store-credentials casewright-release` using the Apple ID, team ID and app-specific password for the developer account. For this example the profile name is `casewright-release`.

Keep passwords and private keys in Keychain. Do not put them in the variables, project files or build logs. With both references exported, run `npm run package:mac` after the dependency and browser installs above. Empty or partial settings fail the build.

The release build compiles a native launcher, signs bundled code and the app with the hardened runtime and secure timestamps, then uploads a temporary ZIP to Apple. It waits for acceptance, staples the ticket to the app and runs the checks below. Distribute only the stapled app after a successful build and launch check. To repeat verification on the release Mac, run

```sh
app="dist/Casewright Studio.app"
codesign --verify --deep --strict --verbose=2 "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose=4 "$app"
```

All three commands should succeed and Gatekeeper should report acceptance. During the launch check below, confirm that the workspace and recorder render correctly and that Console shows no Chromium GPU or Renderer helper crashes.

## Open as a Windows app

Build on x64 Windows 11 with x64 Node.js 22.15 or later and npm. The build uses the Windows tar utility and the .NET Framework 4.x C# compiler included with Windows. In PowerShell at the project root, run

```powershell
npm ci
npm run package:win
```

The build downloads and verifies the pinned Node.js archive and installs Playwright’s Chromium, headless shell and recorder dependencies into the package. It replaces the **dist\Casewright Studio** folder. Keep the entire folder together when moving or zipping it. Extract it before launching.

Double-click **Casewright Studio.exe** in that folder. This unsigned local build needs no terminal, system Node.js or separate browser at launch. Projects and raw recordings live under `%USERPROFILE%\.casewright` by default. Use synthetic data and delete unneeded recordings, including partial captures.

## Open as a Linux app

Build on x64 Ubuntu 22.04 Desktop with Node.js 22.15 or later, npm and `dpkg-deb`. From the project root, run

```sh
npm ci
npm run package:linux
sudo apt install ./dist/casewright-studio_*_amd64.deb
```

The build stages files in `dist/linux` and downloads the pinned Linux Node runtime and Playwright browsers. Install the resulting unsigned `.deb` on a matching desktop. APT installs the required system libraries. Launch **Casewright Studio** from Applications as a regular user. No terminal, system Node or separate browser is needed. The desktop window uses Chromium’s sandbox and requires unprivileged user namespaces.

Projects and raw recordings live under `~/.casewright/` by default. Use synthetic data and delete unneeded recordings. Removing the package with `sudo apt remove casewright-studio` leaves that data in place.

For the automated package check, install `desktop-file-utils xdotool xvfb xauth` with APT and run `xvfb-run -a bash desktop/check-linux.sh` from the checkout after installation. It uses a temporary home and a virtual display to check the launcher, loopback listener, approval, recording and shutdown.

## Check the packaged launch

1. Quit any running copy. Open the app from Finder, File Explorer or the Linux Applications menu and check that the example appears without a terminal. **Run** beside **Healthy build** should be disabled and **Export test** hidden.
2. Choose **Record actions**, start at `/demo`, click **Add driver** and close the recorder. Confirm the recording opens as a draft and still requires approval.
3. Load the example again, review it and approve the version. Check that **Healthy build** passes and **Export test** saves a spec in Downloads. Edit a step and confirm that running and exporting require fresh approval.
4. For a socket check, use `lsof -nP -iTCP -sTCP:LISTEN` on macOS, `ss -ltnp` on Linux or `Get-NetTCPConnection -State Listen -OwningProcess (Get-Process node).Id` in PowerShell while Studio is open. The new Node listener must show only `127.0.0.1` with a dynamic port. Close the workspace and confirm that listener disappears.

<a id="start-locally-from-a-terminal"></a>

## Start locally

Use Node.js 22.15 or later and npm. In a terminal, open the project directory and run

```sh
npm ci
npx playwright install chromium
npm start
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317) manually. Use the address printed in the terminal if you set a different `PORT`. The example works without a model or account.

[Write your first Studio test](docs/tutorial.md) to build the sample from scratch, approve and export it, compare both builds and review the saved workflow.

## Catch a bug in the sample form

1. Click **Load example**. The rule says a blank license number must show a validation message and leave the driver list empty.
2. Review the steps and the code in **Playwright preview**. Select a step to highlight its code.
3. Choose **Approve test** in the **Human approval gate**, confirm your review and choose **Approve version**. **Export test** then appears in the gate, and the runs below it become available. Editing the plan requires approval again.
4. Under **Test runs**, choose **Run** beside **Healthy build**, then beside **Faulty build**. Both show the expected alert. Only the faulty form adds a driver, so the final count check fails there.

Under **Test runs**, choose **Run browser** to switch from Chromium (the default) to Firefox or WebKit. For a source checkout, install the optional browsers with `npx playwright install firefox webkit`. Choose **Screen size** for desktop (1280 × 720, the default) or mobile (390 × 844). This changes the viewport only, without emulating touch or a mobile user agent. Each report names the browser and screen size used.

You can also click **Compare both builds** to run them in sequence. If the healthy build fails, investigate it first. A failure only on the faulty build is a difference worth inspecting. Check the reported step against your requirement.

Open **Other runs and evidence** and choose **Evaluate** to [repeat the approved test](docs/runner.md#evaluate-repeat-runs) on one target. Check both `pass@k` and `Flaky` to see whether a passing attempt hid a failure.

Evaluation results also appear in [**Dashboard → Evals**](docs/dashboard.md#evals) as pass@k, flakiness and failure trends.

Try deleting step 5 from the example, approving again and comparing. Both builds pass even though one adds an invalid driver. Choose **Review missing check**, select the list item count and choose **Add to draft** to restore the zero-count assertion offline. Review and approve again, then compare to see the difference. After a passing healthy demo run or comparison, Studio offers missing checks for the observed driver count and blank-license alert. Selected checks follow the observed step and any request checks attached to it. A check before an action does not verify its outcome.

With a [configured model](docs/model.md) and a requirement, choose **Rank checks with model** to review the data before sending it. The model can reorder or omit observed checks. **Review missing checks** still shows the full list offline.

When both builds pass with a model configured, you can choose **Suggest assertions with AI**. Review the comparison summary and other data before sending. Each eligible comparison allows one revision request. Local validation errors leave that request available. A provider failure uses it. The model can only append assertions. The revised draft needs approval before export or execution. Comparing alone never contacts a model.

Agent proposals use a local mock by default. To enable the [OpenAI Agents SDK](docs/model.md#agent-proposals), set `CASEWRIGHT_AGENT_PROVIDER=openai` and supply `OPENAI_API_KEY` in the server environment before starting Studio. Each remote proposal requires confirmation and may incur API charges. For locator repair only, Studio also supports [Claude and GitHub Copilot adapters](docs/model.md#agent-adapters-and-self-healing).

Open **Agent history** to inspect or delete local check and locator repair proposals. Studio saves the time, provider, typed operation or candidate index, validation result and latest review decision in the project database. Invalid replies are omitted. Prompts, page text and draft contents are excluded. Removing or replacing the proposed step discards it. Restoring the step with Undo or Redo marks it as added again. Approved decisions are final. Approval is recorded only for the exact proposed draft. Deleting a record leaves the editor and its approval unchanged.

Under **Other runs and evidence**, choose **Request proof** to create a local [PR Proof Pack](docs/runner.md#pr-proof-packs) and review its screenshots before copying the summary.

### Connected apps (optional)

Connected apps are off by default. To enable Composio, set `COMPOSIO_API_KEY` and `CASEWRIGHT_COMPOSIO_USER_ID` in the server environment before startup.

[**Dashboard → Connections**](docs/dashboard.md#connections) shows whether Composio is configured. It reads only local settings and never shows key values.

Intake only fills the request box with screened GitHub, Linear or Jira issue text. Studio imports Jira descriptions as plain text. Review it and choose **Submit request** to save the request.

For delivery, set `CASEWRIGHT_COMPOSIO_DESTINATIONS` to a comma-separated list of up to 16 issue references such as `acme/store/issues/3,TEAM-42,jira:PROJ-7`. Use the `jira:` prefix for Jira because Studio reads a bare `PROJ-7` as a Linear key. Only listed destinations can receive comments. Each send requires confirmation of the destination and exact PR Proof Pack summary text (`summary.md`). No other files are sent. Studio sends Jira comments as Markdown and Composio converts them for Jira. Remote calls may incur Composio charges.

See the [roadmap](docs/roadmap.md) for project runner and agent SDK plans.

Choose **Download trace** in a demo or local app report to inspect the run in Playwright Trace Viewer. Studio keeps the [10 most recent traces locally](docs/runner.md#local-files-and-data). They can include screenshots and network data. Use synthetic data only.

## Open Studio from your phone (Tailscale)

Studio has no authentication. Anyone who can reach the URL can control the workspace. First restrict access to your own devices with tailnet ACLs or grants. Never use Tailscale Funnel or a public tunnel.

On the Mac, replace the example hostname with your Mac’s full Tailscale name. Use one lowercase HTTPS origin without a trailing slash, path, query, credentials or explicit `:443`. Check that Studio prints **Trusted origin** at startup.

```sh
PORT=4317 CASEWRIGHT_TRUSTED_ORIGIN=https://mac.tailnet.ts.net npm start
```

In another terminal, check for existing Serve routes before assigning the HTTPS endpoint to Studio.

```sh
tailscale serve status
tailscale serve --bg 4317
tailscale serve status
lsof -nP -iTCP:4317 -sTCP:LISTEN
```

Verify **tailnet only** and a Studio listener on `127.0.0.1:4317` only. With Tailscale on, open the printed HTTPS URL on your phone. The Mac can still use `http://127.0.0.1:4317`. Recorder, picker and replay windows open on the Mac. Exports keep the loopback `baseURL`.

Run `tailscale serve reset` to clear **all** Serve routes on this Mac. Restart Studio without `CASEWRIGHT_TRUSTED_ORIGIN` to disable proxy access.

## Run against your own local app

Start a trusted, disposable test build on a separate port. If it listens on `127.0.0.1:3000`, launch Studio like this in a POSIX shell.

```sh
CASEWRIGHT_APP_ORIGIN=http://127.0.0.1:3000 npm start
```

Create or import a plan with a matching start URL such as `http://127.0.0.1:3000/form`. Review the steps, approve the plan, choose **Run local app**, and confirm the exact destination. **Cancel run** stops the worker. It cannot undo writes to your app.

Local app runs require Chromium because Studio relies on Chromium-specific proxy, DNS and WebRTC controls. Each run starts a fresh session. Use a self-contained build with synthetic data. Redirects, WebSockets, SharedWorkers, WebRTC and cross-origin dependencies are blocked. Keep production credentials and live integrations out of your app. See [execution boundaries and troubleshooting](docs/runner.md#local-application-runs).

## Review saved workflows

**Saved workflows** lists the latest revision of each local project and the latest version of each knowledge-base entry. Select a row to review its history without replacing your work, approving a test, exporting a file or starting a run. Each row shows the saved status and any [GitHub issue](docs/runner.md#github-history-for-failed-runs) recorded for that version. Browsing the list makes no GitHub requests.

### Read workflows and propose drafts from an MCP client

After installing dependencies and running `npm run build` or `npm start`, configure a trusted local MCP client to launch the server over standard input and output. Replace the path with your checkout’s absolute path.

```json
{
  "mcpServers": {
    "casewright": {
      "command": "node",
      "args": ["/absolute/path/to/Casewright-Studio/dist/build/src/mcp.js"]
    }
  }
}
```

From the checkout, the equivalent command is `npm run --silent mcp`. The MCP server opens no listening port. The server reads the existing `~/.casewright/projects.sqlite` database. If Studio uses a custom `CASEWRIGHT_DB`, set the same absolute path in the client’s server environment.

Call `list_workflows` with `{}` to get current project and knowledge-base titles, including drafts. Pass just `source`, `id` and `version` from a row to `read_plan`. If the version changes, list again. Invalid or sensitive entries are omitted. The server returns only the validated plan, excluding notes, generated code and run history.

To suggest a change, run Studio with `npm start` and open its printed loopback URL. If you change the default port (4317), set the same `PORT` in the MCP server environment. Call `propose_plan` with `{"plan": ...}` using a complete plan like the one returned by `read_plan`. Both processes validate the plan and check for sensitive data.

Studio queues each proposal in the **Approval inbox** as an unsaved draft. Choose **Refresh**, then **Open as draft** to compare it with the last approval in this tab, if available. Choose **Load draft** after comparison. Without a baseline, the draft opens directly. Loading a draft clears approval. To reject a proposal instead, choose **Discard** in the inbox.

Two read-only tools let clients follow the review. Call `list_inbox` with `{}` for titles and review states, then `inbox_status` with `{"id": "<uuid>"}` for one proposal’s state and test results. A reported approval grants the client no permission to export or run the test.

Three more read-only tools report on saved test history and work while Studio is stopped. `test_memory` returns evaluation rates and failures for a workflow, `locator_health` returns pass and failure counts for locators, and `impact_graph` finds the workflows that use a route or locator. See [Read memory from an MCP client](docs/projects.md#read-memory-from-an-mcp-client).

Your client may send results to a model. Use synthetic data and treat titles and plan contents as untrusted input. No MCP tool can save, approve, export or run a test. Those actions still require human review in Studio.

## Save an approved workflow

After **Approve test**, choose **Save to knowledge base**. Select **New entry** or an existing workflow. Add or edit the optional **Workflow summary** (up to 280 characters). Describe the business process without secrets or personal data. Review the summary and click **Save workflow**. Each approval can be saved once. Edit and approve again to append a version, even if the title changed.

Open **Saved requests** under the request form to see local submissions newest first. Choose **Delete request** and confirm to remove one submission. Browsing and deleting stay local and leave the current plan unchanged.

Enter a **Test request** and choose **Submit request** to save it locally and search only the latest version of each workflow. Leave out secrets and personal data. Studio matches whole words in titles, summaries, step labels and expected text, ignoring case and common words. Workflows with more matching words appear first, newest first for ties. Select the workflows to include and choose **Compose draft**. The selected workflows must all specify the same login state path or all leave it blank. The draft needs approval before export or execution. Studio asks before replacing unsaved edits. No matches leave the current plan unchanged.

Open **Knowledge base** and choose a workflow and version to inspect its summary, start URL, steps and expected assertions. The download link retrieves that version’s exact TypeScript file. Its SHA-256 digest identifies the spec revision, so identical files share a revision. Browsing leaves the editor and its approval unchanged.

**Confidence** is the percentage of completed runs that passed, rounded to the nearest whole percent. Each version counts clean runs and failures under its own approval, including runs before saving. Each build counts separately. When the healthy build passes and the faulty build fails in the same comparison, the expected faulty-build failure is shown separately and excluded from the percentage. Standalone failures still count. Cancelled runs do not count. Versions without recorded results show **Not enough history**.

Workflows stay in the local plaintext SQLite database, independently of project history. Deleting a project leaves its knowledge entries intact. Use synthetic data only. Saving a workflow makes no external request and runs no test.

## Save a project and roll back

1. Start with the sample or any valid plan. Click **Save revision** and **Create project**. Each local project holds one scenario. You can save a draft before approval.
2. Change the requirement or steps, then save another revision. Choose **Save as a separate project** to keep a copy with its own history.
3. Open **Projects**, choose a project and inspect the revisions. The latest shows changes since its predecessor. Choose an older version to preview what restoring it will change.
4. Click **Restore as new revision**. Restoring v1 when v2 is current creates v3 and keeps both earlier revisions. Opening or restoring always returns to Draft. Review again before export or execution.

Saving is explicit. Unsaved changes stay in this tab. **Save plan** still downloads one portable JSON snapshot. The local database at `~/.casewright/projects.sqlite` stores plaintext test data. Use synthetic inputs only. See [local projects](docs/projects.md) for storage, conflicts, backups and deletion.

## Create your own test

- **Record a flow.** Choose **Record actions**, check the URL and click **Start recording**. Close Playwright to load the recording as a draft. To extend an approved demo or local plan, open **Other runs and evidence**, choose **Replay to step** and select where to insert new actions. See the [recording guide](docs/recording.md) for supported actions and assertions.
- **Bring existing steps.** Click **Import** to paste Playwright code, open a `.ts` or `.txt` recording, or load a saved plan in JSON. Try the [sample recording](examples/recording.txt) or [sample plan](examples/sample.json).
- **Start with a requirement.** Click **New test**, enter the start URL and add steps manually. For **Draft with AI**, [configure a compatible model](docs/model.md) first. A draft can add steps after your recording. Review suggested locators and questions against the requirement.
- **Undo or redo edits.** Use **Undo** (Ctrl/⌘+Z) and **Redo** (Ctrl/⌘+Shift+Z or Ctrl+Y) above the steps. Studio keeps the last 100 step and data row changes in this tab. Loading a plan clears the history. Undo and redo always return the plan to draft for approval.
- **Pick a locator.** In the step editor, choose **Pick element** for `/demo` or a page on `CASEWRIGHT_APP_ORIGIN`. Click an element in the initial viewport to fill a unique locator. Studio opens a fresh Chromium preview for 90 seconds. It does not replay steps or send the click to the app. Review the locator and choose **Save changes** to return the plan to draft. **Cancel picking** keeps the current fields.

If a workflow starts after sign-in, open **Start URL, login and requirement** and set **Login state path** to a name like `playwright/.auth/reviewer.json`. The exported spec uses this path as Playwright’s `storageState`. Studio runs always start without loading it. Changing or clearing the path resets approval. Never record sign-in, paste credentials or cookies, or commit a login state file.

When creating a project for a marked plan, Studio shows the change to `.gitignore`. Review and confirm any edit to an existing file. In an existing Playwright project, add `playwright/.auth/` yourself. Verify the file is ignored and untracked before signing in.

From your project root with Playwright installed, run `mkdir -p playwright/.auth`, then `npx playwright open --save-storage=playwright/.auth/reviewer.json https://app.example.test`. Substitute your approved test URL and the exact path in the plan. Sign in manually with a synthetic test account, wait for the signed-in page, then close the browser to save state. Run `npx playwright test` from that root. Repeat when the session expires. Keep the file local and out of CI artifacts.

End with an assertion. **Save plan** downloads a valid [JSON plan](docs/plan.md) for later editing. Save before closing the tab. **Approve test** enables copying and exporting the spec and running eligible tests. Review again after editing.

After approval, choose **Save to folder** and select **Browse folders**. Navigate from your home folder and select **Use this folder**, or enter the absolute path of an existing folder on the machine running Studio. Use the real path without symbolic links or `..`. Choose **Review path**, check the full destination and verify that the test uses only synthetic data, then confirm the save into `tests/`. Studio uses the same filename and TypeScript as **Export test**. Studio applies the same sensitive-data checks as saved projects. If the spec already exists, review the diff (− saved lines, + approved lines). Choose **Replace spec** to update it or **Cancel** to leave it unchanged. If the file changes after review, review the path again.

To save a suite, choose **Save approved specs** under **Saved workflows**. Select up to 64 workflows, choose one folder, and review every destination before confirming. Studio includes only current saved versions whose approvals it can verify. For a local project saved before Studio recorded approval digests, reopen it, approve it and save a new revision first. If two names produce the same filename, rename and reapprove one workflow. If a file already exists, Studio stops the batch and offers a separate update review for that file. Cancel to leave the folder unchanged.

Studio recognizes a Playwright config file or an `@playwright/test` dependency in package.json. Otherwise, **Create project and save** adds a `playwright.config.ts` pointing to Studio’s current loopback URL and a `package.json` if missing. Choose Chromium, Firefox or WebKit in the save review to preview one Playwright project per selected browser. Leave all unchecked for the default Chromium run. Existing configs stay unchanged. To run the saved example, keep Studio running on that port, install the project dependencies and selected browsers if needed, then run `npx playwright test` in the new folder. Studio creates the tests directory if needed. Existing manifests stay unchanged, so you may need to add `@playwright/test` yourself. When creating a project outside an existing repository, select **Initialize a Git repository in this folder** to run Git during the confirmed save. Leave it unchecked to skip Git. Studio never installs dependencies during export.

For tests with an [Accessibility scan](docs/plan.md#accessibility-scans), run `npm install --save-dev @axe-core/playwright` in the receiving Playwright project. The scan expects zero automated violations on the whole page or within one selected element.

Select **Add a GitHub Actions workflow** during project review to save the displayed `.github/workflows/playwright.yml` alongside the new project. Studio skips occupied paths and leaves the workflow out of local commits. Once you publish it at the repository root, GitHub Actions installs dependencies and the selected browsers (Chromium by default) and runs the tests on pushes and pull requests. The runner cannot reach Studio on your computer’s loopback address. Configure a reachable test site or start the app on the runner before publishing.

After saving at the root of a Git working tree on a branch, review the file list and message. **Commit locally** includes only the saved specs and any setup files created by that save, including a new `.gitignore`. If Studio edited an existing `.gitignore`, review and commit that change separately so other checkouts also ignore login state. Studio leaves the file out of the commit to protect unrelated edits. **Cancel** leaves the files on disk without staging or committing them. Studio uses your existing Git identity and never pushes or changes remotes or Git settings. It skips hooks, signing and clean filters. If your project requires those, cancel and commit manually. If the branch or saved files change before confirmation, review the changes in Git and commit manually.

### Mark parameters and add data rows

For a configured local app, approve the plan and confirm the run once for all rows. Studio runs them in order, each in a fresh Chromium session. Application data can persist between rows. The report shows each row’s name, result and any failed step. A failure does not stop later rows. Cancel stops the active row and skips the rest. Only completed rows count toward confidence. Without rows, Studio runs the original steps once.

Edit a Fill, Select option, or text, value or count assertion step. Enter a unique **Parameter name** and save. Under **Data rows**, choose **Add row**, name the case and enter synthetic values for each parameter. Click a row to edit it or use its trash button to delete it.

New columns start with the step’s original value. Renaming a parameter keeps its values. Clearing the parameter name or deleting the step removes its column. Removing the last column clears all rows. Parameter and row edits return the test to Draft.

Composing a draft from one saved workflow keeps its parameters and rows. Combining several workflows uses their original step values and explains the omission in the draft notes. The source workflows keep their data.

Plan JSON and project revisions keep up to 100 named rows within the existing size limits. After approval, export creates a Playwright suite named for the plan with one test per row. Each test uses the row name and values. Without rows, export uses the original step values. Demo runs and recorder replay use the original values. To edit rows again, reopen the plan JSON. The recording importer reports the suite as unsupported with a line number.

## Scope and privacy

Studio handles one scenario of up to 80 steps. It parses a subset of Playwright source without executing the import. Studio runs `/demo` and one optional local HTTP origin. For other destinations, export the approved spec and run it in your Playwright project with its fixtures and test data.

Studio listens on loopback and collects no telemetry. Keep it local. Use synthetic data because raw recordings remain on disk and automatic masking can miss private values. AI drafting is optional. With your confirmation, Studio sends your requirement, URL path and step details to the configured provider.

See [GitHub history for failed runs](docs/runner.md#github-history-for-failed-runs) to show the last related pull request and issue in a failure report.

## Contribute

Run `npm run typecheck` to check TypeScript and JavaScript with JSDoc without writing files. Run `npm run check` for the typecheck, unit tests and browser tests. See [Contributing](CONTRIBUTING.md) for the source map and how to submit a change.
