# Local projects

The editor starts on the example. Choose **Projects** to reopen a saved scenario after a restart. If the editor has unsaved changes, opening or restoring requires checking **Discard my unsaved changes**. Cancel and save first to keep your edits. Save before importing or leaving the tab. A new test, import or example starts a separate unsaved scenario. Model suggestions stay with the current project until you save them or discard the changes.

## History and conflicts

**Save revision** records a valid plan, its requirement, notes, save time and current review status. If you ran the approved plan, the latest completed outcome for that approval is included as a short label. Save again after a run to record it. Identical plans may have different review statuses. No approval tokens, model configuration or raw reports are stored. A historical Approved label grants no permissions. Previewing history keeps the current approval. Opening or restoring a revision retires the current tab’s approval token and loads a draft, even for an identical plan.

A revision can also hold an optional [scenario](scenario.md) sent to the local save API. Studio validates it on every save and read, and rejects a browser scenario whose plan differs from the saved plan. The editor does not show or send scenarios yet, so saving from the editor adds a revision without one. The review status covers the plan only, never the scenario.

The revision picker shows the newest first. Changes are compared by field and step position. A minus marks the old value and a plus marks its replacement. Inserting a step can shift several positions. Restore appends a new draft copied from the selected revision. You can restore an intervening version later.

If another tab saves first, Studio rejects an outdated save, restore or deletion. Use **Save as a separate project** to preserve your changes, or reopen Projects to load the latest version. The short identifier beside each title distinguishes copies.

**Delete project** requires confirmation and removes the entire history. If that project is open, its contents remain in the tab as an unsaved scenario. Deletion cannot remove downloaded files or backups.

## Test requests

Use **Test request** to submit up to 1,000 characters and find matching local workflows by title, workflow summary, step label or expected text. Studio saves each request in plaintext in the local database, separately from projects. Deleting a project leaves requests intact. Leave out secrets and personal data. Select one or more matches and choose **Compose draft**. Studio combines only those workflows in the order shown. They must share a start URL and total at most 80 steps. The page loads once. Each workflow starts where the previous one finished. Studio skips invalid versions and lists valid matches. If you cancel replacement or Studio is busy, choose **Compose draft** in the results without resubmitting. Draft notes identify the exact entries and versions used. Studio validates the combined plan and regenerates the preview locally. Check the sequence and assertions before choosing **Approve test**. If nothing matches, the current plan stays unchanged. It makes no model call and starts no test.

Matching uses a full-text index in the same local database to narrow the search. The index stores each workflow's ID, version and searchable words in plaintext. Studio validates and scores every candidate again, so the index never changes which valid workflows match or how they rank. After any index error, Studio checks every current workflow until it restarts. The skipped count covers only the damaged or unsafe versions Studio checked for that request. A damaged version that the index rules out is not counted, so the number can differ between requests.

## Test memory

Studio remembers how locators behave across approved runs in two tables of the same local database. Memory is plaintext, stays on this computer and never approves, changes or runs a test. There is no screen for it yet.

- `locator_memory` keeps one row per start URL and locator, with its passes, failures, flips, last result and update time. A flip is a result that differs from the previous one. Studio keeps the 5,000 most recently updated rows.
- `approved_repairs` keeps the start URL, the original and replacement locators, the number of approvals and the last approval time. Studio keeps the 1,000 most recently updated rows.

Healthy demo runs, local application runs and completed evaluation attempts update locator counts. Each data row counts separately. A locator counts once per run or data row. It fails only when its step ends with **target not found** or **target not unique**. Steps before a failure count as passes. Studio records nothing for a step that fails for another reason, for a failure without a step number or for `hidden`, `count` and `notCount` checks, which can pass when no element exists. Faulty demo builds, proof packs, replays, cancelled attempts and runs paused for a new screenshot baseline add nothing.

A repair is recorded only when you add a suggested locator and approve that exact draft. Dismissed and edited drafts are not recorded. Studio tracks the 64 most recent suggestions until it restarts, so approving an older one adds nothing.

Memory holds start URLs and locators, including any container text. It never stores field values, page text, traces or raw errors. If a start URL or locator may contain a secret, Studio skips that run or repair. Damaged rows are ignored. If memory cannot be written, the run, evaluation or approval still completes normally. Deleting a project leaves memory in place.

## Workflow graph

