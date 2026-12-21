# Studio keyboard and screen-reader audit

Issue #110 covers the Studio workspace. The audit used Chromium, Playwright keyboard events, role and accessible-name queries, focus assertions and inspection of live regions. The tests exercise the Studio controls with a simulated recorder process and a real sample run. They do not measure speech output or cover Playwright Inspector, the operating system's file dialogs or third-party pages.

## Findings and fixes

| Flow | What was checked and fixed |
| --- | --- |
| Record | Start and cancel from the keyboard, then import a completed recording. Cancel recording receives focus while the workspace is inert. Studio restores focus when recording ends and announces the result. Import returns a draft. |
| Edit | Step buttons now identify the edit action, step number and target. Saving a step restores focus to its replacement. Moving or deleting a step announces the change and keeps focus in the list, falling back to Add step when empty. The screenshot picker requires a pointer. Cancel it and use Find by and Target name for keyboard entry. |
| Review and approve | Plan errors and preview readiness have a separate live region so the generated code is not read out on each edit. The review checkbox remains required. Approval moves focus to Export test when the approval button disappears. Editing invalidates approval. |
| Export and save | Verified a keyboard download and knowledge base save. Folder review focuses the confirmation heading. Scrollable diffs and project previews are keyboard reachable. Saving a workflow returns focus to Knowledge base. |
| Run | The two Run buttons now identify the healthy or faulty build. A sample run focuses the named results region as the trigger becomes disabled. Local runs keep the separate authorization prompt and offer Cancel run. |
| Review saved work | Checked keyboard access to the saved workflow, version details and spec link. Project and workflow updates announce short summaries separately from the full preview. |
| Saved project refresh | Checked opening and deleting a project with Enter when the list updates after the dialog closes. Focus follows the same entry or returns to Projects after deletion. |
| Test requests | Submitting returns focus to the request field. Each Delete request button identifies the request by number and text. Confirming deletion moves focus to the Saved requests summary. |
| Dialogs and notifications | Native modal dialogs isolate the background. Tab and Shift+Tab wrap within the active dialog. Escape returns to the opener. Replaced or hidden controls use a related focus target. Notifications wait for the workspace to become active again. |

## Repeat the checks

Run `npm run check` with Chromium installed. The keyboard authoring and recorder tests in [studio.spec.js](../e2e/studio.spec.js) cover the main path. The suite also exercises replay, folder confirmation, project history and local run cancellation.

For a manual speech check, enable a screen reader and start Studio with the sample plan. Use Tab and Shift+Tab to navigate, Enter to activate, Space to check and Escape to dismiss.

1. Open Record actions, start recording and cancel. Confirm the recording state is spoken and focus returns to Record actions.
2. Edit the first step. Check the announced dialog title, wrap through both ends, then save. Listen for validation and verify the step number and action.
3. Review the preview, explicitly approve and export. Run the healthy build and listen for launch and completion.
4. Save to knowledge base. Open the entry under Saved workflows, inspect the version and download link, then dismiss. Verify focus returns to the entry.
5. Move a step and verify that approval is cleared and execution and export are unavailable.
