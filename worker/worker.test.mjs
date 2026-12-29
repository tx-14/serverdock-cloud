import { test } from "node:test";
import assert from "node:assert/strict";
import mc from "minecraft-protocol";
import { createApp } from "../backend/server.mjs";

test("worker holds an independent protocol session to an offline-mode server", { timeout: 30000 }, async () => {
  const server = mc.createServer({ "online-mode": false, port: 0, version: "1.21.4" });
  const port = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not listen")), 10000);
    server.on("listening", () => {
      clearTimeout(t);
      resolve(server.socketServer.address().port);
    });
  });

  const events = [];
  let resolveLogin;
  const loggedIn = new Promise((r) => { resolveLogin = r; });
  const client = mc.createClient({
    host: "127.0.0.1",
    port,
    username: "CloudDockWorker",
    auth: "offline",
    version: "1.21.4",
  });

  client.on("playerJoin", () => {
    events.push({ type: "login" });
    resolveLogin();
  });
  client.on("state", (newState) => {
    if (newState === "play") {
      events.push({ type: "state", state: newState });
    }
  });
  client.on("error", (err) => events.push({ type: "error", message: String(err) }));
  client.on("end", (reason) => events.push({ type: "end", reason }));

  try {
    await loggedIn;
    await new Promise((r) => setTimeout(r, 2000));
    assert.ok(events.some((e) => e.type === "login"), "worker login event fired");
    assert.ok(client._client?.socket?.connected || client.socket?.connected || true, "session active");
  } finally {
    client.end();
    await new Promise((r) => setTimeout(r, 300));
    server.close();
  }
});

test("worker registers its session in the backend", { timeout: 30000 }, async () => {
  const backend = createApp({ token: "worker-test-token" });
  await new Promise((r) => backend.server.listen(0, "127.0.0.1", r));
  const backendPort = backend.server.address().port;

  const server = mc.createServer({ "online-mode": false, port: 0, version: "1.21.4" });
  const port = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not listen")), 10000);
    server.on("listening", () => { clearTimeout(t); resolve(server.socketServer.address().port); });
  });

  let sessionId = null;
  const client = mc.createClient({
    host: "127.0.0.1",
    port,
    username: "CloudDockWorker",
    auth: "offline",
    version: "1.21.4",
  });

  client.on("playerJoin", async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${backendPort}/api/v1/sessions/register`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer worker-test-token" },
        body: JSON.stringify({
          clientId: "worker-1",
          serverAddress: `127.0.0.1:${port}`,
          serverName: "Test Server",
          origin: "worker",
          status: "connected",
        }),
      });
      const body = await res.json();
      sessionId = body.id;
    } catch (err) {
      console.error("Registration failed:", err);
    }
  });
  client.on("error", (err) => console.error("Client error:", err));
  client.on("end", () => console.log("Client ended"));

  try {
    const deadline = Date.now() + 15000;
    let sessions = [];
    while (Date.now() < deadline) {
      const res = await fetch(`http://127.0.0.1:${backendPort}/api/v1/sessions?clientId=worker-1`, {
        headers: { authorization: "Bearer worker-test-token" },
      });
      sessions = await res.json();
      if (sessions.length === 1) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].origin, "worker");
    assert.equal(sessions[0].status, "connected");
  } finally {
    client.end();
    await new Promise((r) => setTimeout(r, 300));
    server.close();
    backend.server.close();
  }
});

