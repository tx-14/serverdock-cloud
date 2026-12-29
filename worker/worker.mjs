import mc from "minecraft-protocol";

/**
 * ServerDock Cloud Worker - Headless Minecraft Protocol Client
 *
 * Maintains a genuine, authenticated Minecraft protocol connection to a server
 * independently of the local game client. This is the ONLY way a player can
 * remain genuinely online after the local Minecraft client disconnects.
 *
 * Architecture:
 * - Polls backend for pending handoffs matching its configured server
 * - When handoff_preparing session found: authenticates, joins server
 * - Reports worker_ready -> backend verifies -> local client disconnects
 * - Maintains connection with heartbeats, auto-reconnect on disconnect
 *
 * Auth modes:
 * - "offline": No Microsoft auth (offline-mode servers only, for testing)
 * - "microsoft": Legitimate Microsoft/Minecraft auth via minecraft-protocol
 *   Requires MC_REFRESH_TOKEN environment variable (never logged)
 *
 * Environment variables:
 * - MC_HOST: Target server hostname (required)
 * - MC_PORT: Target server port (default 25565)
 * - MC_USERNAME: Username for offline auth (default: "CloudDockWorker")
 * - MC_AUTH: "offline" or "microsoft" (default: "offline")
 * - MC_REFRESH_TOKEN: Microsoft refresh token (required for microsoft auth)
 * - MC_VERSION: Protocol version (default: auto-detect)
 * - BACKEND_URL: Backend API URL (e.g. https://serverdock-cloud-backend.onrender.com)
 * - BACKEND_API_TOKEN: Backend authentication token
 * - CLIENT_ID: Worker client ID (default: "worker-1")
 * - HEARTBEAT_MS: Backend heartbeat interval (default: 30000)
 * - POLL_INTERVAL_MS: Backend poll interval for pending handoffs (default: 5000)
 */

