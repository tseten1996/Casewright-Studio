# Casewright Studio design system

**Category:** developer tool, test workbench

This file started as output from the ui-ux-pro-max skill and was adapted to Casewright Studio.
`AGENTS.md` holds the binding interface and safety rules. If the two disagree, follow
`AGENTS.md` and correct this file.

A file at `design-system/casewright-studio/pages/<page>.md` may override this one for a single
page. None exists today. An override can never relax the constraints below.

## Constraints

1. **Offline.** Every page keeps `default-src 'self'`. Load fonts, scripts, styles and icons from
   the same origin. Never use Google Fonts, a CDN or an inline style in HTML.
2. **Human approval.** Approve test is the only primary action on a draft. Export test replaces it
   after approval. Any plan edit returns the test to Draft and withdraws export and execution.
3. **Read-only Dashboard.** Dashboard sends same-origin GET requests only. Its controls navigate,
   filter or change the theme. It has no action that approves, exports, runs or changes data.
4. **Relay logo.** Keep the path data identical in `web/index.html`, `web/favicon.svg` and
   `dashboard/src/components/Logo.tsx`. `tests/brand.test.js` checks this.

## Color

`web/theme.css` is the source of truth. Every token has a value in Dark IDE, the default, and in
Crisp Daylight. Components use tokens, never raw colors or theme names.

| Role | Tokens | Use |
| --- | --- | --- |
| Surfaces | `--ground`, `--panel`, `--deep` | Page, panes and dialogs, fields and code |
| Text | `--ink`, `--ink-2`, `--muted` | Primary, secondary and supporting text |
| Lines | `--line`, `--line-2`, `--control` | Hairlines, button borders, field borders |
| Person | `--accent`, `--accent-ink`, `--accent-soft`, `--focus` | Actions, approval and focus, in amber |
| Machine | `--cool`, `--cool-soft` | Connection, recording, runs in progress and readings, in blue |
| Outcome | `--ok`, `--ok-soft`, `--bad`, `--bad-soft` | Passed, failed, errors, destructive text and diffs |
| Code | `--syntax-*` | Syntax only, never status |
| Dashboard glass | `--glass`, `--glass-strong`, `--glass-line` | Dashboard bar and panels only |

- A primary action is amber. Green never marks an action, because it would read as a passed result.
- Text has at least 4.5:1 contrast. Field borders and focus outlines have at least 3:1.
- Pair every status color with text, an icon or a shape.

## Type

Both fonts are bundled in `web/fonts/`.

- **Host Grotesk** for reading and controls.
- **Atkinson Hyperlegible Mono** for code and measured values, with tabular figures.

| Role | Studio | Dashboard | Use |
| --- | --- | --- | --- |
| Meta | `--text-12` | `text-xs` | Labels, help, code, line numbers |
| Control | `--text-13` | `text-sm` | Buttons, links, supporting prose, subheadings |
| Body | `--text-14` | body default | Reading text and fields |
| Heading | `--text-16` | `text-base` | Section and dialog headings |
| Answer | None | `text-lg` | The line that leads a Dashboard tab |

12px is the smallest size. Fields use 16px on narrow or touch screens, so iOS does not zoom.
Headings use weight 500.

## Spacing and size

Use a 4px step. Prefer multiples of 8px between groups.

| Token | Value | Use |
| --- | --- | --- |
| `--space-1` | 4px | Icon gaps, stacked text |
| `--space-2` | 8px | Between controls |
| `--space-3` | 12px | Within a section |
| `--space-4` | 16px | Pane padding and page gutter |
| `--space-5` | 20px | Dialog padding |
| `--space-6` | 24px | Clearance from the window edge |

| Token | Pointer | Touch | Use |
| --- | --- | --- | --- |
| `--size-sm` | 28px | 44px | Text and icon buttons |
| `--size-md` | 32px | 44px | Buttons |
| `--size-lg` | 40px | 44px | Fields and the buttons beside them |

`@media (pointer: coarse)` raises the sizes, so a desktop pointer keeps its density.

## Shape and depth

- Studio is a full-bleed workbench: square panes that touch, divided by 1px hairlines.
- Use `--radius-md` (6px) for controls and `--radius-lg` (10px) for dialogs and floating panels.
- Studio has no shadows, glows, gradients, glass, hover lift, rounded cards or blurred modals.
- Dashboard may use glass through the `glass` and `glass-strong` classes, which keep an opaque
  fallback. Its panels are square and full-bleed too.

## Layout

| Width | Studio | Dashboard |
| --- | --- | --- |
| 1400px and up | One bar, open rail, two panes that scroll on their own | One bar, tabs, charts in columns |
| 800px to 1399px | Same, with a compact bar | Columns from 1024px |
| Below 800px | Rail starts as one icon row, then the panes stack | Panels stack |

- Keep navigation at five items or fewer. The rail has five: Active scenario, which is the current
  place, and four tools that open dialogs, set apart by a hairline.
- A tool in the icon row keeps its accessible name. The Sidebar button keeps its visible label.
- Wide tables scroll inside their own container. The page never scrolls sideways.

## Hierarchy

Studio follows the task: **define** the scenario, **edit** the steps, **review** the code at the
approval gate, then **run**.

- Show one amber action per state.
- Keep approval state, recording status and Cancel run in view. Never put them in a disclosure.
- Put replay, evaluation, proof and baseline controls in a native `<details>`.
- Lead each Dashboard tab with its answer, then charts, then tables.

## Components

- **Buttons:** `--panel` fill with a `--line-2` border. `.primary` is amber. `.plain` and `.link`
  have no border. Change color on hover, never position or size.
- **Fields:** `--deep` fill, `--control` border, and a visible label.
- **Dialogs:** native `<dialog>` with an opaque panel and a plain `--backdrop`.
- **Disclosures:** native `<details>`, with a summary that says what is inside.
- **Icons:** inline SVG from `icons` in `web/app.ts`, or Lucide in Dashboard. Never emoji or arrow
  characters. Hide decorative icons from assistive technology and name icon-only buttons.
- **Dashboard:** compose from `dashboard/src/components/ui/`.

## Interaction

- Keep a 2px `:focus-visible` outline on every control. Draw it inside where an edge would clip it.
- Limit motion to color and opacity changes of about 120ms to 140ms. Turn it off under
  `prefers-reduced-motion`.
- Return focus after a dialog closes or a list update replaces the focused control.

## Before you finish

- [ ] Check 375px and 1440px in Dark IDE and Crisp Daylight.
- [ ] No sideways page scroll at 320px.
- [ ] Keyboard focus is visible and never hidden behind the bar.
- [ ] Touch targets are 44px on a coarse pointer.
- [ ] Reduced motion works.
- [ ] The network panel shows same-origin requests only. Dashboard sends only GET.
- [ ] `npm run check` passes.
