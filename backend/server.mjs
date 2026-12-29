import { createServer as httpCreateServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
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
  // Worker coordination: find sessions awaiting handoff for a server
  findPendingHandoff(serverAddress) {
    for (const s of this.byId.values()) {
      if (s.serverAddress === serverAddress && s.status === "handoff_preparing") {
        return s;
      }
    }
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
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        const now = new Date().toISOString();
        if (action === "resume") { s.resumeRequestedAt = now; s.status = "resume_requested"; }
        if (action === "disconnect") { s.disconnectRequestedAt = now; s.status = "disconnect_requested"; }
        if (action === "heartbeat") {
          s.lastHeartbeatAt = now;
          if (typeof body.status === "string" && body.status && validateHandoffState(body.status)) s.status = body.status.slice(0, 32);
        }
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      // HANDOFF PROTOCOL ENDPOINTS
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
        s.status = "handoff_preparing";
        s.handoffStartedAt = now;
        s.playerState = body.playerState ?? s.playerState; // { position, inventory, health, dimension, gamemode, ... }
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      if (req.method === "POST" && action === "handoff" && parts[5] === "worker_ready") {
        // Worker signals it has connected to the server
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (s.status !== "handoff_preparing" && s.status !== "remote_authenticating") {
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
        // Worker verifies player is online and visible in player list
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        if (s.status !== "remote_established") {
          return sendError(res, 400, "invalid_state", "worker not yet established");
        }
        const now = new Date().toISOString();
        s.status = "remote_verified";
        s.verifiedAt = now;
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
        if (s.status !== "remote_verified") {
          return sendError(res, 400, "invalid_state", "session not verified by worker");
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
        // Handoff failed - local client stays connected
        const body = await readBody(req).catch(() => ({}));
        const clientId = String(body.clientId ?? "");
        const s = store.get(id);
        if (!s || s.clientId !== clientId) return sendError(res, 404, "not_found", "session not found");
        const now = new Date().toISOString();
        s.status = "handoff_failed";
        s.lastError = String(body.error ?? "unknown");
        s.updatedAt = now;
        store.put(s);
        return sendJson(res, 200, s);
      }

      // WORKER COORDINATION: poll for pending handoffs
      if (req.method === "GET" && id === "worker" && action === "pending") {
        const serverAddress = url.searchParams.get("serverAddress");
        if (!serverAddress || !ADDRESS_RE.test(serverAddress)) {
          return sendError(res, 400, "validation", "serverAddress query parameter required");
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