import mc from "minecraft-protocol";
import fs from "node:fs";
import path from "node:path";
import { createServer as httpCreateServer } from "node:http";
import crypto from "node:crypto";

/**
 * ServerDock Cloud Worker - headless Minecraft protocol client.
 * Polls the existing backend for a handed-off session, claims it, joins the
 * Minecraft server with the captured identity, verifies the authoritative
 * server position/dimension, then keeps that real connection alive.
 */

const DEFAULTS = {
  port: 25565,
  username: "CloudDockWorker",
  auth: "offline",
  version: null,
  clientId: "worker-1",
  heartbeatMs: 30000,
  pollIntervalMs: 2000,
  authWaitMs: 300000,
  waitingPollMs: 1000,
  // Sequential takeover retries: delay grows per duplicate-login rejection
  // (10s, 20s, 30s, 40s...) because proxies like Pika keep the old session
  // "already logged on" for >10s after the local client disconnects, and
  // hammering reconnects only trips Mojang/server rate limits.
  sequentialRetryBaseMs: 10000,
  sequentialRetryMaxMs: 40000,
  maxSequentialAttempts: 8,
  keepAlive: true,
  checkTimeoutInterval: 30000,
  stallTimeoutMs: 90000,
  connectTimeoutMs: 30000,
  playTimeoutMs: 60000,
  reconnectBaseMs: 1000,
  maxReconnectDelayMs: 300000,
  handoffTimeoutMs: 120000,
  positionToleranceBlocks: 0.5,
  yawToleranceDeg: 2,
  pitchToleranceDeg: 2,
  positionSettleMs: 4000,
  positionVerifyTimeoutMs: 20000,
  positionCorrectionTimeoutMs: 4000,
  lockFile: "./worker.lock",
  httpPort: 0,
  lockEnabled: true,
  stateFile: "./worker-state.json",
  stateEnabled: true,
  profilesFolder: "./worker-profiles",
};

export const WorkerState = Object.freeze({
  POLLING: "POLLING",
  CLAIMED: "CLAIMED",
  AUTHENTICATING: "AUTHENTICATING",
  CONNECTING: "CONNECTING",
  CONFIGURATION: "CONFIGURATION",
  PLAY_JOINED: "PLAY_JOINED",
  POSITION_SYNC: "POSITION_SYNC",
  ACTIVE: "ACTIVE",
  BACKOFF: "BACKOFF",
  FATAL: "FATAL",
  SHUTTING_DOWN: "SHUTTING_DOWN",
});

export function normalizeAngle(angle) {
  if (!Number.isFinite(angle)) return 0;
  let a = ((angle + 180) % 360 + 360) % 360 - 180;
  return Math.abs(a);
}

function signedAngleDelta(from, to) {
  let d = ((to - from) % 360 + 540) % 360 - 180;
  return d;
}

export function angleDelta(a, b) {
  return Math.abs(signedAngleDelta(a, b));
}

export function positionDelta(expected, actual) {
  if (!expected || !actual) return null;
  const dx = actual.x - expected.x;
  const dy = actual.y - expected.y;
  const dz = actual.z - expected.z;
  return {
    dx, dy, dz,
    distance: Math.sqrt(dx * dx + dy * dy + dz * dz),
    yawDelta: angleDelta(expected.yaw ?? 0, actual.yaw ?? 0),
    pitchDelta: Math.abs((actual.pitch ?? 0) - (expected.pitch ?? 0)),
    dimensionMatch: expected.dimension === actual.dimension,
  };
}

const RELATIVE_FLAGS = ["x", "y", "z", "yaw", "pitch", "dx", "dy", "dz", "yawDelta"];

function flagEnabled(flags, name) {
  if (!flags) return false;
  if (typeof flags === "object") return flags[name] === true;
  if (typeof flags === "number") {
    const idx = RELATIVE_FLAGS.indexOf(name);
    return idx >= 0 && ((flags >> idx) & 1) === 1;
  }
  return false;
}

/**
 * Convert a 1.21.11 server `position` packet to an absolute position.
 * Relative components (per flags) are applied to the previous position.
 * Returns null if a relative packet arrives before any absolute base.
 */
export function applyPositionPacket(prev, packet) {
  const relativeX = flagEnabled(packet.flags, "x");
  const relativeY = flagEnabled(packet.flags, "y");
  const relativeZ = flagEnabled(packet.flags, "z");
  const relativeYaw = flagEnabled(packet.flags, "yaw") || flagEnabled(packet.flags, "yawDelta");
  const relativePitch = flagEnabled(packet.flags, "pitch");
  if ((relativeX || relativeY || relativeZ || relativeYaw || relativePitch) && !prev) return null;
  return {
    x: relativeX ? prev.x + packet.x : packet.x,
    y: relativeY ? prev.y + packet.y : packet.y,
    z: relativeZ ? prev.z + packet.z : packet.z,
    yaw: relativeYaw ? prev.yaw + packet.yaw : packet.yaw,
    pitch: relativePitch ? prev.pitch + packet.pitch : packet.pitch,
    onGround: prev?.onGround ?? true,
    teleportId: packet.teleportId,
    timestamp: Date.now(),
  };
}

export function offlineUuid(username) {
  const ns = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const hash = crypto.createHash("md5").update(ns).update(String(username), "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const GAMEMODES = ["survival", "creative", "adventure", "spectator"];
export function gamemodeName(v) {
  if (typeof v === "string") return v.toLowerCase();
  if (typeof v === "number" && GAMEMODES[Math.trunc(v)]) return GAMEMODES[Math.trunc(v)];
  return null;
}

export function classifyFatal(text) {
  const t = String(text ?? "").toLowerCase();
  return /identity.?mismatch|username.?mismatch|invalid session|authentication.*fail|failed to authenticate|banned|whitelist|outdated|only premium|already connected|logged in from another location|duplicate/.test(t);
}

function sanitizeForLog(value) {
  if (Array.isArray(value)) return value.map(sanitizeForLog);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/token|password|secret|authorization/i.test(k)) continue;
      out[k] = sanitizeForLog(v);
    }
    return out;
  }
  if (typeof value === "string" && value.length > 500) return value.slice(0, 500);
  return value;
}

/** Seed prismarine-auth's Live cache from MC_REFRESH_TOKEN if no cached refresh token exists. */
export function seedLiveAuthCache(profilesFolder, username, refreshToken) {
  if (!refreshToken || !username) return { seeded: false, reason: "no_token" };
  fs.mkdirSync(profilesFolder, { recursive: true });
  const hash = crypto.createHash("sha1").update(String(username), "binary").digest("hex").substr(0, 6);
  const file = path.join(profilesFolder, `${hash}_live-cache.json`);
  try {
    if (fs.existsSync(file)) {
      const cached = JSON.parse(fs.readFileSync(file, "utf8"));
      if (cached?.token?.refresh_token) return { seeded: false, reason: "cache_present", file };
    }
  } catch { /* rewrite below */ }
  fs.writeFileSync(file, JSON.stringify({
    token: { refresh_token: refreshToken, access_token: "", expires_in: 0, obtainedOn: 0 },
  }), { mode: 0o600 });
  return { seeded: true, file };
}

