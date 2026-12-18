# Local use and responsible reporting

Casewright Studio is a single-user development tool. Keep the server bound to `127.0.0.1`. Do not publish it through a tunnel, proxy or shared host. Local processes and other software with access to this account are inside the trust boundary. The review token links an action to a plan revision and does not authenticate a person.

## Before recording or exporting

- Use only applications you are authorized to test, with synthetic data and disposable test accounts. Never record a sign-in flow or live transaction.
- Delete raw recordings when finished. Local files, exports, browser downloads and temporary test reports may contain literal values. The importer masks some sensitive fields but cannot detect every secret.
- Treat imported steps, plans and model suggestions as untrusted. Check the destination, action order and every assertion before running an exported test. Reproduce failures instead of weakening the check.
- Model requests are off by default. Review the payload and provider's terms before opting in. The configured endpoint may charge for requests or retain prompts.
- Run only the bundled form inside Studio. For real applications, run reviewed specs with restricted credentials in your existing isolated environment.

## Report a concern

Use the repository's private vulnerability reporting channel if enabled. If it is unavailable, ask the maintainers for a private contact method without posting the details publicly. Remove tokens, private URLs, recordings and personal information from reproductions.
