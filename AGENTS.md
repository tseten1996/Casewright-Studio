# Agent guide

Casewright Studio is the local workbench for architecting and verifying agentic software.
Today it is a single-user workspace that turns QA requirements and Playwright recordings
into reviewed tests, and maps agentic applications as reviewed blueprints that it can turn
into checked starter projects. These rules apply to every change, whether you are building or
reviewing. When a rule and the code disagree, report it in the pull request.

## Safety invariants

These are non-negotiable. A change that weakens one is wrong even if the tests pass.

- **Loopback only.** `src/server.ts` listens on `127.0.0.1`. `CASEWRIGHT_TRUSTED_ORIGIN`
  is an explicit opt-in that accepts one private HTTPS origin, validated in
  `src/trusted-origin.ts`. It never changes the bind address.
- **Human approval first.** A human must approve the current version of a test or blueprint
  before export or execution. This includes running scaffold checks and writing a scaffold to disk,
  which each need their own confirmation. Any edit clears approval. Agents and MCP clients can
  propose drafts but cannot approve, export, check, save or run them.
- **Untrusted data.** Treat imports, recordings, model output and MCP proposals as
  untrusted. Validate them on the server and render them as text.
- **No secrets.** Keep credentials and private data out of plans, prompts, logs,
  screenshots and committed files. Use synthetic data in tests and examples.

Read the safety model in `docs/workflow.md` and the reporting guidance in `SECURITY.md`
before changing approval, execution, network or storage behavior.

## Architecture

| Path | Stack and role |
| --- | --- |
| `src/` | Node.js and TypeScript. Loopback HTTP server, plan validation and compiler, runners, MCP server and dashboard API |
| `web/` | Main Studio workspace in plain TypeScript and DOM: `web/index.html`, `web/app.ts`, `web/style.css`, with shared colors in `web/theme.css`. No React |
| `src/blueprint.ts`, `src/blueprint-api.ts`, `web/blueprint.ts` | Agentic blueprints: validation and findings, the approval and export gate, and the Blueprint view. `docs/blueprint.md` describes the format |
| `src/scaffold.ts`, `src/scaffold-checks.ts`, `src/scaffold-save.ts` | Scaffolds from approved blueprints: generated files, contract checks, and the reviewed save to a new folder |
| `dashboard/` | Separate read-only React app with Tailwind CSS v4, Radix UI and Recharts: `dashboard/src/main.tsx`, `dashboard/src/styles.css` |
| `desktop/` | Mac, Windows and Linux packaging around the same server |
| `tests/`, `e2e/` | Node tests and Playwright browser tests |

- Keep the two frontends separate. React, Tailwind and Radix stay in `dashboard/`.
- Keep the dashboard read-only. Approval, export and execution belong in the workspace.
  `docs/dashboard.md` explains how to add a reader to `src/dashboard-api.ts`.
- `tsconfig.json` covers everything except `dashboard/`, which has its own strict
  project in `dashboard/tsconfig.json` with the `@/*` alias for `dashboard/src/`.
- `build.js` replaces `dist/build/` on every build. Edit the sources, never the output.

### Content Security Policy

`src/server.ts` sends this policy by default:

```text
default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'
```

- Load scripts, styles, fonts and images from the same origin. Put them in files, not in
  inline `<script>`, `<style>` or `style` attributes in HTML.
- Avoid libraries that inject style elements or fetch remote assets.
- The workspace page also allows `data:` images, and the bundled sample form at `/demo`
  allows inline code. Do not extend either exception to other pages.

## Interface rules

Match the existing interface. Reuse its variables, classes and components before adding
new ones.

- **Tokens:** `web/theme.css` holds the color tokens for both frontends. Give every token a
  value in both themes. `dashboard/src/styles.css` maps them to its `--color-*` theme names.
- **Themes:** Dark IDE is the default. Crisp Daylight is an explicit choice. Both remap the
  same semantic tokens, so components never name a theme. The operating system preference
  does not choose the theme.
- **Palette:** Dark IDE sets pale ink on three graphite surfaces: `--ground` for the page,
  `--panel` for panes and dialogs, and `--deep` for fields and code. Crisp Daylight gives the
  same three roles their own light values.
- **Signals:** amber marks people: actions, focus and approval. Cool blue marks machines:
  connection, recording, runs in progress and readings. Reserve the outcome tokens, green
  and crimson, for outcomes, errors, destructive text and diffs.