export function loadConfigFromEnv() {
  const req = (name) => {
    const v = process.env[name];
    if (!v) { console.error(`[worker] Missing required environment variable: ${name}`); process.exit(1); }
    return v;
  };
  const int = (name, d) => process.env[name] ? parseInt(process.env[name], 10) : d;
  const float = (name, d) => process.env[name] ? parseFloat(process.env[name]) : d;
  const bool = (name, d) => process.env[name] === undefined ? d : (process.env[name] === "true" || process.env[name] === "1");
  const cfg = {
    ...DEFAULTS,
    // Optional: when empty, claim any pending handoff and use the server
    // address captured in that session's playerState.
    host: process.env.MC_HOST || "",
    httpPort: int("PORT", 0),
    port: int("MC_PORT", DEFAULTS.port),
    username: process.env.MC_USERNAME || DEFAULTS.username,
    auth: process.env.MC_AUTH || DEFAULTS.auth,
    version: process.env.MC_VERSION || null,
    backendUrl: req("BACKEND_URL"),
    backendToken: req("BACKEND_API_TOKEN"),
    refreshToken: process.env.MC_REFRESH_TOKEN || null,
    clientId: process.env.CLIENT_ID || DEFAULTS.clientId,
    heartbeatMs: int("HEARTBEAT_MS", DEFAULTS.heartbeatMs),
    pollIntervalMs: int("POLL_INTERVAL_MS", DEFAULTS.pollIntervalMs),
    authWaitMs: int("AUTH_WAIT_MS", DEFAULTS.authWaitMs),
    waitingPollMs: int("WAITING_POLL_MS", DEFAULTS.waitingPollMs),
    sequentialRetryBaseMs: int("SEQUENTIAL_RETRY_BASE_MS", DEFAULTS.sequentialRetryBaseMs),
    sequentialRetryMaxMs: int("SEQUENTIAL_RETRY_MAX_MS", DEFAULTS.sequentialRetryMaxMs),
    maxSequentialAttempts: int("MAX_SEQUENTIAL_ATTEMPTS", DEFAULTS.maxSequentialAttempts),
    keepAlive: bool("KEEP_ALIVE", true),
    checkTimeoutInterval: int("CHECK_TIMEOUT_INTERVAL", DEFAULTS.checkTimeoutInterval),
    stallTimeoutMs: int("STALL_TIMEOUT_MS", DEFAULTS.stallTimeoutMs),
    connectTimeoutMs: int("CONNECT_TIMEOUT_MS", DEFAULTS.connectTimeoutMs),
    playTimeoutMs: int("PLAY_TIMEOUT_MS", DEFAULTS.playTimeoutMs),
    reconnectBaseMs: int("RECONNECT_BASE_MS", DEFAULTS.reconnectBaseMs),
    maxReconnectDelayMs: int("MAX_RECONNECT_DELAY_MS", DEFAULTS.maxReconnectDelayMs),
    handoffTimeoutMs: int("HANDOFF_TIMEOUT_MS", DEFAULTS.handoffTimeoutMs),
    positionToleranceBlocks: float("POSITION_TOLERANCE_BLOCKS", DEFAULTS.positionToleranceBlocks),
    yawToleranceDeg: float("YAW_TOLERANCE_DEG", DEFAULTS.yawToleranceDeg),
    pitchToleranceDeg: float("PITCH_TOLERANCE_DEG", DEFAULTS.pitchToleranceDeg),
    positionSettleMs: int("POSITION_SETTLE_MS", DEFAULTS.positionSettleMs),
    positionVerifyTimeoutMs: int("POSITION_VERIFY_TIMEOUT_MS", DEFAULTS.positionVerifyTimeoutMs),
    positionCorrectionTimeoutMs: int("POSITION_CORRECTION_TIMEOUT_MS", DEFAULTS.positionCorrectionTimeoutMs),
    lockFile: process.env.LOCK_FILE || DEFAULTS.lockFile,
    lockEnabled: bool("LOCK_ENABLED", true),
    stateFile: process.env.WORKER_STATE_FILE || DEFAULTS.stateFile,
    stateEnabled: bool("WORKER_STATE_ENABLED", true),
    profilesFolder: process.env.MC_PROFILES_FOLDER || DEFAULTS.profilesFolder,
  };
  if (cfg.auth === "microsoft" && !cfg.refreshToken && !process.env.MC_ALLOW_DEVICE_CODE) {
    console.error("[worker] MC_REFRESH_TOKEN required for microsoft auth (or set MC_ALLOW_DEVICE_CODE=1 for interactive device flow)");
    process.exit(1);
  }
  return cfg;
}

