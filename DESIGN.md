# ServerDock Cloud — Architecture & Feasibility

Status: design + backend/worker prototypes implemented and tested locally.
Fabric mod cloud integration and Render deployment: **gated** (see §7).

## 1. Original ServerDock architecture (verified from the 1.0.0-beta.7 jar)

- Fabric client mod, Minecraft **1.21.11**, Java 21, Loader ≥0.18.2, client-only.
- One `MinecraftClient` singleton owns all live state. `ClientFrame` is a record
  snapshot of it (world, player, interaction manager, camera, HUD, message handler,
  abuse-report context, screen, targeted entity, crosshair hit, server view distance).
- `Sessions.park()` (Shift+Disconnect in the pause menu): captures a frame, stores the
  `Session` (ServerInfo, play handler, connection, per-server resource-pack loader) in
  `PARKED`/`HISTORY`, swaps the client to an empty title-screen state **without closing
  the TCP connection**, and installs a fresh empty pack loader.
- Background processing is **time-sliced on the main thread**: `PacketBatcher` packet
  application is redirected through `Sessions.apply`, which swaps the background frame
  in (`ContextScope.run`), runs the packet/tick, saves mutated frame state, swaps back.
  Rendering/sound/music/particles/narrator/toasts are suppressed while `background()`.
  Player input is replaced with an empty `Input`, so the character stands idle.
- `Sessions.resume()` swaps the frame back (parking the current session first if in a
  world). Resource packs are per-session `ServerResourcePackLoader`s; reloads arriving
  while parked are deferred (`DeferredReloads`) and applied on resume.
- Existing external API: `parkForWorkspace()`, `findForWorkspace(address)`,
  `resumeFromWorkspace(UUID)` (+ `workspaceIntegrationVersion() = 1`).
- Hard limits of the original: sessions die on game shutdown (`Sessions.shutdown()`
  disconnects everything), Realms/singleplayer unsupported, server transfer and
  reconfiguration packets disconnect parked sessions, persistence = none.

## 2. The critical networking fact

A Minecraft connection is a live TCP stream plus protocol state (encryption/session
keys, sequence, world state). **It cannot be moved between machines.** No metadata,
UUID, or token transfer relocates it. Therefore:

- "Session survives PC shutdown" ⟺ an independent remote process holds its own TCP
  connection to the Minecraft server. Anything else is a *new* login, not survival.
- Handoff local→cloud = local closes, remote logs in fresh (brief gap; the Minecraft
  server sees a disconnect + reconnect, with the usual "already connected" races if
  ordering is wrong — remote must only log in after local has actually closed).
- Handoff cloud→local = remote disconnects first, then the local client logs in fresh
  via the normal ConnectScreen flow (the mod's `Sessions.resume` only works for
  locally-parked sessions, never for cloud ones).

## 3. Approaches compared

