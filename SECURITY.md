# Local use and responsible reporting

Casewright Studio is a single-user development tool. Keep the server bound to `127.0.0.1`. Local processes and other software with access to this account are inside the trust boundary. The review token links an action to a plan revision and does not authenticate a person.

The only supported remote access is through one private HTTPS proxy you control, such as `tailscale serve`, named in `CASEWRIGHT_TRUSTED_ORIGIN`. Never use `tailscale funnel` or any public tunnel. Studio has no authentication. Anyone who can reach that URL can drive the workspace. Restrict access to your own devices with tailnet ACLs or grants before enabling Serve. Turn it off with `tailscale serve reset` (this clears all Serve routes on the device).

## Before recording or exporting

- Use only applications you are authorized to test, with synthetic data and disposable test accounts. Never record a sign-in flow or live transaction.
- Delete raw recordings when finished. Local files, exports, browser downloads and temporary test reports may contain literal values. The importer masks some sensitive fields but cannot detect every secret.
- Treat imported steps, plans and model suggestions as untrusted. Check the destination, action order and every assertion before running an exported test. Reproduce failures instead of weakening the check.
- Treat [Agentic Blueprints](docs/blueprint.md) as untrusted plaintext. Never put secrets in one. The secret check misses some forms, and exported JSON and Markdown are not encrypted. Approval records a review of one version and does not make its text safe to follow.
- Blueprint [contract checks](docs/blueprint.md#contract-checks) run generated files on this computer after approval and a separate confirmation. The main protection is that Studio runs only its fixed templates, with blueprint text as data. Node's permission model also denies file writes, child processes and reads outside a temporary folder, but it does not restrict network access in Node 22 and is not a sandbox for malicious code. A pass covers the generated contracts, not your handlers. Review a scaffold's code before you run it yourself.
- [Saving a scaffold](docs/blueprint.md#save-the-scaffold) writes one new folder after approval, passing checks and a review of the destination. It refuses links and existing paths, and never installs packages or runs the saved files.
- Model requests are off by default. Review the payload and provider's terms before opting in. The configured endpoint may charge for requests or retain prompts.
- Only enable `CASEWRIGHT_APP_ORIGIN` for an app you control on a dedicated loopback port. Confirm the process listening there before each run. Another process could reuse the port. The entire origin is in scope, including its APIs.
- Use a disposable database and disable live integrations, outbound proxies and production access in the target app. The browser controls cannot restrict the app’s own server-side actions. A worker is not a VM or a firewall. Never use it to inspect hostile sites. See the [runner limits](docs/runner.md#local-application-runs).

Treat connected-app intake as untrusted even after screening. Review the text before submitting it. Confirming delivery deliberately sends data outside your machine through Composio. Check the configured issue, who can read it, and the exact PR Proof Pack summary for sensitive details before each send. Only the reviewed summary text is posted. A change to that text requires fresh confirmation.

## Report a concern

Use the repository's private vulnerability reporting channel if enabled. If it is unavailable, ask the maintainers for a private contact method without posting the details publicly. Remove tokens, private URLs, recordings and personal information from reproductions.