export function createWorker(config, deps = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const createClient = deps.createClient || ((opts) => mc.createClient(opts));
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now || Date.now;

  const w = {
    config: cfg,
    state: WorkerState.POLLING,
    client: null,
    stopped: false,
    generation: 0,
    session: null,       // pending/session object from backend
    ownerClientId: null,
    sessionId: null,
    claimId: null,
    expectedIdentity: null,
    targetPosition: null,
    lastKnownPosition: null,
    currentDimension: null,
    currentGamemode: null,
    playJoined: false,
    loginSeen: false,
    identityVerified: false,
    readyReported: false,
    needsVerification: false,
    positionResolved: false,
    positionVerified: false,
    correctionAttempted: false,
    correctionPacketSeen: false,
    handoffDeadline: 0,
    reconnectAttempt: 0,
    fatalGeneration: -1,
    handoffFailed: false,
    sessionReleased: false,
    timers: { poll: null, heartbeat: null, reconnect: null, play: null, settle: null, verifyTimeout: null, correction: null, watchdog: null, sessionCheck: null, authWait: null, waiting: null },
    authPending: false,
    waitingForLocalDisconnect: false,
    pollInFlight: false,
    connectInFlight: false,
    lastPacketAt: now(),
    lastKeepAliveAt: now(),
    lockAcquired: false,
  };

  function log(event, data = {}) {
    const safe = sanitizeForLog({ timestamp: new Date().toISOString(), event, workerId: cfg.clientId, ...data });
    (deps.logger || console.log)(JSON.stringify(safe));
  }
  w.log = log;

  function setState(s) {
    if (w.state !== s) { const from = w.state; w.state = s; log("STATE_CHANGE", { from, to: s }); }
  }
  w.setState = setState;

  function ownerId() {
    return w.session?.clientId || w.ownerClientId || cfg.clientId;
  }
  function workerBody(extra = {}) {
    return { clientId: ownerId(), workerId: cfg.clientId, ...(w.claimId ? { claimId: w.claimId } : {}), ...extra };
  }

  async function backendRequest(method, p, body = null) {
    const url = `${String(cfg.backendUrl).replace(/\/+$/, "")}${p}`;
    const res = await fetchImpl(url, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.backendToken}` },
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `: ${String(text).slice(0, 200)}` : ""}`);
    return text ? JSON.parse(text) : null;
  }
  w.backendRequest = backendRequest;

  // Fast reclaim check: if the owner deleted the session or requested
  // disconnect/resume in the backend, release the server slot gracefully so
  // the local player can reclaim it within seconds (not heartbeat periods).
  async function checkSessionReleased() {
    if (!w.sessionId || w.sessionReleased) return w.sessionReleased;
    const release = (backendStatus) => {
      log("BACKEND_SESSION_ENDED_RELEASING", { sessionId: w.sessionId, backendStatus });
      w.needsVerification = false;
      w.positionResolved = true;
      w.sessionReleased = true;
      clearState();
      try { w.client?.end("session_released"); } catch {}
      return true;
    };
    try {
      const current = await backendRequest("GET", `/api/v1/sessions/${w.sessionId}?clientId=${encodeURIComponent(ownerId())}`);
      if (!current || ["disconnected", "disconnect_requested", "resume_requested", "handoff_failed"].includes(current.status)) {
        return release(current?.status ?? "missing");
      }
      return false;
    } catch (e) {
      if (/HTTP 404/.test(e.message)) return release("missing");
      log("SESSION_CHECK_FAILED", { error: e.message });
      return false;
    }
  }
  w.checkSessionReleased = checkSessionReleased;

  async function heartbeat(status, extra = {}) {
    if (!w.sessionId) return;
    if (await checkSessionReleased()) return;
    try {
      await backendRequest("POST", `/api/v1/sessions/${w.sessionId}/heartbeat`, workerBody({
        status,
        minecraftState: w.state,
        position: w.lastKnownPosition ? {
          x: w.lastKnownPosition.x, y: w.lastKnownPosition.y, z: w.lastKnownPosition.z,
          yaw: w.lastKnownPosition.yaw, pitch: w.lastKnownPosition.pitch,
          dimension: w.lastKnownPosition.dimension || w.currentDimension,
          gameMode: w.currentGamemode,
          health: w.lastKnownPosition.health, food: w.lastKnownPosition.food,
        } : undefined,
        positionVerified: w.positionVerified,
        identityVerified: w.identityVerified,
        ...extra,
      }));
    } catch (e) { log("HEARTBEAT_FAILED", { sessionId: w.sessionId, error: e.message }); }
  }
  w.heartbeat = heartbeat;

  function heartbeatStatus() {
    if (w.positionVerified) return "cloud_active";
    // Do not let a heartbeat jump the backend past worker_ready.
    if (w.sessionId && w.needsVerification && !w.readyReported) return "remote_authenticating";
    return "remote_established";
  }

  function startHeartbeat() {
    stopTimer("heartbeat");
    w.timers.heartbeat = setInterval(() => { void heartbeat(heartbeatStatus()); }, cfg.heartbeatMs);
    w.timers.heartbeat.unref?.();
    void heartbeat(heartbeatStatus());
  }
  function stopTimer(name) {
    const t = w.timers[name];
    if (t) { clearTimeout(t); clearInterval(t); w.timers[name] = null; }
  }
  function clearConnectionTimers() {
    for (const n of ["play", "settle", "verifyTimeout", "correction"]) stopTimer(n);
  }

  function saveState() {
    if (!cfg.stateEnabled || !cfg.stateFile || !w.sessionId) return;
    try {
      const tmp = `${cfg.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        sessionId: w.sessionId, ownerClientId: ownerId(), workerId: cfg.clientId,
        claimId: w.claimId, serverAddress: `${cfg.host}:${cfg.port}`,
        playerState: w.session?.playerState || null,
        positionVerified: w.positionVerified, updatedAt: new Date().toISOString(),
      }));
      fs.renameSync(tmp, cfg.stateFile);
    } catch (e) { log("STATE_SAVE_FAILED", { error: e.message }); }
  }
  function clearState() {
    if (!cfg.stateEnabled || !cfg.stateFile) return;
    try { if (fs.existsSync(cfg.stateFile)) fs.unlinkSync(cfg.stateFile); } catch {}
  }
  function loadState() {
    if (!cfg.stateEnabled || !cfg.stateFile) return null;
    try {
      if (!fs.existsSync(cfg.stateFile)) return null;
      return JSON.parse(fs.readFileSync(cfg.stateFile, "utf8"));
    } catch { return null; }
  }

  async function claimHandoff(session) {
    try {
      const res = await backendRequest("POST", `/api/v1/sessions/${session.id}/handoff/claim`, {
        clientId: session.clientId, workerId: cfg.clientId,
      });
      if (res?.claimed && res.claimId) {
        w.claimId = res.claimId;
        log("WORKER_CLAIMED", { sessionId: session.id, claimId: res.claimId });
        return true;
      }
      log("CLAIM_FAILED", { sessionId: session.id, response: res });
      return false;
    } catch (e) {
      log("CLAIM_ERROR", { sessionId: session.id, error: e.message });
      return false;
    }
  }

  async function releaseClaim() {
    if (!w.sessionId || !w.claimId) return;
    try {
      await backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/release`, workerBody());
      log("CLAIM_RELEASED", { sessionId: w.sessionId });
    } catch (e) { log("CLAIM_RELEASE_ERROR", { sessionId: w.sessionId, error: e.message }); }
    w.claimId = null;
  }

  async function reportReady() {
    if (!w.sessionId || w.readyReported) return;
    w.readyReported = true;
    try {
      await backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/worker_ready`, workerBody());
      log("WORKER_READY_SENT", { sessionId: w.sessionId });
    } catch (e) {
      // Allow a later retry (e.g. racing heartbeat) instead of latching failure.
      w.readyReported = false;
      log("WORKER_READY_FAILED", { sessionId: w.sessionId, error: e.message });
    }
  }

  function verificationPayload(preserved, reason) {
    const delta = w.targetPosition && w.lastKnownPosition ? positionDelta(w.targetPosition, w.lastKnownPosition) : null;
    return {
      positionPreserved: preserved,
      ...(reason ? { reason } : {}),
      expected: w.targetPosition,
      actual: w.lastKnownPosition,
      deltaBlocks: delta?.distance,
      yawDelta: delta?.yawDelta,
      pitchDelta: delta?.pitchDelta,
      identity: {
        uuid: w.client?.uuid || null,
        expectedUuid: expectedUuidForMode(),
        authMode: cfg.auth,
        username: w.client?.username || null,
        verified: w.identityVerified,
      },
    };
  }

  async function reportVerify() {
    if (!w.sessionId) return;
    const verifyOnce = () => backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/verify`, workerBody({
      verification: verificationPayload(true),
    }));
    try {
      await verifyOnce();
      log("HANDOFF_COMPLETED", { sessionId: w.sessionId, positionVerified: true });
      saveState();
    } catch (e) {
      // Retry once after (re)sending worker_ready if the backend had not yet
      // advanced to remote_established when the verify landed (request races).
      if (/invalid_state/.test(e.message)) {
        w.readyReported = false;
        await reportReady();
        try {
          await verifyOnce();
          log("HANDOFF_COMPLETED", { sessionId: w.sessionId, positionVerified: true, retried: true });
          saveState();
          return;
        } catch (e2) {
          log("VERIFY_FAILED", { sessionId: w.sessionId, error: e2.message });
          return;
        }
      }
      log("VERIFY_FAILED", { sessionId: w.sessionId, error: e.message });
    }
  }

  async function failHandoff(error, { verification = null, endClient = true } = {}) {
    if (!w.sessionId || w.handoffFailed) return;
    w.handoffFailed = true;
    w.needsVerification = false;
    w.positionResolved = true;
    const failedSessionId = w.sessionId;
    const failedClaimId = w.claimId;
    log("HANDOFF_FAILED", { sessionId: failedSessionId, error });
    try {
      await backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/fail`, workerBody({
        error: String(error).slice(0, 500),
        ...(verification ? { verification } : {}),
      }));
    } catch (e) { log("HANDOFF_FAIL_REPORT_FAILED", { error: e.message }); }
    const sessionId = w.sessionId;
    w.needsVerification = false;
    w.positionResolved = true;
    clearConnectionTimers();
    await releaseClaim();
    clearState();
    w.session = null; w.sessionId = null; w.ownerClientId = null;
    if (endClient) { try { w.client?.end("handoff_failed"); } catch {} }
    void sessionId;
  }
  w.failHandoff = failHandoff;

  function expectedUuidForMode() {
    if (!w.expectedIdentity?.username && !w.expectedIdentity?.uuid) return null;
    if (cfg.auth === "microsoft") return w.expectedIdentity?.uuid || null;
    if (w.expectedIdentity?.username) return offlineUuid(w.expectedIdentity.username);
    return w.expectedIdentity?.uuid || null;
  }

  function verifyIdentity() {
    const expUser = w.expectedIdentity?.username;
    const expUuid = expectedUuidForMode();
    const actualUser = w.client?.username;
    const actualUuid = w.client?.uuid;
    if (expUser && actualUser && expUser.toLowerCase() !== String(actualUser).toLowerCase()) {
      log("IDENTITY_MISMATCH", { expectedUsername: expUser, actualUsername: actualUser });
      return false;
    }
    if (expUuid && actualUuid && expUuid.replace(/-/g, "").toLowerCase() !== String(actualUuid).replace(/-/g, "").toLowerCase()) {
      log("IDENTITY_MISMATCH", { expectedUuid: expUuid, actualUuid });
      return false;
    }
    if (expUser || expUuid) w.identityVerified = true;
    return true;
  }

  function captureSpawnInfo(worldState) {
    if (!worldState) return;
    if (worldState.name) w.currentDimension = worldState.name;
    const gm = gamemodeName(worldState.gamemode);
    if (gm) w.currentGamemode = gm;
    if (w.lastKnownPosition) w.lastKnownPosition.dimension = w.currentDimension;
  }

  function evaluatePosition(source) {
    if (!w.needsVerification || w.positionResolved) return;
    if (!w.targetPosition) {
      // No captured target (recovery without playerState): server position is the record.
      if (w.lastKnownPosition) {
        w.positionVerified = true;
        w.positionResolved = true;
        log("POSITION_VERIFIED", { source, note: "no_target_captured" });
        void reportVerify();
      }
      return;
    }
    if (!w.lastKnownPosition) return;
    const delta = positionDelta(w.targetPosition, w.lastKnownPosition);
    log("POSITION_RECEIVED", {
      source,
      expected: w.targetPosition,
      actual: w.lastKnownPosition,
      deltaBlocks: delta.distance, yawDelta: delta.yawDelta, pitchDelta: delta.pitchDelta,
      dimensionMatch: delta.dimensionMatch,
    });
    if (!delta.dimensionMatch) {
      const verification = verificationPayload(false, "dimension_mismatch");
      void failHandoff(`dimension_mismatch: expected ${w.targetPosition.dimension}, got ${w.lastKnownPosition.dimension}`, { verification });
      return;
    }
    const ok = delta.distance <= cfg.positionToleranceBlocks &&
      delta.yawDelta <= cfg.yawToleranceDeg && delta.pitchDelta <= cfg.pitchToleranceDeg;
    if (ok) {
      w.positionVerified = true;
      w.positionResolved = true;
      clearConnectionTimers();
      setState(WorkerState.ACTIVE);
      log("POSITION_VERIFIED", { deltaBlocks: delta.distance, yawDelta: delta.yawDelta, pitchDelta: delta.pitchDelta });
      void reportVerify();
      return;
    }
    if (!w.correctionAttempted) {
      w.correctionAttempted = true;
      w.correctionPacketSeen = false;
      log("POSITION_MISMATCH_CORRECTION", { deltaBlocks: delta.distance, yawDelta: delta.yawDelta, pitchDelta: delta.pitchDelta });
      try {
        w.client.write("position_look", {
          x: w.targetPosition.x, y: w.targetPosition.y, z: w.targetPosition.z,
          yaw: w.targetPosition.yaw ?? 0, pitch: w.targetPosition.pitch ?? 0,
          flags: { onGround: true, hasHorizontalCollision: false },
        });
      } catch (e) {
        void failHandoff(`position_correction_failed: ${e.message}`, { verification: verificationPayload(false, "correction_write_failed") });
        return;
      }
      // Require an authoritative follow-up position packet; silence is not proof.
      w.timers.correction = setTimeout(() => {
        if (!w.positionResolved) {
          void failHandoff("position_correction_unconfirmed", { verification: verificationPayload(false, "correction_unconfirmed") });
        }
      }, cfg.positionCorrectionTimeoutMs);
      w.timers.correction.unref?.();
      return;
    }
    // A post-correction authoritative packet still mismatches: server rejected/overrode it.
    void failHandoff(`position_mismatch: delta=${delta.distance.toFixed(3)}`, { verification: verificationPayload(false, "position_mismatch") });
  }
  w.evaluatePosition = evaluatePosition;

  function scheduleSettleEvaluation() {
    if (!w.needsVerification || w.positionResolved) return;
    stopTimer("settle");
    w.timers.settle = setTimeout(() => evaluatePosition("settle"), cfg.positionSettleMs);
    w.timers.settle.unref?.();
  }

  function scheduleReconnect() {
    if (w.stopped || w.timers.reconnect || w.state === WorkerState.SHUTTING_DOWN) return;
    if (w.fatalGeneration === w.generation) return;
    if (w.handoffFailed && !w.sessionId) return;
    if (w.sessionReleased) return;
    if (w.waitingForLocalDisconnect) return;
    setState(WorkerState.BACKOFF);
    const base = Math.min(cfg.maxReconnectDelayMs, cfg.reconnectBaseMs * 2 ** w.reconnectAttempt);
    const delay = Math.min(cfg.maxReconnectDelayMs, base + Math.random() * 1000);
    w.reconnectAttempt += 1;
    log("RECONNECT_SCHEDULED", { delayMs: Math.round(delay), attempt: w.reconnectAttempt });
    w.timers.reconnect = setTimeout(() => {
      w.timers.reconnect = null;
      if (!w.stopped) connectToServer();
    }, delay);
    w.timers.reconnect.unref?.();
  }
  w.scheduleReconnect = scheduleReconnect;

  // After a duplicate-login rejection: wait (fast poll) until the mod signals
  // it disconnected locally, then reconnect after a growing delay so the
  // server/proxy has time to drop the old session ("already logged on").
  function startWaitingForLocalDisconnect() {
    if (w.timers.waiting) return;
    const tick = async () => {
      if (!w.waitingForLocalDisconnect || w.stopped) return;
      if (now() > w.handoffDeadline) {
        w.waitingForLocalDisconnect = false;
        stopTimer("waiting");
        void failHandoff("local_disconnect_wait_timeout", { verification: verificationPayload(false, "local_disconnect_timeout") });
        return;
      }
      try {
        const current = await backendRequest("GET", `/api/v1/sessions/${w.sessionId}?clientId=${encodeURIComponent(ownerId())}`);
        if (!w.waitingForLocalDisconnect) return;
        if (current?.status === "awaiting_worker") {
          if (!w.sequentialRetryAt) {
            const delay = Math.min(
              cfg.sequentialRetryMaxMs || 40000,
              (cfg.sequentialRetryBaseMs || 10000) * Math.max(1, w.sequentialAttempts || 1),
            );
            w.sequentialRetryAt = now() + delay;
            log("SEQUENTIAL_RETRY_SCHEDULED", { sessionId: w.sessionId, delayMs: delay, attempt: w.sequentialAttempts || 1 });
          }
          if (now() < w.sequentialRetryAt) return;
          w.waitingForLocalDisconnect = false;
          w.sequentialRetryAt = 0;
          stopTimer("waiting");
          w.reconnectAttempt = 0;
          log("LOCAL_DISCONNECTED_SIGNAL_RECEIVED_RECONNECTING", { sessionId: w.sessionId });
          connectToServer();
          return;
        }
        if (!current || ["disconnected", "disconnect_requested", "resume_requested", "handoff_failed"].includes(current.status)) {
          w.waitingForLocalDisconnect = false;
          stopTimer("waiting");
          w.sessionReleased = true;
          w.needsVerification = false;
          w.positionResolved = true;
          clearState();
          log("WAITING_ABORTED_SESSION_ENDED", { backendStatus: current?.status ?? "missing" });
        }
      } catch (e) {
        log("WAITING_POLL_FAILED", { error: e.message });
      }
    };
    w.timers.waiting = setInterval(() => { void tick(); }, cfg.waitingPollMs || 1000);
    w.timers.waiting.unref?.();
    void tick();
  }
  w.startWaitingForLocalDisconnect = startWaitingForLocalDisconnect;

  function startWatchdog() {
    stopTimer("watchdog");
    w.timers.watchdog = setInterval(() => {
      if (!w.client || !w.playJoined || w.stopped) return;
      if (now() - w.lastPacketAt > cfg.stallTimeoutMs) {
        log("WATCHDOG_TIMEOUT", { lastPacketAgeMs: now() - w.lastPacketAt });
        try { w.client.end("watchdog_timeout"); } catch {}
      }
    }, Math.max(5000, Math.min(30000, cfg.checkTimeoutInterval)));
    w.timers.watchdog.unref?.();
  }

  function connectToServer() {
    if (w.stopped || w.connectInFlight) return;
    if (w.client) { try { w.client.end("replaced"); } catch {} w.client = null; }
    const generation = ++w.generation;
    w.connectInFlight = true;
    w.playJoined = false;
    w.loginSeen = false;
    w.readyReported = false;
    setState(WorkerState.AUTHENTICATING);

    const authUsername = w.expectedIdentity?.username || cfg.username;
    if (cfg.auth === "microsoft" && cfg.refreshToken) {
      try {
        const seeded = seedLiveAuthCache(cfg.profilesFolder, authUsername, cfg.refreshToken);
        log("AUTH_CACHE", { seeded: seeded.seeded, reason: seeded.reason });
      } catch (e) { log("AUTH_CACHE_SEED_FAILED", { error: e.message }); }
    }

    // Target comes from the handoff session when MC_HOST is not pinned.
    const rawAddr = w.session?.playerState?.serverAddress || w.session?.serverAddress || (cfg.host ? `${cfg.host}:${cfg.port}` : null);
    let targetHost = cfg.host;
    let targetPort = cfg.port;
    if (rawAddr) {
      const m = String(rawAddr).match(/^(.+):(\d{1,5})$/);
      if (m) { targetHost = m[1]; targetPort = parseInt(m[2], 10); } else { targetHost = String(rawAddr); }
    }
    if (!targetHost) {
      log("NO_TARGET_SERVER", { generation });
      w.connectInFlight = false;
      return;
    }

    const options = {
      host: targetHost,
      port: targetPort,
      username: authUsername,
      auth: cfg.auth,
      version: cfg.version,
      keepAlive: cfg.keepAlive,
      checkTimeoutInterval: cfg.checkTimeoutInterval,
      profilesFolder: cfg.profilesFolder,
      clientSettings: { viewDistance: 10, enableServerListing: true },
    };
    if (cfg.auth === "microsoft" && cfg.refreshToken) options.refreshToken = cfg.refreshToken;
    // On-demand device-code relay: when no cached Microsoft session exists,
    // publish the one-time browser code to the owning mod via the backend.
    if (cfg.auth === "microsoft") {
      options.onMsaCode = async (data) => {
        w.authPending = true;
        const verificationUri = data.verification_uri || "https://www.microsoft.com/link";
        const userCode = data.user_code || "";
        // Open the link WITH the code prefilled (?otc=) — opening the bare
        // link leaves the user staring at an empty code field in the browser.
        const verificationUriComplete = data.verification_uri_complete ||
          (userCode ? `${verificationUri}${verificationUri.includes("?") ? "&" : "?"}otc=${encodeURIComponent(userCode)}` : verificationUri);
        log("DEVICE_CODE_REQUIRED", { verificationUri, verificationUriComplete, userCode, expiresInSeconds: data.expires_in, sessionId: w.sessionId });
        if (w.sessionId) {
          try {
            await backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/auth_code`, workerBody({
              verificationUri, verificationUriComplete, userCode, expiresInSeconds: data.expires_in,
            }));
          } catch (e) { log("AUTH_CODE_RELAY_FAILED", { error: e.message }); }
        }
        stopTimer("authWait");
        w.timers.authWait = setTimeout(() => {
          if (w.authPending) {
            log("AUTH_WAIT_TIMEOUT", { generation });
            try { w.client?.end("auth_wait_timeout"); } catch {}
          }
        }, cfg.authWaitMs);
        w.timers.authWait.unref?.();
      };
    }

    log("CONNECTING", { host: targetHost, port: targetPort, auth: cfg.auth, generation, username: authUsername });

    let client;
    try {
      client = createClient(options);
    } catch (e) {
      w.connectInFlight = false;
      log("CLIENT_CREATE_FAILED", { error: e.message, generation });
      scheduleReconnect();
      return;
    }
    w.client = client;
    const alive = () => !w.stopped && generation === w.generation && w.client === client;

    const onPlay = () => {
      if (!alive() || w.playJoined) return;
      w.playJoined = true;
      w.connectInFlight = false;
      w.reconnectAttempt = 0;
      stopTimer("play");
      setState(WorkerState.PLAY_JOINED);
      log("WORKER_PLAY_JOINED", { generation });
      if (!verifyIdentity() && w.expectedIdentity) {
        w.fatalGeneration = generation;
        void failHandoff("identity_mismatch", { endClient: false });
        try { client.end("identity_mismatch"); } catch {}
        return;
      }
      // Report ready BEFORE the first heartbeat so a heartbeat can never be
      // the request that advances (or appears to regress) the backend state.
      if (w.needsVerification) void reportReady();
      startHeartbeat();
      if (w.needsVerification) {
        setState(WorkerState.POSITION_SYNC);
        stopTimer("verifyTimeout");
        w.timers.verifyTimeout = setTimeout(() => {
          if (alive() && w.needsVerification && !w.positionResolved) {
            void failHandoff("position_unverified_timeout", { verification: verificationPayload(false, "position_timeout") });
          }
        }, cfg.positionVerifyTimeoutMs || cfg.playTimeoutMs);
        w.timers.verifyTimeout.unref?.();
        if (w.lastKnownPosition) scheduleSettleEvaluation();
      }
    };

    client.on("packet", () => { if (alive()) w.lastPacketAt = now(); });
    client.on("keep_alive", () => { if (alive()) { w.lastPacketAt = now(); w.lastKeepAliveAt = now(); } });
    client.on("login", (packet) => {
      if (!alive()) return;
      w.loginSeen = true;
      captureSpawnInfo(packet?.worldState);
      log("LOGIN_PACKET_RECEIVED", { dimension: w.currentDimension, gamemode: w.currentGamemode });
      if (!verifyIdentity() && w.expectedIdentity) {
        w.fatalGeneration = generation;
        void failHandoff("identity_mismatch", { endClient: false });
        try { client.end("identity_mismatch"); } catch {}
      }
    });
    // Servers that push a resource pack wait in CONFIGURATION until the client
    // answers; without this the login stalls until play_timeout. Vanilla flow:
    // Accepted (3) then Successfully Loaded (0). Result is a raw varint enum.
    client.on("add_resource_pack", (packet) => {
      if (!alive()) return;
      log("RESOURCE_PACK_PUSH", { uuid: packet.uuid, forced: packet.forced, generation });
      try {
        client.write("resource_pack_receive", { uuid: packet.uuid, result: 3 });
        client.write("resource_pack_receive", { uuid: packet.uuid, result: 0 });
      } catch (e) {
        log("RESOURCE_PACK_RECEIVE_FAILED", { error: e.message });
      }
    });
    client.on("respawn", (packet) => {
      if (!alive()) return;
      captureSpawnInfo(packet?.worldState);
      w.lastKnownPosition = null;
      log("RESPAWN_RECEIVED", { dimension: w.currentDimension, gamemode: w.currentGamemode });
      if (w.playerJoinedVerifyPending?.()) scheduleSettleEvaluation();
    });
    client.on("game_state_change", (packet) => {
      if (!alive()) return;
      if (packet?.reason === "change_game_mode" || packet?.reason === 3) {
        const gm = gamemodeName(packet.gameMode);
        if (gm) { w.currentGamemode = gm; log("GAMEMODE_CHANGED", { gameMode: gm }); }
      }
    });
    client.on("update_health", (packet) => {
      if (!alive() || !w.lastKnownPosition) return;
      w.lastKnownPosition.health = packet.health;
      w.lastKnownPosition.food = packet.food;
    });
    client.on("position", (packet) => {
      if (!alive()) return;
      const applied = applyPositionPacket(w.lastKnownPosition, packet);
      if (!applied) {
        log("POSITION_RELATIVE_WITHOUT_BASE", { teleportId: packet.teleportId });
        return;
      }
      applied.dimension = w.currentDimension;
      applied.gameMode = w.currentGamemode;
      if (w.lastKnownPosition?.health !== undefined) applied.health = w.lastKnownPosition.health;
      if (w.lastKnownPosition?.food !== undefined) applied.food = w.lastKnownPosition.food;
      w.lastKnownPosition = applied;
      if (packet.teleportId !== undefined) {
        try { client.write("teleport_confirm", { teleportId: packet.teleportId }); } catch {}
      }
      if (w.correctionAttempted && !w.positionResolved) {
        w.correctionPacketSeen = true;
        evaluatePosition("post_correction_packet");
      } else if (w.needsVerification && !w.positionResolved) {
        scheduleSettleEvaluation();
      }
    });
    client.on("state", (s) => {
      if (!alive()) return;
      if (s === "configuration") setState(WorkerState.CONFIGURATION);
      else if (s === "play") onPlay();
    });
    client.on("playerJoin", onPlay);
    client.on("error", (err) => {
      if (!alive()) return;
      log("CLIENT_ERROR", { error: String(err?.message || err).slice(0, 300), generation });
      w.lastPacketAt = now();
    });
    client.on("kicked", (reason) => {
      if (!alive()) return;
      log("KICKED", { reason: sanitizeForLog(String(reason).slice(0, 300)), generation });
      if (classifyFatal(reason)) w.fatalGeneration = generation;
    });
    // Login-state disconnect packet (e.g. outdated version / maintenance /
    // anti-bot rejection) — fires before PLAY, unlike "kicked".
    client.on("disconnect", (message) => {
      if (!alive()) return;
      const reasonText = String(message?.reason ?? message ?? "");
      log("LOGIN_DISCONNECT", { reason: sanitizeForLog(reasonText.slice(0, 400)), generation, state: client.state });
      // Server web-verification challenge (Pika anti-bot): the server demands
      // a browser check before this connection may join. Relay the URL to the
      // mod so the USER completes it in their own browser (never bypassed),
      // then retry slowly instead of hammering into a rate limit.
      const verifyUrl = reasonText.match(/https:\/\/[A-Za-z0-9\-._~:\/?#[\]@!$&'()*+,;=%]+/)?.[0];
      if (w.sessionId && w.needsVerification && !w.positionResolved && verifyUrl &&
          /verify your connection|complete the verification/i.test(reasonText)) {
        w.verificationChallenges = (w.verificationChallenges || 0) + 1;
        const challengeId = (reasonText.match(/ID#\s*([0-9a-fA-F]{8,32})/)?.[1] || "PIKAVERIFY").toUpperCase();
        log("SERVER_VERIFICATION_REQUIRED", { url: verifyUrl, challengeId, attempt: w.verificationChallenges, generation });
        if (w.verificationChallenges > 4) {
          void failHandoff("server_verification_persistent", { verification: verificationPayload(false, "server_verification_persistent") });
          return;
        }
        w.handoffDeadline = Math.max(w.handoffDeadline, now() + 300000);
        w.reconnectAttempt = Math.max(w.reconnectAttempt, 6);
        void (async () => {
          try {
            await backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/auth_code`, workerBody({
              verificationUri: verifyUrl, verificationUriComplete: verifyUrl,
              userCode: challengeId, expiresInSeconds: 900,
            }));
          } catch (e) { log("SERVER_VERIFICATION_RELAY_FAILED", { error: e.message }); }
        })();
        return;
      }
      // Login rate-limited by the server after repeated attempts: stop this
      // handoff honestly instead of digging the hole deeper.
      if (w.sessionId && w.needsVerification && !w.positionResolved &&
          /too many connections/i.test(reasonText)) {
        log("SERVER_RATE_LIMITED", { generation });
        void failHandoff("login_rate_limited", { verification: verificationPayload(false, "login_rate_limited") });
        return;
      }
      // Duplicate-login rejection (Pika/Velocity style): the server keeps the
      // local connection and refuses this one. Ask the mod to disconnect
      // itself, wait for its signal, then retry after a growing delay — the
      // proxy keeps the old session for a while even after the local client
      // is gone, so instant retries just loop (and trip rate limits).
      if (w.sessionId && w.needsVerification && !w.positionResolved &&
          /already logged on|already playing|already connected|already online|logged in from another|duplicate/i.test(reasonText)) {
        w.sequentialAttempts = (w.sequentialAttempts || 0) + 1;
        w.sequentialRetryAt = 0;
        if (w.sequentialAttempts > (cfg.maxSequentialAttempts || 8)) {
          log("SEQUENTIAL_TAKEOVER_EXHAUSTED", { sessionId: w.sessionId, generation, attempts: w.sequentialAttempts });
          void failHandoff("already_logged_on_persistent", { verification: verificationPayload(false, "already_logged_on_persistent") });
          return;
        }
        // Each rejection buys a fresh handoff window for the next retry.
        w.handoffDeadline = Math.max(w.handoffDeadline, now() + (cfg.handoffTimeoutMs || 120000));
        w.waitingForLocalDisconnect = true;
        w.duplicateRejected = true;
        log("WAITING_LOCAL_DISCONNECT", { sessionId: w.sessionId, generation, attempt: w.sequentialAttempts });
        void (async () => {
          try {
            await backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/local_disconnect_required`, workerBody({ reason: "already_logged_on" }));
          } catch (e) { log("LOCAL_DISCONNECT_REQUIRED_FAILED", { error: e.message }); }
        })();
        return;
      }
      if (classifyFatal(message?.reason)) w.fatalGeneration = generation;
    });
    client.on("end", (reason) => {
      if (generation !== w.generation || w.client !== client) return;
      w.connectInFlight = false;
      w.playJoined = false;
      clearConnectionTimers();
      stopTimer("heartbeat");
      log("CONNECTION_ENDED", { reason: String(reason ?? "unknown").slice(0, 200), generation });
      if (w.stopped) return;
      if (w.waitingForLocalDisconnect) {
        startWaitingForLocalDisconnect();
        return;
      }
      const fatal = w.fatalGeneration === generation || classifyFatal(reason);
      if (w.sessionId && w.needsVerification && !w.positionResolved) {
        if (fatal) {
          void failHandoff(`disconnected: ${reason ?? "unknown"}`);
          return;
        }
        if (now() > w.handoffDeadline) {
          void failHandoff("handoff_timeout_disconnected", { verification: verificationPayload(false, "timeout") });
          return;
        }
        log("HANDOFF_DISCONNECTED_RETRYING", { sessionId: w.sessionId });
      }
      scheduleReconnect();
    });

    // Authentication resolved (cached session or browser-approved code).
    client.on("session", () => {
      if (!alive()) return;
      if (w.authPending) {
        w.authPending = false;
        stopTimer("authWait");
        log("WORKER_AUTHENTICATED", { username: client.username, uuid: client.uuid });
        if (w.sessionId) {
          void backendRequest("POST", `/api/v1/sessions/${w.sessionId}/handoff/auth_ok`, workerBody())
            .catch((e) => log("AUTH_OK_REPORT_FAILED", { error: e.message }));
        }
      }
    });

    stopTimer("play");
    const armPlayTimeout = () => {
      w.timers.play = setTimeout(() => {
        if (!alive() || w.playJoined) return;
        // While the user is approving the browser code, do not kill the login.
        if (w.authPending) { armPlayTimeout(); return; }
        log("PLAY_TIMEOUT", { generation });
        try { client.end("play_timeout"); } catch {}
      }, cfg.playTimeoutMs);
      w.timers.play.unref?.();
    };
    armPlayTimeout();
  }
  w.connectToServer = connectToServer;

  async function startHandoff(session, { alreadyClaimed = false } = {}) {
    if (w.sessionId || w.connectInFlight) return false;
    w.session = session;
    w.sessionId = session.id;
    w.ownerClientId = session.clientId || null;
    w.handoffDeadline = now() + cfg.handoffTimeoutMs;
    w.needsVerification = true;
    w.handoffFailed = false;
    w.sessionReleased = false;
    w.authPending = false;
    w.waitingForLocalDisconnect = false;
    w.sequentialAttempts = 0;
    w.sequentialRetryAt = 0;
    w.verificationChallenges = 0;
    w.positionResolved = false;
    w.positionVerified = false;
    w.correctionAttempted = false;
    w.correctionPacketSeen = false;
    w.readyReported = false;
    w.identityVerified = false;

    const ps = session.playerState || {};
    w.expectedIdentity = (ps.uuid || ps.username) ? { uuid: ps.uuid || null, username: ps.username || null } : null;
    w.targetPosition = (Number.isFinite(ps.x) && Number.isFinite(ps.y) && Number.isFinite(ps.z)) ? {
      x: ps.x, y: ps.y, z: ps.z, yaw: ps.yaw ?? 0, pitch: ps.pitch ?? 0,
      dimension: ps.dimension || null, gameMode: gamemodeName(ps.gameMode),
    } : null;
    w.lastKnownPosition = null;
    log("HANDOFF_STARTED", { sessionId: session.id, targetPosition: w.targetPosition, expectedIdentity: w.expectedIdentity });
    saveState();
    if (!alreadyClaimed) {
      w.claimId = null;
      // Claim is normally done by pollOnce before startHandoff; keep a direct-path claim attempt.
    }
    setState(WorkerState.CLAIMED);
    connectToServer();
    return true;
  }
  w.startHandoff = startHandoff;

  async function pollOnce() {
    if (w.pollInFlight || w.stopped || w.sessionId || w.connectInFlight || w.state === WorkerState.PLAY_JOINED || w.state === WorkerState.POSITION_SYNC || w.state === WorkerState.ACTIVE) return;
    w.pollInFlight = true;
    try {
      const pendingPath = cfg.host
        ? `/api/v1/sessions/worker/pending?serverAddress=${encodeURIComponent(`${cfg.host}:${cfg.port}`)}`
        : "/api/v1/sessions/worker/pending";
      const res = await backendRequest("GET", pendingPath);
      if (res?.pending && res.session) {
        const claimed = await claimHandoff(res.session);
        if (claimed) await startHandoff(res.session, { alreadyClaimed: true });
      }
    } catch (e) {
      log("POLL_ERROR", { error: e.message });
    } finally {
      w.pollInFlight = false;
    }
  }
  w.pollOnce = pollOnce;

  async function recoverFromState() {
    const saved = loadState();
    if (!saved?.sessionId) return false;
    try {
      const s = await backendRequest("GET", `/api/v1/sessions/${saved.sessionId}?clientId=${encodeURIComponent(saved.ownerClientId || cfg.clientId)}`);
      if (!s || (cfg.host && s.serverAddress && s.serverAddress !== `${cfg.host}:${cfg.port}`)) { clearState(); return false; }
      if (["handoff_failed", "disconnected"].includes(s.status)) { clearState(); return false; }
      const session = { ...s, playerState: s.playerState || saved.playerState };
      w.claimId = saved.claimId || null;
      w.session = session;
      w.sessionId = s.id;
      w.ownerClientId = s.clientId;
      const ps = session.playerState || {};
      w.expectedIdentity = (ps.uuid || ps.username) ? { uuid: ps.uuid || null, username: ps.username || null } : null;
      w.targetPosition = Number.isFinite(ps.x) ? { x: ps.x, y: ps.y, z: ps.z, yaw: ps.yaw ?? 0, pitch: ps.pitch ?? 0, dimension: ps.dimension || null, gameMode: gamemodeName(ps.gameMode) } : null;
      w.needsVerification = !(s.status === "cloud_active" || s.status === "local_disconnected" || s.verification?.positionPreserved === true);
      w.positionVerified = s.verification?.positionPreserved === true;
      w.positionResolved = !w.needsVerification;
      w.handoffDeadline = now() + cfg.handoffTimeoutMs;
      log("SESSION_RECOVERED", { sessionId: s.id, backendStatus: s.status, needsVerification: w.needsVerification });
      if (["handoff_preparing", "remote_authenticating", "remote_established"].includes(s.status)) {
        const claimed = await claimHandoff(session);
        if (!claimed && s.status !== "remote_established") return false;
      }
      setState(WorkerState.CLAIMED);
      connectToServer();
      return true;
    } catch (e) {
      log("SESSION_RECOVERY_FAILED", { error: e.message });
      clearState();
      return false;
    }
  }

  function acquireLockSync() {
    try {
      const fd = fs.openSync(cfg.lockFile, "wx");
      fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
      fs.closeSync(fd);
      w.lockAcquired = true;
      log("LOCK_ACQUIRED", { lockFile: cfg.lockFile });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") { log("LOCK_FAILED", { error: e.message }); return false; }
      try {
        const content = fs.readFileSync(cfg.lockFile, "utf8");
        const [pidStr, tsStr] = content.trim().split("\n");
        const pid = parseInt(pidStr, 10);
        const ts = parseInt(tsStr, 10);
        let alive = false;
        try { process.kill(pid, 0); alive = true; } catch {}
        if (!alive || Date.now() - ts > 2 * 60 * 60 * 1000) {
          log("STALE_LOCK_DETECTED", { pid, timestamp: ts });
          fs.unlinkSync(cfg.lockFile);
          return acquireLockSync();
        }
      } catch {}
      log("LOCK_FAILED", { error: "another worker instance holds the lock" });
      return false;
    }
  }
  function releaseLockSync() {
    if (!w.lockAcquired) return;
    try {
      if (fs.existsSync(cfg.lockFile)) {
        const pid = parseInt(fs.readFileSync(cfg.lockFile, "utf8").trim().split("\n")[0], 10);
        if (pid === process.pid) fs.unlinkSync(cfg.lockFile);
      }
    } catch {}
    w.lockAcquired = false;
  }

  async function start() {
    if (cfg.lockEnabled && !acquireLockSync()) throw new Error("worker lock already held");
    // Optional HTTP health server (Render Web Services bind PORT and probe it).
    if (cfg.httpPort > 0) {
      w.httpServer = httpCreateServer((req, res) => {
        if (req.url === "/health" || req.url === "/") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            ok: true, service: "serverdock-cloud-worker", workerId: cfg.clientId,
            state: w.state, sessionId: w.sessionId, positionVerified: w.positionVerified,
            time: new Date().toISOString(),
          }));
        } else {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
        }
      });
      await new Promise((resolve, reject) => {
        w.httpServer.once("error", reject);
        w.httpServer.listen(cfg.httpPort, resolve);
      });
      log("HTTP_HEALTH_LISTENING", { port: cfg.httpPort });
    }
    stopTimer("poll");
    w.timers.poll = setInterval(() => { void pollOnce(); }, cfg.pollIntervalMs);
    w.timers.poll.unref?.();
    stopTimer("watchdog");
    w.timers.watchdog = setInterval(() => {
      if (w.client && w.playJoined && !w.stopped && now() - w.lastPacketAt > cfg.stallTimeoutMs) {
        log("WATCHDOG_TIMEOUT", { lastPacketAgeMs: now() - w.lastPacketAt });
        try { w.client.end("watchdog_timeout"); } catch {}
      }
    }, Math.max(5000, Math.min(30000, cfg.checkTimeoutInterval)));
    w.timers.watchdog.unref?.();
    // Microsoft auth is on-demand: it starts when a handoff is claimed
    // (see onMsaCode relay in connectToServer). No blocking startup login,
    // so polling/recall checks begin immediately after boot.
    stopTimer("sessionCheck");
    w.timers.sessionCheck = setInterval(() => {
      if (w.sessionId && w.playJoined && !w.stopped) void checkSessionReleased();
    }, 3000);
    w.timers.sessionCheck.unref?.();
    const recovered = await recoverFromState();
    if (!recovered) void pollOnce();
    log("WORKER_STARTED", { host: cfg.host, port: cfg.port, auth: cfg.auth, recovered });
    return w;
  }
  w.start = start;

  async function stop() {
    if (w.stopped) return;
    w.stopped = true;
    w.generation++;
    setState(WorkerState.SHUTTING_DOWN);
    for (const n of Object.keys(w.timers)) stopTimer(n);
    clearConnectionTimers();
    if (w.sessionId) {
      try { await heartbeat("disconnected"); } catch {}
    }
    await releaseClaim();
    clearState();
    try { w.client?.quit?.("ServerDock Cloud worker stopping"); } catch {}
    try { w.client?.end?.(); } catch {}
    w.client = null;
    if (w.httpServer) {
      await new Promise((resolve) => { try { w.httpServer.close(() => resolve()); } catch { resolve(); } });
      w.httpServer = null;
    }
    releaseLockSync();
    log("WORKER_STOPPED", {});
  }
  w.stop = stop;

  return w;
}

export function loadConfigFromEnvAndCreateWorker(deps = {}) {
  return createWorker(loadConfigFromEnv(), deps);
}

const isMain = (() => {
  try {
    const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
    return entry.endsWith(`${path.sep}worker.mjs`) || entry.endsWith("/worker.mjs");
  } catch { return false; }
})();

if (isMain) {
  const worker = loadConfigFromEnvAndCreateWorker();
  const shutdown = () => { void worker.stop().finally(() => process.exit(0)); };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  worker.start().then(() => {
    // Keep the process alive even if all timers were unref'd during idle polling.
    setInterval(() => {}, 1000);
  }).catch((e) => { console.error("[worker] Fatal:", e?.message || e); process.exit(1); });
}