| # | Approach | Survives PC shutdown? | Feasibility | Security | Cost on Render |
|---|---|---|---|---|---|
| 1 | **Remote protocol client process** (this repo's `worker/`, minecraft-protocol) | **Yes** — it owns the TCP connection | High for vanilla/protocol servers. Limits: no rendering/client mods, version must be supported by the protocol library, some servers require profile keys/signed chat (handled by current libs), anti-bot may challenge | MS auth via legitimate device-code/refresh-token flow; refresh token only in worker env, never logged | Needs always-on compute: **free web services spin down after 15 min idle** and lose the session; reliable = paid instance (starter ≈ $7/mo). $0 = best-effort with reconnect-on-wake |
| 2 | Protocol-aware TCP proxy on Render (local PC connects through cloud) | No — PC off kills the source side anyway | **Infeasible on Render**: web/private/worker services expose no raw inbound TCP listener (only HTTP/WSS on `$PORT`) | — | — |
| 3 | On-demand reconnect (worker logs in only when asked) | Presence resumes after a gap, not continuous | Medium: free service wake ≈1 min, then fresh login; gap where player is offline | Same as #1 | $0 feasible but gappy |
| 4 | Session metadata persistence only (registry/dashboard) | **No** — honest label: bookkeeping only | Trivial, implemented (`backend/`) | API token per client; no MC credentials involved | $0 (free web + in-memory/KV/Postgres; free Postgres expires in 30 days) |
| 5 | **Hybrid (recommended)** | Yes via #1, with #4 as control plane | Local mod parks locally (original behaviour, zero gap while PC on); on game shutdown intent or manually, worker takes over with a fresh login; on local resume, worker quits first, local logs in fresh | MS refresh token only inside worker env; backend stores no MC credentials ever | $0 best-effort, $7/mo reliable |

Render free-tier facts (official docs, checked 2026-12-29): free instances exist only
for web services, Postgres, Key Value, static sites — **background workers have no free
plan**; free web services spin down after 15 min without inbound traffic, filesystem is
ephemeral (persistent disks are paid-only), 750 free instance-hours/month, and noisy
situations (high service-initiated traffic) can suspend a free service. Java is not a
native Render runtime for web services (Node/Python/Go/Rust/Ruby/Elixir + Docker), so a
Java worker would ship as a Docker image; the implemented worker is Node, which fits the
free web runtime directly.

## 4. New architecture (components in this repo)

- **A. Fabric client mod** (existing ServerDock + cloud sync): parks/resumes locally as
  before; asynchronously registers/heartbeats session metadata (`origin: "local"`),
  shows cloud status in the existing sessions screen, and can request worker takeover
  (`origin: "worker"` sessions are resumed by: worker disconnect → fresh local login).
  All networking off the main thread; failures are log-only and never break parking.
- **B. Cloud backend** (`backend/`, Node stdlib only, zero dependencies): REST registry
  with token auth, per-client isolation, validation, rate limiting, optional JSON-file
  persistence (`DATA_FILE`) for a future persistent disk; health endpoint for Render.
  Endpoints: `GET /health`, `POST /api/v1/sessions/register`, `GET /api/v1/sessions`,
  `GET /api/v1/sessions/{id}`, `POST …/{id}/resume`, `POST …/{id}/disconnect`,
  `POST …/{id}/heartbeat`, `DELETE …/{id}`.
- **C. Remote worker** (`worker/`, minecraft-protocol): independent protocol session,
  reconnect with backoff, backend heartbeat reporting, graceful SIGTERM quit.
  Auth modes: `offline` (tests/dev servers) and `microsoft` (legitimate MS auth;
  refresh token via env only, never logged). Online-mode login is **not** covered by
  the local test suite (no credentials were used).

## 5. What is implemented and tested (locally, this machine)

- Backend: 5/5 `node:test` tests pass (health, auth rejection, full
  register→list→get→resume→heartbeat→disconnect→delete cycle, validation, worker origin).
- Worker: integration test spins up a local offline-mode Minecraft-protocol server and
  proves the worker connects, logs in, and holds the session (see test output in the
  project report). Online/Microsoft auth: untested (no credentials), by design.

## 6. What is NOT done / not claimed

- No session "survives" anything today except while the worker process itself runs.
- Nothing is deployed to Render. Deployment requires a Git repository URL (Render
  deploys from Git; this workspace is not a git repo and `gh` is not installed).
- The Fabric mod has **no source on this machine** — only `ServerDock-1.0.0-beta.7.jar`.
  Cloud integration into the mod requires either the original source or reconstruction
  from the CFR-decompiled jar (34 files exist in the temp decompile) renamed
  intermediary→Yarn, plus JDK 21 (only Java 8 is installed) and a Loom/Gradle build.

## 7. Gates before mod integration + deployment (explicit user decisions)

1. **JDK 21**: install Temurin 21 via winget (~200 MB, 53 GB free on D:) — required to
   build any Fabric 1.21.11 mod. Machine currently has Java 8 only.
2. **Mod source**: provide the original ServerDock Gradle project, or authorize
   reconstruction from the decompiled jar (mechanical intermediary→Yarn rename via the
   official Yarn mappings + compile-fix iterations; original behaviour preserved, code
   will not be identical to the lost originals).
3. **GitHub repo**: create a repo for `serverdock-cloud/` (public, or private with
   Render's GitHub connection) so Render can deploy it. `gh` is not installed; the user
   can create/push manually or authorize installing `gh` + interactive auth.
4. **Render plan honesty**: backend-only on free web ($0, spin-down acceptable for a
   registry) vs worker persistence (needs paid always-on ≈ $7/mo — not purchased
   without explicit authorization).

## 8. Security rules honoured

No hardcoded secrets; backend token and MS refresh token come from environment only and
are never logged; backend stores no Minecraft credentials; no protocol impersonation or
anti-cheat bypass (worker connects as a normal protocol client with legitimate auth);
all write/deploy operations remain gated by explicit user authorization.
