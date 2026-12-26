# Studio keyboard and screen-reader audit

Issue #110 covers the Studio workspace. The audit used Chromium, Playwright keyboard events, role and accessible-name queries, focus assertions and inspection of live regions. The tests exercise the Studio controls with a simulated recorder process and a real sample run. They do not measure speech output or cover Playwright Inspector, the operating system's file dialogs or third-party pages.

## Findings and fixes

| Flow | What was checked and fixed |
| --- | --- |
| Record | Start and cancel from the keyboard, then import a completed recording. Cancel recording receives focus while the bar, sidebar, scenario, steps and code pane are inert. Studio restores focus when recording ends and announces the result. Import returns a draft. |
| Edit | Step buttons now identify the edit action, step number and target. Saving a step restores focus to its replacement. Moving or deleting a step announces the change and keeps focus in the list, falling back to Add step when empty. The screenshot picker requires a pointer. Cancel it and use Find by and Target name for keyboard entry. |
| Step and code selection | Focusing any control in a step or clicking its row selects it, marked with `aria-current`. Each step has a line button that selects it without opening the editor. Its name gives every line range and the step number. Selection is not announced. Selected code lines have a tint, a bolder number and a gutter mark, so color is not the only cue. The gutter never joins copied code. Only the preview scrolls to a selected line, always without animation. Undo and redo from the keyboard return focus to the selected step. |
| Review and approve | Plan errors and preview readiness have a separate live region so the generated code is not read out on each edit. The review checkbox remains required. Approval moves focus to Export test when the approval button disappears. Editing invalidates approval. |
| Export and save | Verified a keyboard download and knowledge base save. Folder review focuses the confirmation heading. Scrollable diffs and project previews are keyboard reachable. Saving a workflow returns focus to Knowledge base. |
| Run | The two Run buttons now identify the healthy or faulty build. A sample run focuses the named results region as the trigger becomes disabled. Local runs keep the separate authorization prompt and offer Cancel run. |
| Review saved work | Checked keyboard access to the saved workflow, version details and spec link. Project and workflow updates announce short summaries separately from the full preview. |
| Saved project refresh | Checked opening and deleting a project with Enter when the list updates after the dialog closes. Focus follows the same entry or returns to Projects after deletion. |
| Test requests | Submitting returns focus to the request field. Each Delete request button identifies the request by number and text. Confirming deletion moves focus to the Saved requests summary. |
| Sidebar | The Sidebar button reports its state with `aria-expanded`. Collapsing it leaves an icon strip whose buttons keep their accessible names, with the inbox count still visible. If a saved workflow had focus, focus moves to the Sidebar button. Active scenario moves focus to Test name. Knowledge base and Projects stay available as focus targets when a dialog closes. The four buttons that open dialogs form a group named Tools and use `aria-haspopup`. Below 800px wide the sidebar starts collapsed in one row, and the Sidebar button keeps its label in view. |
| Blueprint | Choosing Blueprint moves focus to its heading. Active scenario returns focus to Test name. The hidden view is inert, so Tab, screen readers and global Undo cannot reach it. Saving an item returns focus to that item or to its Add button. Deleting one moves focus to the nearest item, or to an Add button when none is left. Approval moves focus to Export blueprint. Validation results have a short live region, so the JSON is not read out. |
| Scaffold preview | Preview scaffold moves focus to the Scaffold preview heading. Each file is a button, and the open one has `aria-current`, a tint and bolder text. The file region takes the file's path as its name. Run contract checks opens a confirmation, and focus returns to the same button, which is named Cancel checks during a run. A short live region announces the start and the counts of contract checks passed or failed, protocol checks not run and behavior tests to implement. Every row states its result in text. |
| Other runs and evidence | Replay, proof, baseline and evaluation controls share a native disclosure that starts closed. Approval state, recording status, Cancel run and the results stay outside it. |
| Touch | On a touch screen, controls are at least 44px in both directions. With a mouse they stay compact and at least 24px. When a pane is too narrow for touch controls and text side by side, step controls move below the description. Fields use 16px text on touch screens, so iOS does not zoom on focus. |
| Scenario fields | Start URL, Login state path and Requirement share a native disclosure. Its summary gives their current state. It opens for a new test or an empty Start URL, and Studio never closes it. |
| Theme | Light theme is a toggle button with `aria-pressed`. Dark IDE is the default whatever the system preference, and pressing the button switches to Crisp Daylight. Studio and Dashboard remember the choice in the same browser and origin, or until the page closes if storage is blocked. The desktop app starts with a fresh profile, so it returns to Dark IDE on the next launch. Text keeps at least 4.5:1 contrast, and field borders and focus outlines at least 3:1, in both themes. |
| Narrow and short windows | Below 800px wide, the sidebar and panes stack in reading order. Below 800px wide or 600px high, the page scrolls instead of each pane. |
| Dialogs and notifications | Native modal dialogs isolate the background. Tab and Shift+Tab wrap within the active dialog. Escape returns to the opener. Replaced or hidden controls use a related focus target. Notifications wait for the workspace to become active again. |

## Repeat the checks

Run `npm run check` with Chromium installed. The keyboard authoring and recorder tests in [studio.spec.js](../e2e/studio.spec.js) cover the main path. [workbench.spec.js](../e2e/workbench.spec.js) covers the sidebar, themes, layout and recording lock. [step-code-sync.spec.js](../e2e/step-code-sync.spec.js) covers step selection, line labels, syntax colors and the approval gate. [blueprint.spec.js](../e2e/blueprint.spec.js) covers the Blueprint view, the scaffold preview and its contract checks with only the keyboard. The suite also exercises replay, folder confirmation, project history and local run cancellation.

For a manual speech check, enable a screen reader and start Studio with the sample plan. Use Tab and Shift+Tab to navigate, Enter to activate, Space to check and Escape to dismiss.

1. Open Record actions, start recording and cancel. Confirm the recording state is spoken and focus returns to Record actions.
2. Edit the first step. Check the announced dialog title, wrap through both ends, then save. Listen for validation and verify the step number and action.
3. Move to a step's line button and listen for its line numbers and step. Review the preview, explicitly approve and export. Run the healthy build and listen for launch and completion.
4. Save to knowledge base. Open the entry under Saved workflows, inspect the version and download link, then dismiss. Verify focus returns to the entry.
5. Collapse Sidebar, then move through its buttons and listen for each name. Expand it again.
6. Toggle Light theme in Studio and Dashboard and listen for its pressed state.
7. Move a step and verify that approval is cleared and execution and export are unavailable.
