# aspio-business-app-qa-checklist

Aspio Business App QA Checklist — a Vite + TypeScript + Tailwind app with an
optional Firebase backend for shared, real-time team sync. The app opens on a
shared Bug Tracker; the original QA checklist is one click away in the top bar.

The tracker works offline/local-first. When Firebase is configured and a user
signs in with an `@aspio.se` Google account, tracker bugs and their screenshots
are shared with the team through Firestore and Firebase Storage. The checklist
still works fully offline/local-only: tests, notes, logged bugs, new-feature
issues, labels and sign-off fields sync through Firestore, while checklist
screenshots stay in this browser's IndexedDB.

## Pages and URLs

The app uses hash links only (no server-side routing):

| URL | Page |
| --- | --- |
| `/` or `#tracker` | Bug Tracker (landing page) |
| `#checklist` or `#check` | Main QA checklist |
| `#features` | New features checklist |
| `#lastweek` | Last week's changes |
| `#develop` | Develop branch checks |
| `#marketplace` | Marketplace checks |

The shared top bar switches between **Bug tracker** and **QA checklist** and
also exposes Add bug (`B`), Export, theme, account and admin/MCP settings (the
MCP panel is only shown to the admin account).

## Development

```bash
npm install
npm run dev       # start the Vite dev server
npm run typecheck # TypeScript only
npm run build     # DOM check + app/API type-check + production build to dist/
npm run preview   # serve the production build
npm run verify    # DOM check + app and API type-checks (good CI/pre-push gate)
```

`npm run build` also runs `scripts/check-dom.mjs`, which fails if `index.html`
has duplicate IDs or if any file under `src/` references an element ID that
does not exist. That turns startup crashes such as `$(...).onchange` on a
missing element into a build error instead of a blank production page.

> Firebase SDK 11 is pinned on purpose: newer SDKs require Node 24, while this
> project targets Node 22.

## Project structure

```text
index.html               static shell (IDs checked against src/ at build time)
src/main.ts              app bootstrap, page rendering and event wiring
src/tracker.ts           shared bug tracker (local-first + Firestore/Storage)
src/tracker.css          tracker and shared top-bar styles
src/backend.ts           auth gate, account bar and sync status UI
src/sync.ts              Firestore read/write + realtime sync
src/mcp.ts               admin-only MCP key panel
src/firebase.ts          Firebase app/auth/Firestore/Storage initialisation
src/data/                static checklist content
  checklist.ts           main checklist + release sign-off groups
  features.ts            new-feature checklist
  last-week.ts           last week's changes
  develop.ts             develop-branch checks
  marketplace.ts         marketplace checks
  types.ts               shared data shapes
src/lib/dom.ts           escaping, querySelector, step parsing, label hues
src/lib/images.ts        screenshot shrink + IndexedDB storage
src/lib/storage.ts       tracker screenshot upload/delete helpers
api/mcp.ts               hosted MCP endpoint (Vercel function)
firestore.rules          Firestore ACL (Aspio account check)
storage.rules            Firebase Storage ACL for tracker screenshots
scripts/check-dom.mjs    DOM contract check run by build/verify
```

## Firebase setup

The project is already wired for Firebase project `test-project-da21e`
(`.firebaserc`, `firebase.json`, `firestore.rules`, `storage.rules`). Complete
these console steps once:

