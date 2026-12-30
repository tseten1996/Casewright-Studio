# Agentic Blueprint

A blueprint is one JSON document that maps the parts of an application to the agents, tools, skills and guardrails around them, and to the seams that verify them. The [bundled example](../examples/blueprint.json) describes a synthetic assistant for the sample driver form.

This page covers the Studio view, the file format, the checks in [`src/blueprint.ts`](../src/blueprint.ts), the [starting points](#starting-points) in [`src/blueprint-draft.ts`](../src/blueprint-draft.ts) and the approval rules in [`src/blueprint-api.ts`](../src/blueprint-api.ts). Studio can also preview the starter files for an approved blueprint, [check their contracts](#contract-checks) and [save them to a new folder](#save-the-scaffold).

## Use the Blueprint view

Choose **Blueprint** in the sidebar. The open test keeps its steps, undo history and approval while the view is open, and agent proposals wait until you return. **Active scenario** returns to the test. Opening a saved test also returns to it. You cannot switch views during a run or recording.

1. **Start.** Choose **New blueprint**, **Import blueprint**, **From saved workflow**, **Draft with AI** or **Load example**. Each one opens as a draft, and only if it passes [validation](#validation). See [Starting points](#starting-points).
2. **Edit.** Add, edit or delete components, agents, servers and tools, skills, guardrails and seams. Changing an id updates every reference to it. Deleting an item removes it from every agent and deletes the seams that cover it. There is no undo.
3. **Resolve.** **Mapping** shows each component with its agents and their tools, skills, guardrails and seams. **Findings** lists the [gaps](#coverage-findings) that block approval, or the first validation error.
4. **Approve.** Read **Blueprint preview**, which shows the exact JSON for this version, then choose **Approve blueprint**. Any edit, import or deletion returns the blueprint to **Draft** at once.
5. **Export.** Choose **Export blueprint** to download the approved JSON.
6. **Check the scaffold.** Choose **Preview scaffold** to read every generated file, then **Run contract checks**. See [Contract checks](#contract-checks). An edit closes the preview and cancels a running check.
7. **Save the scaffold.** After the checks pass, choose **Save scaffold**, pick a parent folder, then review the new folder and its files. See [Save the scaffold](#save-the-scaffold).

**Save draft** downloads a valid blueprint as JSON, with or without findings. Neither file contains approval state, so a reopened file always starts as a draft. Studio does not keep blueprints between page loads. It warns before unsaved edits are replaced or the page closes.

![Mapping for the driver form assistant: three components, each with its agents, tools, skills, guardrails and seams](screenshots/blueprint-mapping.png)

## Starting points

Both options replace the open blueprint, clear its approval and open an unapproved draft. If a request fails, the open blueprint and its approval stay as they were.

### From a saved workflow

**From saved workflow** lists the current approved project revisions and knowledge base versions. The server looks up the version you choose again and rejects it if it has changed or is no longer approved. The conversion runs locally without a model, and the same version always gives the same [digest](#digest-and-markdown).

- The workflow becomes one component named after the test.
- Each assertion becomes one `behavior` seam. It gives the start URL, the actions before the check and the expected outcome.
- Values typed or selected in fields, field value checks, parameter defaults, data rows and the login state path are left out. Locator names, expected text and counts, pressed keys and paths are kept, so review them.
- Long names, expected text, URLs and lists of actions are shortened so that every check fits in the 256 KiB limit. Text outside basic Latin is shortened sooner because it takes more space. Hidden formatting characters are removed.
- Nothing is invented. The `component/no-agent` finding stays until you add an agent. Findings for tools and write access appear as you add them.

A workflow whose text looks like a credential in the blueprint checks is rejected.

### Draft with AI

**Draft with AI** needs a [configured model](model.md#configure-the-server). Describe the application in up to 4,000 characters, then review the exact description, the provider origin and the model name. Nothing is sent until you choose **Send and draft**. See [Blueprint drafts](model.md#blueprint-drafts) for the data sent and the limits.

The server validates the whole reply and discards it on any error. It does not repair or retry a reply. Questions and warnings from the model appear under **Model notes**. They are not part of the blueprint, its digest or its export, and they disappear when you open another blueprint or reload the page. A valid draft can still be wrong, so check every item before approval.

## Sections

Every field is required. A list can be empty unless the table gives a minimum. Unknown fields are rejected.

| Section | Fields |
| --- | --- |
| `format` | `casewright-blueprint/v1` |
| `title` | Text, at most 160 characters |
| `target` | A summary of the application or workflow, at most 1,000 characters |
| `components` | 1–100 items with `id`, `name` (160), `summary` (500) and `kind`: `interface`, `service`, `data`, `workflow` or `integration` |
| `agents` | At most 50 items with `id`, `role` (500) and four lists of ids: `components` (100), `tools` (100), `skills` (50) and `guardrails` (50) |
| `servers` | At most 20 MCP servers with `id`, `kind` (`scaffold` or `existing`) and 1–50 `tools` |
| `skills` | At most 50 items with `id`, `description` (1,024) and `instructions` (20,000) |
| `guardrails` | At most 50 items with `id`, `rule` (1,000) and `kind`: `human-approval`, `input-validation`, `data-handling` or `scope` |
| `seams` | At most 500 items with `id`, `covers`, `kind` (`contract` or `behavior`), and `given`, `when` and `then` (1,000 each) |

Each tool has an `id`, a `summary` (500), an `effect` (`read` or `write`) and at most 20 `inputs`. Each input has an `id` and a `type`: `string`, `number` or `boolean`.

A seam covers one component, agent, tool, skill or guardrail. Put its id in `covers`.

There is no field for commands, environment values, credentials or connection URLs. An `existing` server is identified only by its id and the tools you list.

## Validation

`validateBlueprint` returns a validated copy or throws an error that names the field without repeating its value.

- **Ids** use 1–64 lowercase letters, digits and single hyphens. Names that Windows reserves, such as `con` and `com1`, are rejected.
- **Uniqueness** applies across the whole blueprint, so a tool and a skill cannot share an id. Input ids only need to be unique within their tool.
- **References** must match an id in the right section, and a list cannot repeat one.
- **Text** cannot be blank or contain malformed Unicode, control characters or invisible formatting characters. This includes the joiners used in some emoji and scripts. Only skill instructions can contain newlines and tabs. Use `\n` line endings.
- **Secrets** are checked in every string. The check looks for likely credentials, including quoted keys such as `"password": …` and user names or passwords in URLs, configured keys, and values that are entirely an email address or card number. It is a heuristic that misses some forms, such as AWS access keys, so use synthetic data only. Text that begins with `Basic` or `Bearer` followed by a space is also rejected.
- **Size** is limited to 256 KiB for the whole document as compact UTF-8 JSON.

## Coverage findings

`reviewBlueprint` validates a blueprint and lists its gaps. A draft can have findings.

| Rule | Meaning |
| --- | --- |
| `component/no-agent` | No agent lists the component |
| `agent/no-seam` | No seam covers the agent |
| `tool/no-seam` | No seam covers the tool |
| `agent/unapproved-write` | The agent uses a write tool but has no `human-approval` guardrail |
| `tool/unused` | No agent uses the tool |
| `skill/unused` | No agent uses the skill |
| `guardrail/unused` | No agent applies the guardrail |

Findings follow the order of this table, then the order of the document. Each has a stable id, such as `tool/no-seam@add-driver`.

## Digest and Markdown

`blueprintDigest` returns a SHA-256 digest of the validated content. Whitespace between JSON tokens and the order of object keys do not affect it. Any other change does, including the order of a list.

`blueprintMarkdown` returns a readable summary. Text from the blueprint is encoded so that HTML, links, mentions and code fences appear as plain characters.

## Generated layout

Studio previews these files for an approved blueprint and [saves them](#save-the-scaffold) after they pass their checks. `buildScaffold` in [`src/scaffold.ts`](../src/scaffold.ts) validates a blueprint and returns the files in memory with a SHA-256 digest of their paths and contents. The same blueprint always gives the same files in the same order.

```text
package.json
README.md
blueprint.json
agents/<id>.md
skills/<id>/SKILL.md
lib/contracts.mjs
servers/<id>/contract.json
servers/<id>/handlers.mjs
servers/<id>/server.mjs
tests/contract.test.mjs
tests/protocol.test.mjs
```

- **Code** is copied from fixed templates in [`src/scaffold-templates/`](../src/scaffold-templates/). Blueprint text goes only into the JSON and Markdown files.
- **Servers** marked `scaffold` get an MCP server over stdio that lists the declared tools and requires every declared input. Servers marked `existing` get no code. The generated README lists them for manual setup.
- **Handlers** report "not implemented" until the project owner adds a function for each tool.
- **Write tools** are denied until the project owner supplies an `authorize` function that returns `true` for the call. Other guardrails are written into the agent files, and no generated code enforces them.
- **Contract tests** check each contract against the blueprint and need no installed packages. **Protocol tests** start each server and check it with an MCP client.
- **Seams** of both kinds become `test.todo` entries with their given, when and then text, because a generated check cannot show that the behavior exists.
- **Dependencies** are not installed. The MCP packages are pinned to the versions that Studio uses.

## Contract checks

**Run contract checks** runs the generated contract tests on the exact files in the preview. It needs the current approval and a separate confirmation. The server rebuilds the files for every request and ignores files, paths and commands sent by the browser. The run logic is in [`src/scaffold-checks.ts`](../src/scaffold-checks.ts).

| Group | Result | Meaning |
| --- | --- | --- |
| Contract checks | **Passed** or **Failed** | Each generated contract matches the blueprint. Unknown tools, invalid inputs and unauthorized writes are rejected before a handler runs |
| Protocol checks | **Not run** | Starting a server needs installed packages, which Studio does not install. Run `npm test` in a project that has them |
| Behavior tests | **To implement** | One for each seam. A generated check cannot show that the behavior exists |

A pass covers the generated contracts only. It does not mean that a handler, a behavior or the finished application works.

![Two contract checks passed, one protocol check not run and five behavior tests to implement](screenshots/scaffold-checks.png)

- **Staging.** Studio writes the generated files and one fixed worker to a private temporary folder, and removes the folder after a pass, failure, cancellation or timeout.
- **Process.** The worker is a separate Node process started without a shell. It receives none of Studio's environment variables, except `SystemRoot` on Windows. It is stopped after 15 seconds.
- **Permissions.** Node's [permission model](https://nodejs.org/api/permissions.html) limits the worker to reading the staging folder. File writes, child processes, worker threads and native addons are denied.
- **Results.** Studio accepts one report that lists every expected check once with a known outcome. Anything else, including a crash, is an error and not a pass. Raw output is never returned.
- **Limits.** The permission model does not restrict network access in Node 22, and Node does not present it as a sandbox for malicious code. The main protection is that Studio runs only fixed templates. Blueprint text reaches the run as JSON data and never as code. Studio does not run handlers that a person has edited or a scaffold from another folder.

A blueprint with no `scaffold` servers has no contract or protocol checks. Its run passes once every seam is reported as **To implement**, and Studio shows **No contract checks to run** instead of a passed result.

Code that calls `runChecks` can also attach a mocked agent, which adds a [guardrail pack](scenario.md#guardrail-pack) proof to the result. The pack always attacks the `blueprint.json` in the scaffold being checked. The checks then pass only if the proof does. The mocked agent runs in the calling process, outside the worker's limits, with its own 15-second timeout. Studio's page and server route do not use this option.

A pass is recorded with the current approval, in memory. An edit or restart makes it unusable, and starting another run clears it. A run that is cancelled before Studio has removed the folder records no pass.

## Save the scaffold

**Save scaffold** writes the checked files to one new folder. It needs the current approval, a pass for the same files and a review of the destination.

1. Choose **Save scaffold**, then browse to an existing parent folder or enter its full path. Links and `..` are refused.
2. Choose **Review destination**. Studio shows the full path of the new folder, which is named from the blueprint title, and every file it will hold. To use another name, edit the title, then approve and check that version.
3. Confirm the review and choose **Save scaffold**. Studio creates the folder and shows the commands that install its packages and run its tests. It does not run them.

- **New folders only.** Studio refuses a destination that already exists, including an empty folder or a link. It cannot merge with or update an earlier scaffold.
- **Exact files.** The server rebuilds the files and ignores names, paths and contents sent by the browser. The writer compares the whole folder with that list before it publishes and again after it. An added, missing, replaced or edited entry stops the save, and Studio does not report it as saved.
- **Parent folder.** A separate process with an empty environment starts inside the parent folder and compares its identity with the reviewed one. A parent that was moved or replaced is refused. The writer is in [`src/scaffold-writer.cjs`](../src/scaffold-writer.cjs).
- **Staged first.** Studio builds and checks the scaffold inside a private temporary folder beside the destination, so most failures happen before the destination exists.
- **Exclusive publish.** Publishing fails if anything exists at the destination, even if it appeared a moment earlier. macOS and Linux can only move a folder by name, so a move could pick up a folder that replaced the checked one. Studio moves nothing there. It creates the destination itself, which fails if the name is taken, and writes the checked files straight into it. It then checks both copies and removes the temporary one. On Windows a PowerShell helper checks and moves one open handle to the finished folder. The last check comes after the temporary folder is removed. If that folder or anything in it cannot be removed, the save fails, Studio removes the destination again, and the leftovers stay in the `.casewright-<id>.tmp` folder. Studio reports a save only once it confirms that the reviewed path holds the folder it wrote, with the same files and every name spelled exactly as reviewed.
- **Careful cleanup.** A failed save removes only what that request created, including a destination it had started to fill. It checks each entry before removing it, so files that someone added, renamed or changed stay where they are, in the new folder or in a `.casewright-<id>.tmp` folder. On macOS and Linux each new folder starts with an unusual mode, `0500`, until the writer has recognized and opened it. A link or folder without that mode belongs to someone else, so Studio stops and leaves it. If the disk does not keep folder modes, as with some FAT and network drives, Studio saves nothing. Windows has no such modes, so an empty folder that replaces a new one at that moment can still be removed there.
- **Interrupted saves.** If Studio is force-quit during a save, a temporary folder can remain, and on macOS and Linux so can a partly written destination. Studio does not report it as saved and refuses that destination until you remove it. Check both for your own files before you delete them.
- **Private by default.** On macOS and Linux only your user can read the new folder.

## Approval and export

The local server exports a blueprint only with a token issued for that exact version. Send each request as a JSON object with the document in `blueprint`.

| Route | Also requires | Returns |
| --- | --- | --- |
| `POST /api/blueprint/from-workflow` | `workflow` with the `source`, `id` and `version` from `POST /api/save-choices`, in place of `blueprint` | The same fields as a review |
| `POST /api/blueprint/draft` | `consent: true` and `description`, in place of `blueprint` | The same fields as a review, with `questions` and `warnings` |
| `POST /api/blueprint/review` | Nothing | `blueprint`, `findings`, `digest` and `markdown` |
| `POST /api/blueprint/approve` | `reviewed: true` and the `digest` from the review | `token` |
| `POST /api/blueprint/export` | `token` | `blueprint` and `markdown` |
| `POST /api/blueprint/scaffold` | `token` | `files`, their `digest`, the `checks` by group, and `checked`, which is true after a pass |
| `POST /api/blueprint/check-confirm` | `token` and the scaffold `digest` as `manifest` | `confirmation` |
| `POST /api/blueprint/check` | `token`, `confirmation` and `confirm: true` | `passed`, and the `contract`, `protocol` and `behavior` results |
| `POST /api/blueprint/folders` | `token` after a pass, and an optional `folder` | `directory`, its `parent` and its `children` |
| `POST /api/blueprint/save-path` | `token` after a pass, the scaffold `digest` as `manifest`, and the parent `folder` | `confirmation`, the new folder's `path` and the paths of its `files` |
| `POST /api/blueprint/save` | `token` after a pass, `confirmation` and `confirm: true` | `path` |

- **Review** and both starting points grant no approval. A plan sent to `from-workflow` is ignored, and a stale or unapproved version returns 409.
- **Approval** is for a person who has read the current version. It returns 409 if the blueprint changed after review or still has findings.
- **Export** returns 403 if the token is missing, unknown or issued for another version. Any change to the [digest](#digest-and-markdown) requires approval again.
- **Contract checks** return 403 without the current approval or a matching confirmation. A confirmation works once and covers one blueprint, one set of files and one list of checks. A new confirmation replaces the last one.
- **Saves** return 403 without the current approval, a pass for the same files or a matching confirmation. A confirmation works once and covers one approval, one set of files, one folder name and one parent folder. An existing or changed destination returns 409.
- **One run at a time.** Checks share the run lock with test runs, so a second run returns 409. `POST /api/cancel` with the same `token` stops a check, and so does closing the page.
- **Tokens** stay in memory. A restart clears them, and the server keeps only the 64 most recent. A test plan token cannot export a blueprint, and a blueprint token cannot authorize a plan.
- **Approval state in the document** is rejected as an unknown field.

Requests have the same host, origin and header checks as the rest of Studio. The 256 KiB request limit includes the fields around the blueprint, so a document close to that size cannot be sent.
