# Dashboard

Open **Dashboard** in the Studio header. The link opens a separate window with no
opener, leaving the original editor and unsaved changes in place. **Back to Studio**
loads a separate Studio view in the dashboard window. To resume an unsaved draft,
switch back to the original window.

Connections, Evals and Activity are read-only placeholders. Arrow keys move between
tabs. Radix keeps the selection in React state, so the URL stays at `/dashboard`
and a reload returns to Connections. The server matches the full request URL,
including any query string.

## Offline build and CSP

Run `npm ci` and `npm run build`. The dashboard has its own TypeScript project,
checked by `npm run typecheck`. esbuild bundles React, the shadcn/ui tabs and
cards, and the Recharts helpers into a single production module. Tailwind v4
compiles local styles to CSS. The HTML references only these two same-origin
files. The system font stack needs no downloads.

The shell and both assets inherit the default Studio policy unchanged:

```text
default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'
```

The components come from the [shadcn/ui new-york-v4 registry](https://ui.shadcn.com/r/styles/new-york-v4/tabs.json).
The chart wrapper omits the dynamic style element. Pass values such as
`var(--chart-1)` from the five static chart colors to series fills or strokes.
Avoid scroll-lock components that inject styles. The browser test checks for
CSP violations and off-origin requests on the shell. Run the same checks when
adding the first rendered chart.

## Read boundary

The shell requests no data. Future readers should call `getJson` with an exact
local path and register it in the route map in `src/dashboard-api.ts`. The
server validates Host first. The dashboard guard rejects non-GET methods (405)
and any conflicting Origin or Sec-Fetch-Site header (403) before lookup.
The map is empty, so permitted reads currently return 404. Keep untrusted
values as text and keep approval, export and execution in Studio.

## How the dashboard ships in the Mac, Windows and Linux apps

Each desktop build runs the web build first. The shared `stageStudio()` copies
`dist/build/web`, including `dashboard/index.html`, `app.js`, `app.css` and
`THIRD-PARTY-LICENSES.txt`, into the app resources. Its install step omits dev
dependencies. The bundled browser loads the assets from the same loopback
server as Studio. No build tools or separate dashboard server run on the user's
machine.

The Windows and Linux workflow smoke test opens the packaged dashboard and
checks its heading and CSP. On a Mac, run `npm run package:mac`, launch the
built app and open Dashboard from the header.
