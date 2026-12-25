# Write your first Studio test

A driver submits the form with a blank license number. The form should show an error **and leave the driver list empty**. You'll test both outcomes, export a Playwright spec and use it to find a bug in the bundled demo.

Follow [Start locally](../README.md#start-locally) and keep Studio running on loopback. You can do the whole tutorial offline after setup. Use only synthetic data and keep secrets out of plans.

## 1. Start a new test

Use the [Studio screenshot](studio.png) to locate **Test steps**, **Playwright preview**, the **Human approval gate** and **Test runs**. Save any work you want to keep, then choose **New test** and **Continue**.

In **Scenario**, enter these values. **Start URL, login and requirement** holds the last two fields and opens for a new test.

- **Test name** — `Reject a blank license number`
- **Start URL** — `/demo`
- **Requirement** — `Click Add driver with a blank license number. Show “Enter a license number” and keep the driver list empty.`

## 2. Write and edit the steps

Under **Test steps**, choose **Add step** for each row below. Keep **Find by** set to **Accessible role** and leave **Position** empty. A dash means leave the field blank or skip it if hidden. Confirm each row with **Add step**.

| Step | Action or assertion | Role | Target name | Value |
| --- | --- | --- | --- | --- |
| 1 | Click | button | Add driver | — |
| 2 | Is visible | alert | — | — |
| 3 | Has text | alert | — | Enter a license number |
| 4 | Is visible | list | Drivers | — |

The license field starts empty, so the first click submits a blank form. Step 4 checks that the list exists. It could still contain an invalid driver.

Add a fifth step with **Has count**, role `listitem` and value `0`. Leave **Target name** blank so the check counts every item, whatever its text.

To practice editing, click the description of step 5, change **Value** to `1` and choose **Save changes**. Find `toHaveCount(1)` in the preview. That would require an invalid entry. **Edit step 5 again and restore `0`**. Choose **Save changes** and verify that the preview now ends the test with `toHaveCount(0)`.

## 3. Approve and export

1. Review the destination, all five steps and the generated Playwright code. Select a step's line label, such as **Line 5 in spec**, to highlight its code. Check the exact alert text and the zero count against your requirement. Apply the same review to any imported or AI-generated steps. Treat them as untrusted drafts.
2. In the **Human approval gate** below the code, choose **Approve test**. Review any open questions, tick the confirmation checkbox and choose **Approve version**. Look for the **Approved** badge.
3. Choose **Export test**, which now appears in the gate. Your browser downloads `reject-a-blank-license-number.spec.ts`. **Save plan** downloads editable JSON instead.

Editing returns the test to **Draft**. Review and approve the changed version before exporting or running it again.

## 4. Catch the bug

Under **Test runs**, choose **Compare both builds** to run the approved test against both versions of the local demo. Read the healthy result first.

- **Healthy build** should pass. The form shows the alert and adds nothing.
- **Faulty build** should fail at step 5 with `Expected 0 matching elements, received 1.` The alert was correct, but the form also added a driver.

If the healthy build fails, check the reported step against the table and the final count before interpreting the comparison. You can also [check your plan against the bundled example](../examples/sample.json).

## 5. Save and review the workflow

1. In the **Human approval gate**, choose **Save to knowledge base** and select **New entry**. Enter `Reject drivers with missing license numbers` in **Workflow summary**, review it and choose **Save workflow**.
2. Under **Saved workflows** in the sidebar, select **Reject a blank license number** marked **Approved · Knowledge base v1**. Check **Expected outcome** for the alert and the zero count. The download link retrieves this version's spec.
3. Close the dialog to keep your current test unchanged. If you want to revise the saved workflow, choose **Open as draft** instead. After editing and approving again, select the existing workflow when saving to add a version.

The list shows the latest version of each workflow and the latest revision of each [local project](projects.md). Select a row to inspect its history. Browsing leaves the editor and approval unchanged.
