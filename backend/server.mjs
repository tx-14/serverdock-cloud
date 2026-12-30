import { createServer as httpCreateServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";

const ORIGINS = ["local", "worker"];
const HANDOFF_STATES = [
  "local_connected",
  "connected",
  "parked",
  "handoff_preparing",
  "remote_authenticating",
  "remote_established",
  "remote_verified",
  "remote_verified_position_mismatch",
  "auth_pending",
  "waiting_local_disconnect",
  "awaiting_worker",
  "local_disconnected",
  "cloud_active",
  "handoff_failed",
  "disconnected",
  "resume_requested",
  "disconnect_requested"
];
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ADDRESS_RE = /^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;
const MAX_BODY = 64 * 1024;
const RATE_LIMIT_PER_MIN = 120;

function tokenEquals(provided, expected) {
  const a = Buffer.from(String(provided ?? ""));
  const b = Buffer.from(String(expected ?? ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

class Store {
  constructor(dataFile) {
    this.dataFile = dataFile || null;
    this.byId = new Map();
    if (this.dataFile && existsSync(this.dataFile)) {
      try {
        const arr = JSON.parse(readFileSync(this.dataFile, "utf8"));
        if (Array.isArray(arr)) for (const s of arr) if (s && s.id) this.byId.set(s.id, s);
      } catch { /* start empty on corrupt file */ }
    }
  }
  save() {
    if (!this.dataFile) return;
    const tmp = this.dataFile + ".tmp";
    writeFileSync(tmp, JSON.stringify([...this.byId.values()], null, 2));
    renameSync(tmp, this.dataFile);
  }
  put(s) { this.byId.set(s.id, s); this.save(); }
  get(id) { return this.byId.get(id); }
  delete(id) { const had = this.byId.delete(id); if (had) this.save(); return had; }
  listByClient(clientId) {
    return [...this.byId.values()]
      .filter((s) => s.clientId === clientId)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
  // Worker coordination: find sessions awaiting handoff for a server.
  // Expired claims return to the pending pool (crash recovery).
  findPendingHandoff(serverAddress) {
    let changed = false;
    for (const s of this.byId.values()) {
      if (serverAddress && s.serverAddress !== serverAddress) continue;
      const claimExpired = !s.claimExpiresAt || new Date(s.claimExpiresAt) <= new Date();
      if (claimExpired && (s.status === "remote_authenticating" || s.status === "remote_established")) {
        s.status = "handoff_preparing";
        s.workerId = null;
        s.claimId = null;
        s.claimExpiresAt = null;
        changed = true;
      }
      if (s.status === "handoff_preparing") {
        if (changed) this.save();
        return s;
      }
    }
    if (changed) this.save();
    return null;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}
function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(Object.assign(new Error("invalid json"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function validateHandoffState(status) {
  return HANDOFF_STATES.includes(status);
}

// Monotonic handoff progression for heartbeats: a late heartbeat must never
// drag the session backwards (e.g. remote_established -> remote_authenticating).
const STATUS_RANK = {
  local_connected: 0,
  parked: 0,
  connected: 1,
  handoff_preparing: 2,
  auth_pending: 3,
  waiting_local_disconnect: 3,
  awaiting_worker: 3,
  remote_authenticating: 3,
  remote_established: 4,
  remote_verified: 6,
  remote_verified_position_mismatch: 5,
  cloud_active: 7,
};
function heartbeatStatusAllowed(current, incoming) {
  if (!validateHandoffState(incoming)) return false;
  // Terminal/explicit states always win.
  if (["disconnected", "disconnect_requested", "resume_requested", "handoff_failed", "local_disconnected"].includes(incoming)) return true;
  const cur = STATUS_RANK[current];
  const inc = STATUS_RANK[incoming];
  if (cur === undefined || inc === undefined) return true;
  return inc >= cur;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const DIMENSION_RE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

function finiteNumber(v) { return typeof v === "number" && Number.isFinite(v); }

function sanitizePosition(p) {
  if (!p || typeof p !== "object") return null;
  const out = {};
  for (const k of ["x", "y", "z", "yaw", "pitch", "health", "food"]) {
    if (p[k] !== undefined) {
      if (!finiteNumber(p[k])) return null;
      out[k] = p[k];
    }
  }
  if (out.x !== undefined && (out.x < -30000000 || out.x > 30000000)) return null;
  if (out.y !== undefined && (out.y < -4096 || out.y > 4096)) return null;
  if (out.z !== undefined && (out.z < -30000000 || out.z > 30000000)) return null;
  if (out.yaw !== undefined && (out.yaw < -360 || out.yaw > 360)) return null;
  if (out.pitch !== undefined && (out.pitch < -90 || out.pitch > 90)) return null;
  if (p.dimension !== undefined) {
    if (!DIMENSION_RE.test(String(p.dimension))) return null;
    out.dimension = String(p.dimension);
  }
  if (p.gameMode !== undefined) {
    if (!["survival", "creative", "adventure", "spectator"].includes(String(p.gameMode))) return null;
    out.gameMode = String(p.gameMode);
  }
  return out;
}

function sanitizeVerification(v) {
  if (!v || typeof v !== "object") return null;
  const expected = v.expected !== undefined ? sanitizePosition(v.expected) : undefined;
  const actual = v.actual !== undefined ? sanitizePosition(v.actual) : undefined;
  if ((v.expected !== undefined && !expected) || (v.actual !== undefined && !actual)) return null;
  const out = { positionPreserved: v.positionPreserved === true };
  if (expected) out.expected = expected;
  if (actual) out.actual = actual;
  if (finiteNumber(v.deltaBlocks)) out.deltaBlocks = v.deltaBlocks;
  if (finiteNumber(v.yawDelta)) out.yawDelta = v.yawDelta;
  if (finiteNumber(v.pitchDelta)) out.pitchDelta = v.pitchDelta;
  if (v.identity && typeof v.identity === "object") {
    const id = {};
    if (v.identity.uuid !== undefined) {
      if (!UUID_RE.test(String(v.identity.uuid))) return null;
      id.uuid = String(v.identity.uuid);
    }
    if (v.identity.username !== undefined) {
      if (!USERNAME_RE.test(String(v.identity.username))) return null;
      id.username = String(v.identity.username);
    }
    if (v.identity.expectedUuid !== undefined) {
      if (!UUID_RE.test(String(v.identity.expectedUuid))) return null;
      id.expectedUuid = String(v.identity.expectedUuid);
    }
    if (v.identity.authMode !== undefined) {
      if (!["offline", "microsoft", "mojang"].includes(String(v.identity.authMode))) return null;
      id.authMode = String(v.identity.authMode);
    }
    if (v.identity.verified !== undefined) id.verified = v.identity.verified === true;
    out.identity = id;
  }
  return out;
}

function offlineUuid(username) {
  const ns = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const hash = createHash("md5").update(ns).update(String(username), "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function validatePlayerState(ps) {
  if (ps === undefined || ps === null) return null;
  if (typeof ps !== "object") return "invalid";
  const pos = sanitizePosition(ps);
  if (!pos) return "invalid";
  if (ps.uuid !== undefined && !UUID_RE.test(String(ps.uuid))) return "invalid";
  if (ps.username !== undefined && !USERNAME_RE.test(String(ps.username))) return "invalid";
  return pos;
}

export function createApp({ token, dataFile } = {}) {
  const expectedToken = token ?? process.env.BACKEND_API_TOKEN ?? "";
  const store = new Store(dataFile ?? process.env.DATA_FILE ?? null);
  const rate = new Map(); // ip -> {windowStart, count}

  function rateLimited(req) {
    const ip = req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let e = rate.get(ip);
    if (!e || now - e.windowStart > 60000) { e = { windowStart: now, count: 0 }; rate.set(ip, e); }
    e.count += 1;
    return e.count > RATE_LIMIT_PER_MIN;
  }

  function authorized(req) {
    if (!expectedToken) return false;
    const header = req.headers.authorization || "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
    const apiKey = req.headers["x-api-key"] || "";
    return tokenEquals(bearer, expectedToken) || tokenEquals(apiKey, expectedToken);
  }

  function ownSession(req, url, id) {
    const clientId = url.searchParams.get("clientId");
    const s = store.get(id);
    if (!s || s.clientId !== clientId) return null;
    return s;
  }

  const server = httpCreateServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (rateLimited(req)) return sendError(res, 429, "rate_limited", "too many requests");

      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { ok: true, service: "serverdock-cloud-backend", time: new Date().toISOString() });
      }
      if (!url.pathname.startsWith("/api/v1/")) return sendError(res, 404, "not_found", "route not found");
      if (!expectedToken) return sendError(res, 503, "misconfigured", "BACKEND_API_TOKEN is not set on the server");
      if (!authorized(req)) return sendError(res, 401, "unauthorized", "invalid or missing API token");

      const parts = url.pathname.split("/").filter(Boolean); // api, v1, sessions, [id], [action]
      if (parts[2] !== "sessions") return sendError(res, 404, "not_found", "route not found");
      const id = parts[3];
      const action = parts[4];

      if (req.method === "POST" && !id) {
        return sendError(res, 404, "not_found", "use /sessions/register");
      }
      if (req.method === "POST" && id === "register" && !action) {
        const body = await readBody(req);
        const clientId = String(body.clientId ?? "");
        const serverAddress = String(body.serverAddress ?? "");
        const origin = String(body.origin ?? "local");
        if (!CLIENT_ID_RE.test(clientId)) return sendError(res, 400, "validation", "clientId must be 1-64 chars [A-Za-z0-9_-]");
        if (!ADDRESS_RE.test(serverAddress)) return sendError(res, 400, "validation", "serverAddress must be host[:port]");
        if (!ORIGINS.includes(origin)) return sendError(res, 400, "validation", "origin must be local or worker");
        const sid = body.id ? String(body.id) : randomUUID();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(sid)) return sendError(res, 400, "validation", "id has invalid format");
        const existing = store.get(sid);
        if (existing && existing.clientId !== clientId) return sendError(res, 409, "conflict", "session id already registered to another client");
        const now = new Date().toISOString();
        const session = {
          id: sid,
          clientId,
          serverAddress,
          serverName: String(body.serverName ?? "").slice(0, 128),
          origin,
          status: existing?.status && body.status === undefined ? existing.status : String(body.status ?? "local_connected").slice(0, 32),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          lastHeartbeatAt: now,
          resumeRequestedAt: existing?.resumeRequestedAt ?? null,
          disconnectRequestedAt: existing?.disconnectRequestedAt ?? null,
          // Handoff fields
          playerState: body.playerState ?? null, // { position, inventory, health, ... }
          handoffStartedAt: null,
          workerConnectedAt: null,
          verifiedAt: null,
          // Claim fields
          workerId: null,
          claimId: null,
          claimExpiresAt: null,
          verification: null,
          authPending: null,
          lastWorkerHeartbeatAt: null,
        };
        store.put(session);
        return sendJson(res, existing ? 200 : 201, session);
      }

      if (req.method === "GET" && !id) {
        const clientId = url.searchParams.get("clientId") || "";
        if (!CLIENT_ID_RE.test(clientId)) return sendError(res, 400, "validation", "clientId query parameter is required");
        return sendJson(res, 200, store.listByClient(clientId));
      }

      if (!id || id === "register") return sendError(res, 404, "not_found", "route not found");

      if (req.method === "GET" && !action) {
        const s = ownSession(req, url, id);
        if (!s) return sendError(res, 404, "not_found", "session not found");
        return sendJson(res, 200, s);
      }

      if (req.method === "DELETE" && !action) {
        const s = ownSession(req, url, id);
        if (!s) return sendError(res, 404, "not_found", "session not found");
        store.delete(id);
        res.writeHead(204);
        return res.end();
      }

      if (req.method === "POST" && (action === "resume" || action === "disconnect" || action === "heartbeat")) {
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? url.searchParams.get("clientId") ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = body.claimId !== undefined ? String(body.claimId) : null;
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        if (claimId && s.claimId && s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        const now = new Date().toISOString();
        if (action === "resume") { s.resumeRequestedAt = now; s.status = "resume_requested"; }
        if (action === "disconnect") { s.disconnectRequestedAt = now; s.status = "disconnect_requested"; }
        if (action === "heartbeat") {
          s.lastHeartbeatAt = now;
          s.lastWorkerHeartbeatAt = now;
          if (typeof body.status === "string" && body.status && heartbeatStatusAllowed(s.status, body.status)) s.status = body.status.slice(0, 32);
          // Renew an active claim so a healthy worker is never displaced mid-session.
          if (s.claimId && (!claimId || s.claimId === claimId)) {
            s.claimExpiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
          }
          if (body.position !== undefined) {
            const pos = sanitizePosition(body.position);
            if (!pos) return sendError(res, 400, "validation", "position is invalid");
            s.workerPosition = pos;
          }
          if (body.minecraftState !== undefined) s.minecraftState = String(body.minecraftState).slice(0, 64);
          if (body.positionVerified !== undefined) s.positionVerified = body.positionVerified === true;
          if (body.identityVerified !== undefined) s.identityVerified = body.identityVerified === true;
        }
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      // HANDOFF PROTOCOL ENDPOINTS
      if (req.method === "POST" && action === "handoff" && parts[5] === "claim") {
        // Worker claims a pending handoff. body.clientId is the session owner;
        // body.workerId is the claiming worker (defaults to owner for legacy callers).
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = String(body.workerId ?? clientId);
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (!CLIENT_ID_RE.test(workerId)) return sendError(res, 400, "validation", "workerId is invalid");
        const claimActive = s.claimExpiresAt && new Date(s.claimExpiresAt) > new Date();
        const claimable = s.status === "handoff_preparing" ||
          ((s.status === "remote_authenticating" || s.status === "remote_established") && !claimActive);
        if (!claimable) {
          return sendError(res, 400, "invalid_state", "session not in a claimable state");
        }
        if (claimActive && s.workerId && s.workerId !== workerId) {
          return sendError(res, 409, "claimed", "session already claimed by another worker");
        }
        // Same worker reclaiming/extending its own claim keeps the claimId.
        const renewing = claimActive && s.workerId === workerId && s.claimId;
        const claimId = renewing ? s.claimId : randomUUID();
        const claimExpiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString(); // 5 min claim, renewed by heartbeat
        s.workerId = workerId;
        s.claimId = claimId;
        s.claimExpiresAt = claimExpiresAt;
        s.status = "remote_authenticating";
        s.updatedAt = new Date().toISOString();
        store.put(s);
        return sendJson(res, 200, { claimed: true, claimId, claimExpiresAt, workerId });
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "release") {
        // Worker releases a claim. Verified/active sessions keep their status:
        // releasing a finished handoff must not resurrect it as pending.
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = String(body.claimId ?? "");
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        s.workerId = null;
        s.claimId = null;
        s.claimExpiresAt = null;
        if (s.status === "remote_authenticating" || s.status === "remote_established") {
          s.status = "handoff_preparing";
        }
        s.updatedAt = new Date().toISOString();
        store.put(s);
        return sendJson(res, 200, { released: true });
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "start") {
        // Local client initiates handoff
        const body = await readBody(req);
        const clientId = String(body.clientId ?? "");
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (s.status !== "local_connected" && s.status !== "parked") {
          return sendError(res, 400, "invalid_state", "session not in a state that allows handoff");
        }
        const now = new Date().toISOString();
        if (body.playerState !== undefined && body.playerState !== null) {
          if (validatePlayerState(body.playerState) === "invalid") {
            return sendError(res, 400, "validation", "playerState is invalid");
          }
        }
        s.status = "handoff_preparing";
        s.handoffStartedAt = now;
        s.playerState = body.playerState ?? s.playerState; // { position, inventory, health, dimension, gamemode, ... }
        s.workerId = null;
        s.claimId = null;
        s.claimExpiresAt = null;
        s.verification = null;
        s.authPending = null;
        s.positionVerified = false;
        s.identityVerified = false;
        s.lastError = null;
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "worker_ready") {
        // Worker signals it has connected to the server (claimed worker only).
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = body.claimId !== undefined ? String(body.claimId) : null;
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        if (claimId && s.claimId && s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        if (!["handoff_preparing", "remote_authenticating", "awaiting_worker"].includes(s.status)) {
          return sendError(res, 400, "invalid_state", "session not awaiting worker");
        }
        const now = new Date().toISOString();
        s.status = "remote_established";
        s.workerConnectedAt = now;
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "verify") {
        // Worker verifies identity + authoritative server position.
        // positionPreserved must be true for remote_verified; a preserved=false
        // report is recorded as remote_verified_position_mismatch (never success).
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = body.claimId !== undefined ? String(body.claimId) : null;
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        if (claimId && s.claimId && s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        if (s.status !== "remote_established") {
          return sendError(res, 400, "invalid_state", "worker not yet established");
        }
        const verification = sanitizeVerification(body.verification ?? {});
        if (!verification) return sendError(res, 400, "validation", "verification is invalid");
        // Identity cross-check against the captured playerState.
        const expectedUuid = s.playerState?.uuid;
        const expectedName = s.playerState?.username;
        const gotUuid = verification.identity?.uuid;
        const gotName = verification.identity?.username;
        // On offline-mode servers the server UUID is derived from the username,
        // not the launcher/premium UUID captured by the mod.
        const compareUuid = verification.identity?.expectedUuid ||
          (verification.identity?.authMode === "offline" && expectedName ? offlineUuid(expectedName) : expectedUuid);
        if (compareUuid && gotUuid && String(compareUuid).replace(/-/g, "").toLowerCase() !== String(gotUuid).replace(/-/g, "").toLowerCase()) {
          return sendError(res, 409, "identity_mismatch", "worker UUID does not match captured player");
        }
        if (expectedName && gotName && String(expectedName).toLowerCase() !== String(gotName).toLowerCase()) {
          return sendError(res, 409, "identity_mismatch", "worker username does not match captured player");
        }
        const now = new Date().toISOString();
        s.verification = verification;
        s.verifiedAt = now;
        s.identityVerified = verification.identity?.verified === true;
        s.positionVerified = verification.positionPreserved === true;
        s.status = verification.positionPreserved ? "remote_verified" : "remote_verified_position_mismatch";
        if (!verification.positionPreserved) s.lastError = "position_not_preserved";
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "complete") {
        // Local client confirms it can disconnect (after verification)
        const body = await readBody(req);
        const clientId = String(body.clientId ?? "");
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (s.status !== "remote_verified" || s.verification?.positionPreserved !== true) {
          return sendError(res, 400, "invalid_state", "session not verified with preserved position");
        }
        const now = new Date().toISOString();
        s.status = "local_disconnected";
        s.updatedAt = now;
        store.put(s);
        // After a brief moment, transition to cloud_active
        setTimeout(() => {
          const sess = store.get(id);
          if (sess && sess.status === "local_disconnected") {
            sess.status = "cloud_active";
            sess.updatedAt = new Date().toISOString();
            store.put(sess);
          }
        }, 2000);
        return sendJson(res, 200, s);
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "fail") {
        // Handoff failed before verification - local client stays connected.
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = body.claimId !== undefined ? String(body.claimId) : null;
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        if (claimId && s.claimId && s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        if (body.verification !== undefined) {
          const verification = sanitizeVerification(body.verification);
          if (!verification) return sendError(res, 400, "validation", "verification is invalid");
          s.verification = verification;
          s.positionVerified = verification.positionPreserved === true;
        }
        const now = new Date().toISOString();
        s.status = "handoff_failed";
        s.lastError = String(body.error ?? "unknown");
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      // AUTH DEVICE-CODE RELAY: worker publishes the one-time Microsoft code
      // for the owning mod client, which displays it and opens the browser.
      if (req.method === "POST" && action === "handoff" && parts[5] === "auth_code") {
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = body.claimId !== undefined ? String(body.claimId) : null;
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        if (claimId && s.claimId && s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        const userCode = String(body.userCode ?? "").slice(0, 32);
        const verificationUri = String(body.verificationUri ?? "https://www.microsoft.com/link").slice(0, 300);
        // Link with the code prefilled (?otc=...). Fall back to building it
        // here so older workers still deliver a working browser URL.
        let verificationUriComplete = String(body.verificationUriComplete ?? "").slice(0, 300);
        if (!/^https:\/\//.test(verificationUriComplete)) {
          verificationUriComplete = userCode
            ? `${verificationUri}${verificationUri.includes("?") ? "&" : "?"}otc=${encodeURIComponent(userCode)}`
            : verificationUri;
        }
        if (!/^[A-Z0-9-]{4,32}$/i.test(userCode)) return sendError(res, 400, "validation", "userCode is invalid");
        if (!/^https:\/\//.test(verificationUri)) return sendError(res, 400, "validation", "verificationUri must be https");
        const expiresIn = Math.min(900, Math.max(60, parseInt(body.expiresInSeconds ?? 900, 10) || 900));
        const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
        s.authPending = { verificationUri, verificationUriComplete, userCode, expiresAt };
        if (s.status === "remote_authenticating" || s.status === "handoff_preparing") s.status = "auth_pending";
        s.updatedAt = new Date().toISOString();
        store.put(s);
        return sendJson(res, 200, { ok: true, expiresAt });
      }

      if (req.method === "GET" && action === "handoff" && parts[5] === "auth_code") {
        const s = ownSession(req, url, id);
        if (!s) return sendError(res, 404, "not_found", "session not found");
        if (!s.authPending || new Date(s.authPending.expiresAt) <= new Date()) {
          return sendJson(res, 200, { pending: false });
        }
        return sendJson(res, 200, { pending: true, ...s.authPending });
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "auth_ok") {
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = body.claimId !== undefined ? String(body.claimId) : null;
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        if (claimId && s.claimId && s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        s.authPending = null;
        if (s.status === "auth_pending") s.status = "remote_authenticating";
        s.updatedAt = new Date().toISOString();
        store.put(s);
        return sendJson(res, 200, { ok: true });
      }

      // SEQUENTIAL TAKEOVER: worker reports the server rejected its duplicate
      // login; the owning mod then disconnects itself and signals the worker.
      if (req.method === "POST" && action === "handoff" && parts[5] === "local_disconnect_required") {
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const workerId = body.workerId !== undefined ? String(body.workerId) : null;
        const claimId = body.claimId !== undefined ? String(body.claimId) : null;
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (workerId && s.workerId && s.workerId !== workerId) return sendError(res, 403, "forbidden", "worker ID mismatch");
        if (claimId && s.claimId && s.claimId !== claimId) return sendError(res, 403, "forbidden", "claim ID mismatch");
        // Idempotent after the mod already signalled: repeated duplicate-login
        // rejections during the sequential retry loop must not error (and
        // must NOT flip the status back — the mod will not signal twice).
        if (s.status === "awaiting_worker") {
          return sendJson(res, 200, { ...s, alreadySignal: true });
        }
        if (!["handoff_preparing", "remote_authenticating", "auth_pending"].includes(s.status)) {
          return sendError(res, 400, "invalid_state", "session not awaiting worker login");
        }
        s.status = "waiting_local_disconnect";
        s.lastError = String(body.reason ?? "already_logged_on").slice(0, 200);
        s.updatedAt = new Date().toISOString();
        store.put(s);
        return sendJson(res, 200, s);
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "local_disconnected") {
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (s.status !== "waiting_local_disconnect") {
          return sendError(res, 400, "invalid_state", "session not waiting for local disconnect");
        }
        s.status = "awaiting_worker";
        s.updatedAt = new Date().toISOString();
        store.put(s);
        return sendJson(res, 200, s);
      }

      // WORKER COORDINATION: poll for pending handoffs (address optional:
      // a worker without a fixed MC_HOST claims any pending handoff and
      // connects to the address captured in that session's playerState).
      if (req.method === "GET" && id === "worker" && action === "pending") {
        const serverAddress = url.searchParams.get("serverAddress");
        if (serverAddress && !ADDRESS_RE.test(serverAddress)) {
          return sendError(res, 400, "validation", "serverAddress is invalid");
        }
        const pending = store.findPendingHandoff(serverAddress);
        if (!pending) return sendJson(res, 200, { pending: false });
        return sendJson(res, 200, {
          pending: true,
          session: {
            id: pending.id,
            serverAddress: pending.serverAddress,
            serverName: pending.serverName,
            playerState: pending.playerState,
            clientId: pending.clientId,
            status: pending.status,
            claimExpiresAt: pending.claimExpiresAt,
          }
        });
      }

      return sendError(res, 404, "not_found", "route not found");
    } catch (err) {
      const status = err.status && Number.isInteger(err.status) ? err.status : 500;
      if (status >= 500) console.error("backend error:", err.message);
      if (!res.headersSent) sendError(res, status, status === 400 ? "validation" : "internal", status >= 500 ? "internal error" : err.message);
    }
  });

  return { server, store };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("server.mjs")) {
  const port = Number(process.env.PORT || 10000);
  const { server } = createApp();
  server.listen(port, () => console.log(`serverdock-cloud-backend listening on ${port}`));
}