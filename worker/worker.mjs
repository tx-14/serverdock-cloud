import mc from "minecraft-protocol";

/**
 * Remote Minecraft session worker.
 *
 * Holds a real, independent TCP + protocol session to a Minecraft server
 * (this is the ONLY way a session can survive the local PC being off:
 * a TCP connection itself cannot be moved between machines).
 *
 * Auth modes:
 *  - "offline": no Mojang/Microsoft auth (only valid against offline-mode servers / tests)
 *  - "microsoft": legitimate Microsoft/Minecraft auth via minecraft-protocol.
 *    A refresh token may be supplied via env MC_REFRESH_TOKEN; it is never logged.
 *    Online-mode behaviour is NOT covered by the local test suite.
 *
 * Optional backend reporting (env/backend opts): registers origin="worker"
 * sessions and heartbeats status. Failures to report never crash the worker.
 */
export function connectWorker(opts) {
  const {
    host,
    port = 25565,
    username,
    auth = "offline",
    version = null, // null = auto-detect against target server
    backendUrl = null,
    backendToken = null,
    clientId = "worker-1",
    sessionId = null,
    heartbeatMs = 30000,
    onEvent = () => {},
  } = opts;

  let client = null;
  let stopped = false;
  let attempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let effectiveSessionId = sessionId;

  async function report(status) {
    if (!backendUrl || !backendToken) return;
    try {
      if (!effectiveSessionId) {
        const res = await fetch(`${backendUrl}/api/v1/sessions/register`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${backendToken}` },
          body: JSON.stringify({
            ...(effectiveSessionId ? { id: effectiveSessionId } : {}),
            clientId,
            serverAddress: `${host}:${port}`,
            serverName: username,
            origin: "worker",
            status,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const body = await res.json();
          effectiveSessionId = body.id;
        }
        return;
      }
      await fetch(`${backendUrl}/api/v1/sessions/${effectiveSessionId}/heartbeat`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${backendToken}` },
        body: JSON.stringify({ clientId, status }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Backend reporting is best-effort; the Minecraft session is the source of truth.
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** attempt);
    attempt += 1;
    onEvent("reconnect_scheduled", { delayMs: delay });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  }

  function connect() {
    if (stopped) return;
    const options = { host, port, username, auth };
    if (version) options.version = version;
    if (auth === "microsoft" && process.env.MC_REFRESH_TOKEN) {
      options.refreshToken = process.env.MC_REFRESH_TOKEN;
    }
    try {
      client = mc.createClient(options);
    } catch (err) {
      onEvent("error", { message: String(err.message || err) });
      scheduleReconnect();
      return;
    }
    let readyFired = false;
    const handleReady = () => {
      if (readyFired || stopped) return;
      readyFired = true;
      attempt = 0;
      onEvent("login", { username, host, port });
      report("connected");
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => report("connected"), heartbeatMs);
      heartbeatTimer.unref?.();
    };
    // minecraft-protocol 1.68: clients emit "playerJoin" when PLAY state is
    // reached (there is no client "login" event); "state" is the fallback.
    client.on("playerJoin", handleReady);
    client.on("state", (newState) => { if (newState === "play") handleReady(); });
    client.on("error", (err) => onEvent("error", { message: String(err.message || err) }));
    client.on("end", (reason) => {
      onEvent("end", { reason: String(reason ?? "") });
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      report("disconnected");
      scheduleReconnect();
    });
    client.on("kicked", (reason) => onEvent("kicked", { reason: String(reason ?? "") }));
  }

  connect();

  return {
    stop() {
      stopped = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      try { client?.quit("ServerDock Cloud worker stopping"); } catch { /* already gone */ }
      try { client?.end(); } catch { /* already gone */ }
      client = null;
    },
    get state() {
      if (stopped) return "stopped";
      return client ? "connecting_or_connected" : "waiting_reconnect";
    },
    get sessionId() { return effectiveSessionId; },
  };
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1].replaceAll("\\", "/")}`;
if (isMain) {
  const host = process.env.MC_HOST;
  if (!host) {
    console.error("MC_HOST is required");
    process.exit(2);
  }
  const worker = connectWorker({
    host,
    port: Number(process.env.MC_PORT || 25565),
    username: process.env.MC_USERNAME || "CloudDockWorker",
    auth: process.env.MC_AUTH || "offline",
    version: process.env.MC_VERSION || null,
    backendUrl: process.env.BACKEND_URL || null,
    backendToken: process.env.BACKEND_API_TOKEN || null,
    clientId: process.env.CLIENT_ID || "worker-1",
    sessionId: process.env.SESSION_ID || null,
    onEvent: (type, data) => console.log(`[worker] ${type}`, data),
  });
  const shutdown = () => { worker.stop(); setTimeout(() => process.exit(0), 500); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
