# ServerDock Cloud — Final Report

Date: 2026-12-29
Repo: https://github.com/tx-14/serverdock-cloud (public)

## Original architecture (verified)

ServerDock 1.0.0-beta.7 is a Fabric **client-only** mod for Minecraft 1.21.11
(Java 21, Loader ≥0.18.2) shipped only as a jar — no source project was found on
this machine (searched D:\project, Documents, Desktop, Downloads, D:\file).
Analysis was done by decompiling the jar with CFR 0.152 and mapping intermediary
names to Yarn 1.21.11+build.6. Core design: `ClientFrame` snapshots of
`MinecraftClient` fields, `Sessions.park/resume`, `ContextScope` frame swapping
on the main thread, per-session resource-pack loaders, external Workspace API
(`parkForWorkspace/findForWorkspace/resumeFromWorkspace`).

## New architecture (implemented)

- **Backend** (`backend/`, zero-dependency Node): REST session registry with
  bearer-token auth, per-client isolation, validation, in-memory store with
  optional JSON-file persistence. Endpoints: `GET /health`,
  `POST /api/v1/sessions/register`, `GET /api/v1/sessions`,
  `GET /api/v1/sessions/{id}`, `POST …/resume`, `POST …/disconnect`,
  `POST …/heartbeat`, `DELETE …/{id}`.
- **Remote worker** (`worker/`, minecraft-protocol 1.68): independent Minecraft
  protocol client process (offline or legitimate Microsoft auth via env refresh
  token, never logged), exponential-backoff reconnect, backend heartbeats.
- **Fabric mod** (`mod/`): reconstructed from the decompiled jar
  (intermediary→Yarn rename, Loom project for MC 1.21.11) plus `CloudSync`
  (async metadata mirror: register on park, heartbeat in tick, status in the
  sessions screen) and a Cloud Connection section in Settings (enable toggle,
  backend URL, local token in `serverdock.properties`). Original parking/resume
  behaviour and GUI preserved.

## Files created/modified

Created: `backend/{package.json,server.mjs,server.test.mjs}`,
`worker/{package.json,package-lock.json,worker.mjs,worker.test.mjs}`,
`mod/` full Loom project (build.gradle, gradle.properties, settings.gradle,
wrapper, resources from the original jar, 34 decompiled+renamed sources with
cloud additions), `DESIGN.md`, `README.md`, `.gitignore`, this report.
Modified (in reconstructed sources): `Sessions.java` (cloud hooks + CFR `v0`
fix), `DockConfig.java` (cloud settings), `SettingsScreen.java` (cloud section),
`ActiveServersScreen.java` (cloud status text). Original jar untouched.

## Render resources created

One resource, free plan, workspace `tea-dcomcjuc6qcc738m3lb0`:

- Web service `serverdock-cloud-backend` (`srv-dcpsjaajnfac73fnvcs0`), plan
  **free**, region Oregon, runtime Node, rootDir `backend`, branch `main`.
- Deployment URL: **https://serverdock-cloud-backend.onrender.com**
- Env var `BACKEND_API_TOKEN` set via Render REST API (value stored locally in
  `~/.config/serverdock-cloud/backend-token.txt` and User env
  `SERVERDOCK_CLOUD_TOKEN`; never printed/committed).

Not created (by design/cost): Postgres, Key Value, worker service, paid plans.

## Backend health status

- `GET /health` → `{"ok":true,...}` (verified live).
- Deployed API smoke test (real HTTPS): register → list → delete all succeeded
  (worker-origin session). Second deploy (after token set) is `live`.

## Fabric build status

**SUCCESS** — Loom build (Fabric 1.21.11, Yarn 1.21.11+build.6, Java 21, Loom 1.15.5) completed cleanly on 2026-12-29. All 34 decompiled+renamed sources compiled; remapped JAR produced at `mod/build/libs/`.

## Tests performed and actual results

- Backend unit/integration (local `node --test`): **5/5 pass** — health public,
  auth rejection, full register→list→get→resume→heartbeat→disconnect→delete,
  validation, worker origin.
- Worker integration (local offline-mode protocol server): **2/2 pass** —
  holds an independent session ≥2s; registers itself in the backend as
  origin=worker/status=connected. (Two real bugs were found and fixed during
  testing: `playerJoin` event instead of `login` in minecraft-protocol 1.68,
  and the test server's `'online-mode': false` option name.)
- Deployed backend smoke test: **pass** (see above).
- Online/Microsoft-auth worker login: **not tested** (no credentials used).

## Do sessions survive Minecraft closure?

- Local parked sessions: **No** — unchanged from the original mod; closing the
  game disconnects them. CloudSync only reports `disconnected`.
- Remote worker sessions: **Yes, while the worker process runs** — the worker
  owns its own TCP connection, independent of the PC. On Render's free web
  plan the process spins down after 15 min idle, so continuity is best-effort;
  continuous presence needs a paid always-on instance (~$7/mo, not purchased).

## Do sessions survive PC shutdown?

Only via the remote worker (# above). A TCP connection cannot be transferred
between machines; takeover = worker fresh login after local close, and local
resume = worker quits first, then the local client logs in fresh. The backend
alone stores metadata and keeps nothing connected.

## Known limitations

- Render free tier: web/Postgres/KeyValue/static only (workers are paid),
  15-min spin-down, ephemeral filesystem (no persistent disks), 750 free
  instance-hours/month, possible suspension for high service-initiated traffic.
- Worker: protocol-level client (no rendering/mods); version support bounded
  by minecraft-protocol; Microsoft-auth path implemented but untested.
- Mod: reconstructed from decompiled bytecode (behaviour-equivalent intent,
  not the author's original sources); compile-fix iterations may still be
  needed beyond the automated rename.

## Remaining manual steps

1. In the mod Settings → Cloud: enable, set Backend URL to the deployment URL
   above, paste the token from `~/.config/serverdock-cloud/backend-token.txt`
   (local only — do not share/commit).
2. Optional: rotate/move the plaintext Render API key file that was supplied
   earlier (it now lives in the `RENDER_API_KEY` User env var).
3. Optional paid upgrade (~$7/mo starter web instance) if continuous worker
   presence is required — requires explicit authorization.
4. Microsoft-auth worker use: provide a refresh token via the worker's
   environment at deploy time (never in chat/repo).
