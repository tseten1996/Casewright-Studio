# Local use and responsible reporting

Casewright Studio is a single-user development tool. Keep the server bound to `127.0.0.1`. Do not publish it through a tunnel, proxy or shared host. Local processes and other software with access to this account are inside the trust boundary. The review token links an action to a plan revision and does not authenticate a person.

## Before recording or exporting

- Use only applications you are authorized to test, with synthetic data and disposable test accounts. Never record a sign-in flow or live transaction.
- Delete raw recordings when finished. Local files, exports, browser downloads and temporary test reports may contain literal values. The importer masks some sensitive fields but cannot detect every secret.
- Treat imported steps, plans and model suggestions as untrusted. Check the destination, action order and every assertion before running an exported test. Reproduce failures instead of weakening the check.
- Model requests are off by default. Review the payload and provider's terms before opting in. The configured endpoint may charge for requests or retain prompts.
- Only enable `CASEWRIGHT_APP_ORIGIN` for an app you control on a dedicated loopback port. Confirm the process listening there before each run. Another process could reuse the port. The entire origin is in scope, including its APIs.
- Use a disposable database and disable live integrations, outbound proxies and production access in the target app. The browser controls cannot restrict the app’s own server-side actions. A worker is not a VM or a firewall. Never use it to inspect hostile sites. See the [runner limits](docs/runner.md#local-application-runs).

## Report a concern

Use the repository's private vulnerability reporting channel if enabled. If it is unavailable, ask the maintainers for a private contact method without posting the details publicly. Remove tokens, private URLs, recordings and personal information from reproductions.
