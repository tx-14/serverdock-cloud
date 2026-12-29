import { test } from "node:test";
import assert from "node:assert/strict";
import mc from "minecraft-protocol";
import { connectWorker } from "./worker.mjs";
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
  const worker = connectWorker({
    host: "127.0.0.1",
    port,
    username: "CloudDockWorker",
    auth: "offline",
    version: "1.21.4",
    onEvent: (type, data) => {
      events.push({ type, data });
      if (type === "login") resolveLogin();
    },
  });

  try {
    await loggedIn;
    // Stay connected a few seconds to prove the session persists independently.
    await new Promise((r) => setTimeout(r, 2000));
    assert.ok(events.some((e) => e.type === "login"), "worker login event fired");
    assert.notEqual(worker.state, "stopped");
  } finally {
    worker.stop();
    await new Promise((r) => setTimeout(r, 300));
    server.close();
    assert.equal(worker.state, "stopped");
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

  const worker = connectWorker({
    host: "127.0.0.1",
    port,
    username: "CloudDockWorker",
    auth: "offline",
    version: "1.21.4",
    backendUrl: `http://127.0.0.1:${backendPort}`,
    backendToken: "worker-test-token",
    clientId: "worker-1",
  });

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
    worker.stop();
    server.close();
    backend.server.close();
  }
});
