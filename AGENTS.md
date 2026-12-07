# AGENTS.md

## Commands
- Use Node 22.x (`engines.node`). Firebase JS SDK is pinned to v11 — newer SDKs require Node 24.
- `npm run verify` — the pre-push gate: `check:dom` + app `tsc` + API `tsc`. There is no test suite or linter.
- `npm run build` — `verify` then Vite build to `dist/`.
- `npm run dev` — Vite on :5173.
- `npm run emulators` — Auth :9099, Firestore :8080, UI :4000. Requires Java 11+; set `VITE_USE_FIREBASE_EMULATORS=true` (honored only in dev).
- `npm run deploy` — build + Firebase Hosting + Firestore rules. Vercel builds `dist/` and auto-detects `api/mcp.ts`; keep `firebase-admin` in `dependencies`.
- Firebase console setup, env vars, and deploy details live in `README.md`.

## Architecture
- Vanilla TypeScript + Vite, no framework or router. `index.html` is the hand-written shell; `src/main.ts` holds rendering, event wiring, client state, and PDF/CSV/print export, and is deliberately terse. Static checklist data is in `src/data/`; DOM and screenshot helpers are in `src/lib/`.
- Pages are static `<div id="pg*">` panels toggled by `showPage()` in `main.ts`, plus a dynamically injected MCP panel. When adding/renaming a page, update `index.html`, `showPage()`, the export lists (`rows`, `drawScope`, `openExp`), and `showMcpPanel()` in `src/mcp.ts` — it hides page IDs explicitly.
- Tests/notes/meta persist in localStorage (`aspio-qa-checklist-v1`, etc.); screenshots live only in IndexedDB (`aspio-qa-shots`, store `s`) and are never uploaded. Firestore sync is optional and writes per-test docs under `qaRuns/current`.
- Test IDs in `src/data/*` are persistence and Firestore keys. Add new IDs; never rename existing ones.
- Sync starts only when Firebase env vars are present; missing config or `VITE_FIREBASE_DISABLED=true` means local-only. The first **server** snapshot is authoritative — keep the `fromCache` guard, or local work can be wiped. Preserve local screenshot IDs when remote bugs/issues update (`mergeLocalImgs`).
- Access control is duplicated: `src/backend.ts` (`ALLOWED_DOMAIN` + individual exception) and `firestore.rules` (`isAspio()`); MCP admin is separately hardcoded in `src/mcp.ts` (`MCP_ADMIN`) and `firestore.rules` (`isMcpAdmin()`). Change all copies together.
- Hosted MCP endpoint is `api/mcp.ts` (Vercel function, JSON-RPC, bearer/query token, SHA-256 hash in `mcpKeys/singleton`). Admin UI is `src/mcp.ts` (injects its tab/panel; token in localStorage `aspio-mcp-key`). `FIREBASE_SERVICE_ACCOUNT_JSON` is server-only — never prefix it with `VITE_`.

## Gotchas
- The build fails if `index.html` has duplicate IDs or `src/` references a literal `#id` not declared in `index.html` or dynamically via `.id = "..."`/HTML strings (`scripts/check-dom.mjs`). Run `npm run verify` after DOM changes.
- Almost all rendering uses `innerHTML`; escape interpolated values with `esc()`/`escapeHtml()` (or use `textContent`). `main.ts` imports `esc` from `src/lib/dom.ts`; `backend.ts` and `mcp.ts` have local copies.
- No formatter or linter is configured. Do not reformat `main.ts` wholesale; preserve its compact style. Tailwind only provides base CSS; real styles are in `src/app.css` and `src/backend.css`.
- PDF export depends on jsPDF from the CDN `<script>` in `index.html` (`window.jspdf`). Don’t assume PDF works offline if the CDN is blocked.
- `.env.local` is gitignored; use `.env.example`. The checked-in Firebase project is `test-project-da21e`. The pre-Vite app lives on the `pre-vite-migration` branch, not in `js/app.js`.