Studio keeps a small graph of which saved workflows use each route and locator. Code inside Studio can ask it which current workflows a route or locator change affects. MCP clients can query it with the read-only `impact_graph` tool. See [Read memory from an MCP client](#read-memory-from-an-mcp-client). There is no screen for it yet. The graph is plaintext, stays on this computer and never approves, changes or runs a test.

- `graph_workflows` keeps one row per current project revision or knowledge workflow version, with its source, ID, version and plan digest.
- `graph_references` keeps one row per route or locator that a workflow uses, with its step number, action and either the route or a hash of the locator. Routes are start URLs, stored as step 0, and paths from page URL checks.

A path such as `/items` matches start URLs and page URL checks with that path on any site. A full URL matches that exact start URL, and page URL checks for its path in workflows that start on the same site. Paths from network request checks are not routes.

Each result lists the workflow's source, ID, version and matching step numbers. It also counts recorded failures at those steps, grouped by run kind, cause and failed step. Studio reads the counts from its run history, which keeps the latest 2,000 runs of any plan. Workflows with identical plans share the same failures. A failure recorded without a step number is not counted. If the saved workflow has a linked GitHub issue, the result includes only its repository and number.

The graph is derived from saved workflows and safe to lose. Studio updates it when the database opens and after each project save, restore or deletion and each knowledge save. If an update fails, the save still succeeds and the next successful update repairs the graph. Until then a new workflow can be missing from results. Studio validates every current workflow again before returning it, and leaves out any that contain invalid or sensitive data. These two tables never store step values, notes, page text, titles or issue details.

Three more tables can hold what an application is made of. Code inside Studio can fill them from a local folder. No screen, API or MCP tool starts this yet.

- `graph_nodes` keeps one row per entity and source, with its version. An entity is a `file`, `symbol`, `route`, `api_endpoint`, `db_table`, `agent`, `mcp_tool`, `requirement` or `scenario`.
- `graph_edges` keeps one row per dependency and source, with its version and whether it is `verified` or `inferred`. An edge points from the dependent to what it depends on.
- `graph_file_hashes` keeps one row per indexed file, with its path inside the folder, a hash of its content, its relative imports with the files they lead to, a hash of the folder's path and file list, and the digest of a blueprint file.

The source names what reported the row, and the version is that source's scan number. Code inside Studio can ask what depends on an entity through any number of steps, and can follow only one source or one confidence. A result is verified only when verified edges alone reach it. After a scan, Studio code can remove the source's rows from earlier scans. An entity stays while any edge uses it. Rows that may contain a secret are rejected. Workflow graph updates do not change these tables.

### Workspace index

The indexer reads one folder and never runs its code, opens a network connection or changes a file in it. It reads these formats:

| File | What it adds |
| --- | --- |
| TypeScript and JavaScript | The file, its exported symbols, and the files it imports by relative path. A route registered as `app.get('/orders/:id', handler)` on `app`, `server`, `fastify` or a name ending in `router` adds an inferred `api_endpoint` such as `GET /orders/{id}`. |
| OpenAPI 3 and Swagger 2, in JSON or YAML | One `api_endpoint` per method and path, including the server's base path |
| [Blueprint](blueprint.md) in JSON or YAML | Its agents, its MCP tools, and which agent uses which tool |

Saved scenarios link to the endpoints whose method and path they use, and opening a page counts as a `GET`. These links are inferred, because Studio does not compare the site. A scenario that names a blueprint's digest links to that file, and by inference to its agents.

Files whose hash is unchanged are read but not analyzed again. A changed file updates only its own rows, and a deleted file loses its rows. A row keeps its version until it changes, and so do links from scenarios. Adding or deleting a file also updates the files whose imports then lead somewhere else. The graph describes one folder at a time, so indexing another folder replaces the first.

The indexer skips hidden files and folders, `node_modules`, `dist`, `build` and `coverage`. It does not read `.gitignore`, and it does not follow package imports, `tsconfig.json` path aliases, `export *` names or OpenAPI `$ref` path items. It reports and leaves out symbolic links, files over 2 MiB, OpenAPI files whose paths and servers combine to more than 10,000, malformed files and files with names that may contain a secret. The next run tries those files again. A reported path that may contain a secret is replaced with `[path withheld]`. The database stores names, relative import paths and hashes, never whole files.

## Change impact

`POST /api/impact` reports which saved scenarios a code change can affect and what they do not prove. It accepts requests from the Studio page only, and no screen uses it yet. It only reads the graph and run history, and never creates or updates the database. Without a database, or with one from before the graph existed, no file has coverage. It never runs a test, contacts GitHub or posts a comment. Send one of these, up to 256 KiB:

| Field | Value |
| --- | --- |
| `diff` | The output of `git diff` between two commits, or of a pull request, with its `a/` and `b/` prefixes. Merge diffs are rejected. |
| `files` | Changed files as paths relative to the repository. Use this when the diff is too large. |
| `changedAt` | Optional ISO time of the change. Without it, no change is reported as safe. |

A change can name up to 1,000 different files. Both names of a renamed file count.

The response has a `report` and the same content as `markdown` to review and copy:

- `dependencies` separates what depends on the change through verified links only from what a guess reaches. A workflow can change after its links were indexed, so a scenario is verified only when its current version still names the indexed blueprint that connects it to the change. Every other link from a scenario counts as inferred.
- `scenarios` describes each affected workflow, and `regressionSuite` orders them. Failing ones come first, then verified before inferred, then those with stale evidence.
- `unverifiedFiles` lists changed files that no saved scenario reaches, or that only inferred links reach. A file missing from the graph is listed too.
- `unverifiedEntities` does the same for the changed files' exported symbols, agents and MCP tools, and for the endpoints and routes that depend on those files. A diff does not say which exports changed, so all exports of a changed file are checked.
- `staleEvidence` lists scenarios whose latest local run started before the change or more than 7 days ago, that never ran locally, or whose workflow was deleted. Demo runs do not count. Runs do not record their data row, so a workflow with data rows is always listed. So are scenarios that are not browser tests.

`safe` is true only when `changedAt` is given, nothing is listed as unverified or stale, no affected scenario is failing and no affected plan has a blocking lint finding. Risk is then `low`. It is `high` when a scenario is failing or part of the change has no scenario, and `medium` otherwise.

The report is only as current as the graph, and it does not read your files. Index the folder after the change, or a new export or tool in a file the graph already knows is missing from the report. The indexer does not link scenarios to exported symbols, and its links from scenarios to endpoints are inferred, so today most code changes are reported as not safe.

Studio keeps only the latest report, in memory, until it closes.

## Read memory from an MCP client

Three read-only tools let a local [MCP client](../README.md#read-workflows-and-propose-drafts-from-an-mcp-client) read test memory while Studio is stopped. They read the same local database over standard input and output, open no port and make no HTTP request. They never create, update or migrate the database.

| Tool | Input | Output |
| --- | --- | --- |
| `test_memory` | `source`, `id` and `version` from `list_workflows` | `evaluations` with pass@k and flaky rates, and `failures` grouped by run kind, cause and failed step |
| `locator_health` | Optional `route` (a start URL) and `limit` | `locators` with the route, passes, failures, flips and flip rate, most recently updated first |
| `impact_graph` | Exactly one `route` or `locator` | `workflows` with the source, ID, version, matching steps, failure counts and any issue repository and number |

- Each rate has a `numerator`, a `denominator` and a `value`. The value is `null` when the denominator is 0. The flip rate divides flips by one less than the number of observations.
- Evaluations are reported separately for each target and k. Faulty-build evaluations and cancelled evaluations are left out.
- Demo failures have `mayIncludeFaultyBuilds: true` because Studio does not record which demo runs used the faulty build.
- `locator_health` returns 20 rows by default and accepts a `limit` from 1 to 50. The other tools return at most 20 workflows, and at most 20 failure groups for each workflow, largest first. `truncated` is `true` when more exist.
- Results match the current plan. Workflows with identical plans share the same evaluations and failures, and editing a plan starts a new history.

The counts cover only the rows Studio still keeps: the latest 500 evaluations and 2,000 runs of any plan, and the 5,000 most recently updated locators. `impact_graph` reads the graph from its last successful update.

Results never include step values, page text, notes, issue titles, traces or raw errors. Damaged rows and rows that may contain a secret are left out. If the database is missing, or was last opened by an older version of Studio, the tools return a fixed message. Open Studio and its saved workflow list to prepare it. The tools also refuse a database that another program switched to SQLite's WAL mode, because reading it would create files beside it. Treat returned text as untrusted. No result grants approval to export or run a test.

## Storage and privacy

The loopback server opens a SQLite database when Studio loads the saved workflow list. The default location is `~/.casewright/projects.sqlite`. Set `CASEWRIGHT_DB` to a dedicated file in a private directory to choose a different location. Use `:memory:` for a disposable session. Node 22.15 may print an experimental SQLite warning.

On POSIX systems Studio sets the database file to owner-only read/write permissions (0600) each time it opens the file. All revisions contain plaintext values. Studio checks for common secret patterns and sensitive fields, but cannot detect every secret. Use synthetic data. Saving applies stricter checks than approval or TypeScript export. Projects reject fill, select and value checks on fields labelled Email or Phone, even with synthetic values. Storage errors identify the field or step without repeating the suspect data. Never commit or share the database. To back up history, stop Studio and copy the database to a private location. To recover, point `CASEWRIGHT_DB` at a working copy before starting Studio. **Save plan** and **Import** transfer individual snapshots without project history.

The initial schema uses SQLite user version 1. A newer schema is refused. Browser tests use an in-memory database and restart tests use temporary files.