function requiredEnv(name) {
  const val = process.env[name];
  if (!val) {
    console.error(`[worker] Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return val;
}

const CONFIG = {
  host: requiredEnv("MC_HOST"),
  port: Number(process.env.MC_PORT || 25565),
  username: process.env.MC_USERNAME || "CloudDockWorker",
  auth: process.env.MC_AUTH || "offline",
  version: process.env.MC_VERSION || null,
  backendUrl: process.env.BACKEND_URL || null,
  backendToken: process.env.BACKEND_API_TOKEN || null,
  clientId: process.env.CLIENT_ID || "worker-1",
  heartbeatMs: Number(process.env.HEARTBEAT_MS || 30000),
  pollIntervalMs: Number(process.env.POLL_INTERVAL_MS || 5000),
};

if (CONFIG.auth === "microsoft" && !process.env.MC_REFRESH_TOKEN) {
  console.error("[worker] MC_REFRESH_TOKEN required for microsoft auth");
  process.exit(1);
}

if (!CONFIG.backendUrl || !CONFIG.backendToken) {
  console.error("[worker] BACKEND_URL and BACKEND_API_TOKEN required");
  process.exit(1);
}

console.log(`[worker] Starting for ${CONFIG.host}:${CONFIG.port} (auth: ${CONFIG.auth})`);
console.log(`[worker] Backend: ${CONFIG.backendUrl}`);

let currentClient = null;
let stopped = false;
let reconnectTimer = null;
let heartbeatTimer = null;
let pollTimer = null;
let currentSessionId = null;
let reconnectAttempt = 0;
let isInHandoff = false;
let handoffSession = null;

async function backendRequest(method, path, body = null) {
  const url = `${CONFIG.backendUrl}${path}`;
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${CONFIG.backendToken}`,
  };
  const options = { method, headers, signal: AbortSignal.timeout(10000) };
  if (body !== null) options.body = JSON.stringify(body);
  const res = await fetch(url, options);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function reportHeartbeat(sessionId, status) {
  try {
    await backendRequest("POST", `/api/v1/sessions/${sessionId}/heartbeat`, {
      clientId: CONFIG.clientId,
      status,
    });
  } catch (err) {
    console.warn(`[worker] Heartbeat failed: ${err.message}`);
  }
}

async function reportHandoffWorkerReady(sessionId) {
  try {
    await backendRequest("POST", `/api/v1/sessions/${sessionId}/handoff/worker_ready`, {
      clientId: CONFIG.clientId,
    });
  } catch (err) {
    console.warn(`[worker] worker_ready failed: ${err.message}`);
  }
}

async function reportHandoffVerify(sessionId) {
  try {
    await backendRequest("POST", `/api/v1/sessions/${sessionId}/handoff/verify`, {
      clientId: CONFIG.clientId,
    });
  } catch (err) {
    console.warn(`[worker] verify failed: ${err.message}`);
  }
}

async function reportHandoffFail(sessionId, error) {
  try {
    await backendRequest("POST", `/api/v1/sessions/${sessionId}/handoff/fail`, {
      clientId: CONFIG.clientId,
      error,
    });
  } catch (err) {
    console.warn(`[worker] fail report failed: ${err.message}`);
  }
}

async function pollPendingHandoff() {
  if (isInHandoff || stopped) return;
  try {
    const res = await backendRequest("GET", `/api/v1/sessions/worker/pending?serverAddress=${encodeURIComponent(`${CONFIG.host}:${CONFIG.port}`)}`);
    if (res.pending && res.session) {
      console.log(`[worker] Found pending handoff: ${res.session.id}`);
      await startHandoff(res.session);
    }
  } catch (err) {
    console.warn(`[worker] Poll error: ${err.message}`);
  }
}

async function startHandoff(session) {
  if (isInHandoff) return;
  isInHandoff = true;
  handoffSession = session;
  currentSessionId = session.id;

  console.log(`[worker] Starting handoff for session ${session.id}`);

  // Update backend: worker is authenticating
  try {
    await backendRequest("POST", `/api/v1/sessions/${session.id}/heartbeat`, {
      clientId: CONFIG.clientId,
      status: "remote_authenticating",
    });
  } catch {}

  connectToServer(session);
}

function connectToServer(session) {
  if (stopped) return;

  const options = {
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.username,
    auth: CONFIG.auth,
    version: CONFIG.version,
  };

  if (CONFIG.auth === "microsoft" && process.env.MC_REFRESH_TOKEN) {
    options.refreshToken = process.env.MC_REFRESH_TOKEN;
  }

  // If playerState provided, we may need to handle position/entity state
  // minecraft-protocol doesn't directly support setting initial position
  // The server will spawn us at default spawn; we can teleport after join if needed

  try {
    currentClient = mc.createClient(options);
  } catch (err) {
    console.error(`[worker] Failed to create client: ${err.message}`);
    isInHandoff = false;
    handoffSession = null;
    scheduleReconnect();
    return;
  }

  let readyFired = false;
  let loginHandled = false;

  const handleLogin = () => {
    if (loginHandled || stopped) return;
    loginHandled = true;
    console.log(`[worker] Logged in as ${CONFIG.username} on ${CONFIG.host}:${CONFIG.port}`);
    reconnectAttempt = 0;

    if (isInHandoff && handoffSession) {
      // Report worker_ready to backend
      reportHandoffWorkerReady(handoffSession.id).then(() => {
        // After a short delay, verify player is in player list
        setTimeout(() => {
          if (currentClient && !stopped) {
            reportHandoffVerify(handoffSession.id);
          }
        }, 2000);
      });
    } else {
      // Normal connection - just heartbeat
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (currentSessionId) reportHeartbeat(currentSessionId, "connected");
      }, CONFIG.heartbeatMs);
      heartbeatTimer.unref?.();
    }
  };

  // minecraft-protocol events
  currentClient.on("playerJoin", handleLogin);
  currentClient.on("state", (newState) => {
    if (newState === "play") handleLogin();
  });

  currentClient.on("error", (err) => {
    console.error(`[worker] Client error: ${err.message}`);
  });

  currentClient.on("end", (reason) => {
    console.log(`[worker] Connection ended: ${reason ?? "unknown"}`);
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (isInHandoff) {
      // Handoff failed - report to backend
      reportHandoffFail(handoffSession?.id ?? currentSessionId, `disconnected: ${reason ?? "unknown"}`);
      isInHandoff = false;
      handoffSession = null;
    }
    scheduleReconnect();
  });

  currentClient.on("kicked", (reason) => {
    console.log(`[worker] Kicked: ${reason}`);
  });

  currentClient.on("chat", (msg) => {
    // Could handle server commands here if needed
    console.log(`[worker] Chat: ${JSON.stringify(msg)}`);
  });

  // Handle player spawn - we're in the world
  currentClient.on("spawn", () => {
    console.log("[worker] Player spawned in world");
    if (isInHandoff && handoffSession?.playerState) {
      // If playerState has position, we could teleport
      // But this requires server permissions (creative/op)
      // For now, just log it
      console.log("[worker] Player state available:", JSON.stringify(handoffSession.playerState));
    }
  });
}

function scheduleReconnect() {
  if (stopped || reconnectTimer) return;
  const delay = Math.min(30000, 1000 * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  console.log(`[worker] Reconnect scheduled in ${delay}ms (attempt ${reconnectAttempt})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (isInHandoff) {
      // Handoff was in progress, restart it
      connectToServer(handoffSession);
    } else {
      // Normal reconnect
      connectToServer(null);
    }
  }, delay);
  reconnectTimer.unref?.();
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollPendingHandoff, CONFIG.pollIntervalMs);
  pollTimer.unref?.();
  // Initial poll
  pollPendingHandoff();
}

function stop() {
  stopped = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  try { currentClient?.quit("ServerDock Cloud worker stopping"); } catch {}
  try { currentClient?.end(); } catch {}
  currentClient = null;
  console.log("[worker] Stopped");
}

// Start
startPolling();

// Graceful shutdown
const shutdown = () => {
  console.log("[worker] Shutdown signal received");
  stop();
  setTimeout(() => process.exit(0), 500);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Keep process alive
setInterval(() => {}, 1000);