1. Open the [Firebase console](https://console.firebase.google.com/project/test-project-da21e/overview).
2. **Firestore Database** → *Create database* → start in **production mode**
   and pick a region close to the team.
3. **Storage** → *Get started* → create the default bucket in the same region.
   Shared tracker screenshots need Storage; the Firebase project must be on a
   plan that allows it (Blaze). If Storage is unavailable the tracker still
   works, but screenshots stay on each device.
4. **Authentication** → *Get started* → **Sign-in method** → enable **Google**
   and choose a support email.
5. **Authentication** → *Settings* → **Authorized domains**. `localhost` is
   added by default. Add the production domains you will use, e.g.
   `test-project-da21e.web.app`, `test-project-da21e.firebaseapp.com`, and any
   custom domain.
6. **Project settings** → *Your apps* → Web app → copy the config values into
   `.env.local` (see below).
7. Deploy the security rules:

   ```bash
   npx firebase login
   npm run deploy:rules
   ```

`firestore.rules` and `storage.rules` only allow verified Google accounts whose
email ends in `@aspio.se` (plus the documented individual exception). Storage
cannot call Firestore functions, so `storage.rules` repeats the same check
inline. The app also enforces the domain client-side and signs out any other
account.

### Environment variables

Copy the template and fill in the web app config (or create `.env.local`
manually):

```bash
cp .env.example .env.local
```

```dotenv
VITE_FIREBASE_API_KEY=...
VITE_FIREBASE_AUTH_DOMAIN=test-project-da21e.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=test-project-da21e
VITE_FIREBASE_STORAGE_BUCKET=test-project-da21e.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=...
VITE_FIREBASE_APP_ID=...
VITE_USE_FIREBASE_EMULATORS=false
VITE_FIREBASE_DISABLED=false
```

`.env.local` is gitignored. Never commit real project credentials.

Useful switches:

| Variable | Effect |
| --- | --- |
| `VITE_FIREBASE_DISABLED=true` | Force local-only mode. No sign-in gate, no sync. |
| `VITE_USE_FIREBASE_EMULATORS=true` | Connect to the local Auth/Firestore/Storage emulators. Only honored by `npm run dev`; production builds ignore it. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Server-only. Service-account JSON for the `/api/mcp` function. Never expose it in the browser. |

If the `VITE_FIREBASE_*` values are missing, the app automatically runs in
local-only mode and shows a "Local only" chip. Existing localStorage data is
untouched.

### Local emulators

```bash
npm run emulators
# in another terminal, with VITE_USE_FIREBASE_EMULATORS=true in .env.local
npm run dev
```

The Auth emulator runs on `127.0.0.1:9099`, Firestore on `127.0.0.1:8080`,
Storage on `127.0.0.1:9199`, and the emulator UI on `http://127.0.0.1:4000`.
The Firestore and Storage emulators require Java 11+ on the machine. Sign-in
uses the emulator's fake Google account chooser; use an `@aspio.se` email there.

### Deploy

Firebase Hosting:

```bash
npm run deploy   # build + deploy Hosting and Firestore/Storage rules
```

Or separately:

```bash
npm run build
npx firebase deploy --only hosting
npm run deploy:rules
```

### Vercel

`vercel.json` uses the default Vercel pipeline: `npm run build` produces the
static app in `dist/`, and the hosted MCP endpoint in `api/mcp.ts` is
auto-detected as a serverless function. The project targets Node 22
(`engines.node`), matching Firebase SDK 11.

1. Import the repository into Vercel and keep the repository root as the
   project root. No dashboard build/output overrides are needed.
2. Add these **Environment Variables** (Production and Preview) before the
   first deploy:
   - `VITE_FIREBASE_API_KEY`
   - `VITE_FIREBASE_AUTH_DOMAIN`
   - `VITE_FIREBASE_PROJECT_ID`
   - `VITE_FIREBASE_STORAGE_BUCKET`
   - `VITE_FIREBASE_MESSAGING_SENDER_ID`
   - `VITE_FIREBASE_APP_ID`
   - `VITE_USE_FIREBASE_EMULATORS=false`
   - `FIREBASE_SERVICE_ACCOUNT_JSON` — full service-account JSON on one line,
     used only by `/api/mcp`
3. `VITE_*` values are inlined at build time, so changing them requires a new
   deployment.
4. In Firebase Console → Authentication → Settings → **Authorized domains**,
   add the Vercel production domain (for example
   `aspio-business-app-qa-checklist.vercel.app`) and any custom domain.
5. Deploy. `firebase-admin` is a runtime dependency because the API function
   imports it; keep it in `dependencies`, not `devDependencies`.
6. Optional: verify locally before pushing with `npm run build`.

Static assets under `/assets/*` are served directly from `dist/`; no SPA
rewrite is configured because the app switches pages client-side without URL
routing.

## How sync works

Firestore layout:

```text
qaRuns/current
  tests/{testId}      status, notes, done[], updatedBy, updatedAt
  bugs/{bugId}        title, severity, area, steps, expected, actual, link
  issues/{issueId}    title, details, severity, link, labels[]
  tracker/{uuid}      bugId, seq, title, sev, status, labels[], date, desc,
                      notes, shots[], deleted, createdAt, updatedAt, updatedBy
  meta/settings       labels[], tester, build, date, decision, pmNotes, featureName
  meta/tracker        next human-friendly tracker number (transaction counter)
```

- One document per test (and per tracker bug) keeps concurrent edits small and
  conflict-free at the field level.
- The tracker is local-first: every bug is cached in `localStorage` under
  `aspio-qa-tracker` so the landing page paints instantly and works
  signed-out/offline.
- Tracker identity is a UUID. The human-friendly `seq` number is reserved on the
  server in a Firestore transaction; until that succeeds (offline/signed-out)
  the UI shows a short UUID and backfills `seq` when the connection returns.
- Tracker screenshots are shrunk into IndexedDB first, uploaded to Firebase
  Storage under `tracker/current/{bugId}/{imageId}.jpg`, and the download URL is
  stored on the bug document. Failed uploads stay in `pendingShots` and retry on
  reconnect. Removing a bug also removes its Storage images.
- Deletes are soft tombstones (`deleted: true` + `updatedAt`) so the deletion
  propagates and a stale device cannot resurrect the bug. Clients write the
  tombstones through the same per-bug path.
- On sign-out the app flushes dirty tracker writes, then clears the local
  tracker cache so team bugs are not left on a shared computer. Checklist data
  is untouched.
- On first sign-in, if the shared run does not exist, this browser's existing
  checklist and tracker bugs are imported automatically (the tracker sequence
  counter is advanced past any imported numbers).
- Before any shared data can replace local data, a one-time backup is written to
  `localStorage` under `aspio-qa-pre-sync-backup`.
- The app waits for the first **server** snapshot before treating remote data as
  authoritative, so an empty local Firestore cache cannot wipe local work.
- Checklist screenshots remain in IndexedDB (`aspio-qa-shots` / store `s`). Bug
  and issue records merge the local screenshot IDs back in after each remote
  update; those images are never uploaded.
- Firestore offline persistence is enabled, so edits made while briefly offline
  are queued and sent when the connection returns.
- The checklist Reset button clears the shared run's tests, bugs and issues for
  everyone; labels, sign-off fields and tracker bugs are kept.

## Rollback

The pre-Vite app is preserved in the `pre-vite-migration` branch (local and
remote). To inspect or restore it:

```bash
git show pre-vite-migration:index.html
git checkout pre-vite-migration -- index.html css/style.css js/app.js
```

For a local-only session without changing files, set
`VITE_FIREBASE_DISABLED=true` in `.env.local` and restart the dev server.
