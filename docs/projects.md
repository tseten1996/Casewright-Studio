# Local projects

The editor starts on the example. Choose **Projects** to reopen a saved scenario after a restart. Save before opening another project, importing or leaving the tab. A new test, import or example starts a separate unsaved scenario. Model suggestions stay with the current project until you save them or discard the changes.

## History and conflicts

**Save revision** records a valid plan, its requirement, notes, save time and current review status. If you ran the approved plan, the latest completed outcome for that approval is included as a short label. Save again after a run to record it. Identical plans may have different review statuses. No approval tokens, model configuration or raw reports are stored. A historical Approved label grants no permissions.

The revision picker shows the newest first. Changes are compared by field and step position. A minus marks the old value and a plus marks its replacement. Inserting a step can shift several positions. Restore appends a new draft copied from the selected revision. You can restore an intervening version later.

If another tab saves first, Studio rejects an outdated save, restore or deletion. Use **Save as a separate project** to preserve your changes, or reopen Projects to load the latest version. The short identifier beside each title distinguishes copies.

**Delete project** requires confirmation and removes the entire history. If that project is open, its contents remain in the tab as an unsaved scenario. Deletion cannot remove downloaded files or backups.

## Storage and privacy

The loopback server opens a SQLite database on the first project operation. The default location is `~/.casewright/projects.sqlite`. Set `CASEWRIGHT_DB` to a dedicated file in a private directory to choose a different location. Use `:memory:` for a disposable session. Node 22.15 may print an experimental SQLite warning.

All revisions contain plaintext values. Studio checks for common secret patterns and sensitive fields, but cannot detect every secret. Use synthetic data. Never commit or share the database. To back up history, stop Studio and copy the database to a private location. To recover, point `CASEWRIGHT_DB` at a working copy before starting Studio. **Save plan** and **Import** transfer individual snapshots without project history.

The initial schema uses SQLite user version 1. A newer schema is refused. Browser tests use an in-memory database and restart tests use temporary files.