- **Syntax colors:** code may use a separate syntax token group with its own hues, including
  greens and reds. Syntax tokens must never signal status, and outcome tokens must never
  color syntax.
- **Type:** Host Grotesk for reading and controls. Atkinson Hyperlegible Mono for measured
  values and code. Both fonts are bundled in `web/fonts/` with their licenses. Do not load
  fonts from another origin.
- **Shape:** square, edge-to-edge panes. 10px radius (`--radius-lg`) for dialogs and other
  floating panels, and 6px (`--radius-md`) for controls.
  Give form fields the control border, `--control` or `--color-input`, which keeps at least
  3:1 contrast on a panel.
- **Workspace structure:** a full-bleed workbench with one compact bar, a collapsible left
  rail, and edge-to-edge panes divided by 1px hairlines. Do not nest pane cards or round
  them. Keep native `<dialog>` modals.
- **Dashboard components:** compose from `dashboard/src/components/ui/`.
- **Logo:** the mark is drawn inline in `web/index.html` and `dashboard/src/components/Logo.tsx`
  with `currentColor` and theme variables, and with fixed colors in `web/favicon.svg`. Keep
  the path data identical in all three.
- **Decoration:** separate panes with 1px hairline borders. Add no gradients, glows, glass,
  textures, decorative shadows, side-stripe accents on rounded boxes, eyebrow labels or emoji
  icons. One exception: Dashboard surfaces may use `--glass`, `--glass-strong` and `--glass-line`
  through the `glass` and `glass-strong` classes in `dashboard/src/styles.css`, which keep an
  opaque fallback. Studio has no glass.
- **Motion:** limit it to short state transitions, and honor `prefers-reduced-motion`.
- **Copy:** name the action or state plainly. Leave out filler, slogans and hype.
- **Dependencies:** do not add a UI library when existing code or the platform will do.

### Impeccable standards

Studio and Dashboard are Operate surfaces in the terms of the Impeccable design skill: people
are in the middle of a task, so familiar patterns, density and consistency come first. The
skill is optional guidance for authors, not a project dependency.

- **Distill:** give each view one primary action. Disclose secondary options progressively.
- **Layout:** group related items by proximity and alignment before adding a container.
- **Colorize:** compose each theme on its own surfaces and check its contrast. Do not invert
  one theme to get the other.
- **Polish:** complete the hover, focus, active, disabled, loading, empty and error states
  that apply, and check narrow widths.

### Accessibility

Meet WCAG 2.2 AA and preserve the behavior in `docs/accessibility.md`.

- Keep `:focus-visible` outlines visible and every control operable from the keyboard.
- Restore focus after a dialog closes, and after a list update replaces or removes the
  focused control.
- Announce results and state changes through the existing live regions. Keep the
  announcements short.
- Keep contrast sufficient, and do not convey state by color alone.
- Keep the `@axe-core/playwright` checks passing, including those in
  `e2e/dashboard.spec.js` and `e2e/proof.spec.js`.

## Code rules

- Prefer small, cohesive modules. Look for an existing helper before writing one.
- Add an abstraction only when current code needs it. Skip speculative options,
  pass-through wrappers and configuration nobody asked for.
- Remove dead code and duplicate helpers that your change creates.
- Use early returns instead of deep nesting.
- Comment on why, not what. Omit boilerplate comments.
- Keep `.js` import paths in TypeScript under `src/`, `web/` and `tests/`.
- Stay within the issue's scope. Leave unrelated refactors and formatting out of the diff.
- For a new action or assertion, follow the checklist in `CONTRIBUTING.md`.

## Commands

| Command | Use |
| --- | --- |
| `npm run typecheck` | Check both TypeScript projects |
| `npm test` | Build, then run the Node tests |
| `npm run test:e2e` | Build, then run the Chromium tests |
| `npm run check` | Run typecheck, Node tests and Chromium tests in sequence |

Run `npm ci` first, and `npx playwright install chromium` if Chromium is missing.
If port 4387 is busy, use `CASEWRIGHT_TEST_PORT=14387 npm run check`.

## Before you finish

- Add or update tests for changed behavior, including a rejected input where one applies.
- Update the matching page in `docs/` when user-visible behavior changes.
- Run `npm run check`. Report any failure or skipped check in the pull request.
