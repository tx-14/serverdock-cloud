import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mc from "minecraft-protocol";
import { createApp } from "../backend/server.mjs";
import {
  createWorker,
  normalizeAngle,
  applyPositionPacket,
  positionDelta,
  offlineUuid,
  seedLiveAuthCache,
} from "./worker.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(50);
  }
  throw new Error(`waitFor timed out, last=${JSON.stringify(last)}`);
}

class FakeClient extends EventEmitter {
  constructor({ uuid, username, onWrite } = {}) {
    super();
    this.uuid = uuid;
    this.username = username;
    this.writes = [];
    this.ended = false;
    this.onWrite = onWrite;
  }
  write(name, params) {
    this.writes.push({ name, params });
    if (this.onWrite) this.onWrite(name, params, this);
  }
  quit() { this.end("quit"); }
  end(reason) {
    if (this.ended) return;
    this.ended = true;
    this.endReason = reason;
    queueMicrotask(() => this.emit("end", reason));
  }
}

async function setupBackendSession(workerNo, playerState) {
  const backend = createApp({ token: "worker-test-token" });
  await new Promise((r) => backend.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${backend.server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { "content-type": "application/json", authorization: "Bearer worker-test-token" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const reg = await call("POST", "/api/v1/sessions/register", {
    clientId: "desktop-1",
    serverAddress: `${workerNo.host}:${workerNo.port}`,
    serverName: "Test Server",
    origin: "local",
    status: "local_connected",
  });
  assert.equal(reg.status, 201);
  const started = await call("POST", `/api/v1/sessions/${reg.json.id}/handoff/start`, {
    clientId: "desktop-1", playerState,
  });
  assert.equal(started.status, 200);
  return { backend, base, call, sessionId: reg.json.id };
}

function workerConfig(backendUrl, overrides = {}) {
  return {
    host: "mc.example.net",
    port: 25565,
    username: "CloudDockWorker",
    auth: "offline",
    version: "1.21.11",
    backendUrl,
    backendToken: "worker-test-token",
    clientId: "worker-1",
    heartbeatMs: 60000,
    pollIntervalMs: 60000,
    checkTimeoutInterval: 1000,
    stallTimeoutMs: 600000,
    playTimeoutMs: 5000,
    positionSettleMs: 30,
    positionVerifyTimeoutMs: 5000,
    positionCorrectionTimeoutMs: 2000,
    positionToleranceBlocks: 0.5,
    yawToleranceDeg: 2,
    pitchToleranceDeg: 2,
    lockEnabled: false,
    stateEnabled: false,
    ...overrides,
  };
}

test("worker holds an independent protocol session to an offline-mode server", { timeout: 30000 }, async () => {
  const server = mc.createServer({ "online-mode": false, port: 0, version: "1.21.11" });
  const port = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not listen")), 10000);
    server.on("listening", () => { clearTimeout(t); resolve(server.socketServer.address().port); });
  });
  const events = [];
  let resolveLogin;
  const loggedIn = new Promise((r) => { resolveLogin = r; });
  const client = mc.createClient({
    host: "127.0.0.1", port, username: "CloudDockWorker", auth: "offline", version: "1.21.11",
  });
  client.on("playerJoin", () => { events.push("login"); resolveLogin(); });
  client.on("error", (err) => events.push(`error:${err.message}`));
  try {
    await loggedIn;
    await sleep(500);
    assert.ok(events.includes("login"));
  } finally {
    client.end();
    await sleep(200);
    server.close();
  }
});

test("normalizeAngle and position helpers", () => {
  assert.equal(normalizeAngle(0), 0);
  assert.equal(normalizeAngle(190), 170);
  assert.equal(normalizeAngle(350), 10);
  assert.equal(normalizeAngle(-10), 10);
  assert.equal(normalizeAngle(720), 0);

  const prev = { x: 100, y: 64, z: 200, yaw: 10, pitch: 5, onGround: true };
  const abs = applyPositionPacket(prev, { x: 1, y: 65, z: 2, yaw: 20, pitch: 6, flags: {} });
  assert.equal(abs.x, 1);
  const rel = applyPositionPacket(prev, { x: 1.5, y: -1, z: 0.5, yaw: 5, pitch: -2, flags: { x: true, y: true, z: true, yaw: true, pitch: true } });
  assert.equal(rel.x, 101.5);
  assert.equal(rel.y, 63);
  assert.equal(rel.z, 200.5);
  assert.equal(rel.yaw, 15);
  assert.equal(rel.pitch, 3);
  assert.equal(applyPositionPacket(null, { x: 1, y: 2, z: 3, yaw: 0, pitch: 0, flags: { x: true } }), null);

  const d = positionDelta(
    { x: 100, y: 64, z: 200, yaw: 350, pitch: 0, dimension: "minecraft:overworld" },
    { x: 100.3, y: 64, z: 200.3, yaw: 5, pitch: 1, dimension: "minecraft:overworld" },
  );
  assert.ok(d.distance < 0.5);
  assert.equal(d.yawDelta, 15);
  assert.equal(d.dimensionMatch, true);
});

test("offlineUuid is deterministic v3 format", () => {
  const a = offlineUuid("Steve");
  const b = offlineUuid("Steve");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, offlineUuid("Alex"));
});

test("seedLiveAuthCache seeds once and does not overwrite rotated token", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-worker-test-"));
  try {
    const first = seedLiveAuthCache(dir, "Steve", "fake-refresh-token-for-test");
    assert.equal(first.seeded, true);
    const cached = JSON.parse(fs.readFileSync(first.file, "utf8"));
    assert.equal(cached.token.refresh_token, "fake-refresh-token-for-test");
    // Simulate rotation by library refresh, then ensure we do not overwrite.
    cached.token.refresh_token = "rotated-token";
    fs.writeFileSync(first.file, JSON.stringify(cached));
    const second = seedLiveAuthCache(dir, "Steve", "fake-refresh-token-for-test");
    assert.equal(second.seeded, false);
    assert.equal(JSON.parse(fs.readFileSync(first.file, "utf8")).token.refresh_token, "rotated-token");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff: matching server position verifies with zero correction packets", { timeout: 30000 }, async () => {
  const username = "Steve";
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username,
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base, call, sessionId } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const fake = new FakeClient({ uuid: offlineUuid(username), username });
  const worker = createWorker(workerConfig(base), { createClient: () => fake });
  try {
    await worker.pollOnce();
    fake.emit("login", { worldState: { name: "minecraft:overworld", gamemode: "survival" } });
    fake.emit("state", "play");
    fake.emit("position", { teleportId: 7, x: 100.1, y: 64, z: 200.1, yaw: 91, pitch: 0.5, flags: {} });

    const verified = await waitFor(async () => {
      const s = backend.store.get(sessionId);
      return s?.status === "remote_verified" ? s : null;
    });
    assert.equal(verified.verification.positionPreserved, true);
    assert.equal(verified.verification.identity.verified, true);
    assert.ok(fake.writes.some((w) => w.name === "teleport_confirm" && w.params.teleportId === 7));
    assert.equal(fake.writes.filter((w) => w.name === "position_look").length, 0);
  } finally {
    await worker.stop();
    backend.server.close();
  }
});

test("configuration: add_resource_pack is answered accepted then successfully loaded", { timeout: 30000 }, async () => {
  const username = "Steve";
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username,
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const fake = new FakeClient({ uuid: offlineUuid(username), username });
  const worker = createWorker(workerConfig(base), { createClient: () => fake });
  try {
    await worker.pollOnce();
    fake.emit("state", "configuration");
    fake.emit("add_resource_pack", { uuid: "11111111-2222-3333-4444-555555555555", url: "https://example.invalid/pack.zip", hash: "abc", forced: true, promptMessage: null });
    const receives = fake.writes.filter((x) => x.name === "resource_pack_receive");
    assert.equal(receives.length, 2);
    assert.equal(receives[0].params.result, 3);
    assert.equal(receives[1].params.result, 0);
    assert.equal(receives[0].params.uuid, "11111111-2222-3333-4444-555555555555");
  } finally {
    await worker.stop();
    backend.server.close();
  }
});

test("handoff: spawn mismatch gets exactly one correction and verifies on authoritative packet", { timeout: 30000 }, async () => {
  const username = "Steve";
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username,
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base, call, sessionId } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const fake = new FakeClient({
    uuid: offlineUuid(username),
    username,
    onWrite(name, params, client) {
      if (name !== "position_look") return;
      // Server accepts the correction and reports the authoritative position back.
      queueMicrotask(() => client.emit("position", {
        teleportId: 99, x: params.x, y: params.y, z: params.z,
        yaw: params.yaw, pitch: params.pitch, flags: {},
      }));
    },
  });
  const worker = createWorker(workerConfig(base), { createClient: () => fake });
  try {
    await worker.pollOnce();
    fake.emit("login", { worldState: { name: "minecraft:overworld", gamemode: "survival" } });
    fake.emit("state", "play");
    fake.emit("position", { teleportId: 1, x: 0, y: 65, z: 0, yaw: 0, pitch: 0, flags: {} });

    const verified = await waitFor(async () => {
      const s = backend.store.get(sessionId);
      return s?.status === "remote_verified" ? s : null;
    }, 10000);
    assert.equal(verified.verification.positionPreserved, true);
    const corrections = fake.writes.filter((w) => w.name === "position_look");
    assert.equal(corrections.length, 1);
    assert.equal(corrections[0].params.x, 100);
  } finally {
    await worker.stop();
    backend.server.close();
  }
});

test("handoff: dimension mismatch fails without correction", { timeout: 30000 }, async () => {
  const username = "Steve";
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username,
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base, call, sessionId } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const fake = new FakeClient({ uuid: offlineUuid(username), username });
  const worker = createWorker(workerConfig(base), { createClient: () => fake });
  try {
    await worker.pollOnce();
    fake.emit("login", { worldState: { name: "minecraft:the_nether", gamemode: "survival" } });
    fake.emit("state", "play");
    fake.emit("position", { teleportId: 2, x: 100, y: 64, z: 200, yaw: 90, pitch: 0, flags: {} });

    const failed = await waitFor(async () => {
      const s = backend.store.get(sessionId);
      return s?.status === "handoff_failed" ? s : null;
    });
    assert.match(failed.lastError, /dimension_mismatch/);
    assert.equal(fake.writes.filter((w) => w.name === "position_look").length, 0);
  } finally {
    await worker.stop();
    backend.server.close();
  }
});

test("handoff: identity mismatch is rejected", { timeout: 30000 }, async () => {
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username: "Steve",
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base, call, sessionId } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const fake = new FakeClient({ uuid: offlineUuid("Mallory"), username: "Mallory" });
  const worker = createWorker(workerConfig(base), { createClient: () => fake });
  try {
    await worker.pollOnce();
    fake.emit("login", { worldState: { name: "minecraft:overworld", gamemode: "survival" } });
    const failed = await waitFor(async () => {
      const s = backend.store.get(sessionId);
      return s?.status === "handoff_failed" ? s : null;
    });
    assert.match(failed.lastError, /identity_mismatch/);
  } finally {
    await worker.stop();
    backend.server.close();
  }
});

test("handoff: already-logged-on rejection waits for local disconnect then rejoins and verifies", { timeout: 30000 }, async () => {
  const username = "Steve";
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username,
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base, call, sessionId } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const clients = [];
  const worker = createWorker(workerConfig(base, { waitingPollMs: 100, sequentialRetryBaseMs: 100, sequentialRetryMaxMs: 200 }), {
    createClient: () => {
      const c = new FakeClient({ uuid: offlineUuid(username), username });
      clients.push(c);
      return c;
    },
  });
  try {
    await worker.pollOnce();
    assert.equal(clients.length, 1);
    clients[0].emit("disconnect", { reason: JSON.stringify({ text: "You are already logged on to this server." }) });
    clients[0].end("socketClosed");

    const waiting = await waitFor(async () => {
      const s = backend.store.get(sessionId);
      return s?.status === "waiting_local_disconnect" ? s : null;
    });
    assert.ok(waiting);

    const signalled = await call("POST", `/api/v1/sessions/${sessionId}/handoff/local_disconnected`, { clientId: "desktop-1" });
    assert.equal(signalled.status, 200);

    await waitFor(async () => clients.length >= 2);
    const second = clients[1];
    second.emit("login", { worldState: { name: "minecraft:overworld", gamemode: "survival" } });
    second.emit("state", "play");
    second.emit("position", { teleportId: 5, x: 100, y: 64, z: 200, yaw: 90, pitch: 0, flags: {} });

    const verified = await waitFor(async () => {
      const s = backend.store.get(sessionId);
      return s?.status === "remote_verified" ? s : null;
    });
    assert.equal(verified.verification.positionPreserved, true);
  } finally {
    await worker.stop();
    backend.server.close();
  }
});

test("microsoft device code is relayed to backend for the mod to display", { timeout: 30000 }, async () => {
  const username = "Steve";
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username,
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base, call, sessionId } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const clients = [];
  let capturedOptions = null;
  const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-worker-auth-"));
  const worker = createWorker(
    workerConfig(base, { auth: "microsoft", refreshToken: "test-refresh-token", profilesFolder: profilesDir }),
    {
      createClient: (opts) => {
        capturedOptions = opts;
        const c = new FakeClient({ uuid: offlineUuid(username), username });
        clients.push(c);
        return c;
      },
    },
  );
  try {
    await worker.pollOnce();
    assert.equal(typeof capturedOptions.onMsaCode, "function");
    await capturedOptions.onMsaCode({
      verification_uri: "https://www.microsoft.com/link",
      user_code: "ABCD1234",
      expires_in: 900,
    });

    const got = await call("GET", `/api/v1/sessions/${sessionId}/handoff/auth_code?clientId=desktop-1`);
    assert.equal(got.status, 200);
    assert.equal(got.json.pending, true);
    assert.equal(got.json.userCode, "ABCD1234");
    // Browser link must carry the code prefilled (?otc=...), not the bare page.
    assert.equal(got.json.verificationUriComplete, "https://www.microsoft.com/link?otc=ABCD1234");

    clients[0].emit("session", {});
    const cleared = await waitFor(async () => {
      const s = backend.store.get(sessionId);
      return s && s.authPending === null ? s : null;
    });
    assert.ok(cleared);
  } finally {
    await worker.stop();
    backend.server.close();
    fs.rmSync(profilesDir, { recursive: true, force: true });
  }
});

test("server web-verification challenge is relayed to the mod for manual completion", { timeout: 30000 }, async () => {
  const username = "Steve";
  const playerState = {
    uuid: "123e4567-e89b-12d3-a456-426614174000",
    username,
    serverAddress: "mc.example.net:25565",
    dimension: "minecraft:overworld",
    x: 100, y: 64, z: 200, yaw: 90, pitch: 0,
    health: 20, foodLevel: 20, gameMode: "survival",
  };
  const { backend, base, call, sessionId } = await setupBackendSession(
    { host: "mc.example.net", port: 25565 }, playerState,
  );
  const clients = [];
  const worker = createWorker(workerConfig(base), {
    createClient: () => {
      const c = new FakeClient({ uuid: offlineUuid(username), username });
      clients.push(c);
      return c;
    },
  });
  try {
    await worker.pollOnce();
    assert.equal(clients.length, 1);
    clients[0].emit("disconnect", {
      reason: JSON.stringify({ text: "Hey Steve, we need to verify your connection. Please access https://v4g.to/abc123 and complete the verification process. ID# 1a2c7c20e7d7996b" }),
    });

    const got = await waitFor(async () => {
      const r = await call("GET", `/api/v1/sessions/${sessionId}/handoff/auth_code?clientId=desktop-1`);
      return r.json.pending ? r : null;
    });
    assert.equal(got.json.verificationUri, "https://v4g.to/abc123");
    assert.equal(got.json.verificationUriComplete, "https://v4g.to/abc123");
    assert.equal(got.json.userCode, "1A2C7C20E7D7996B");
  } finally {
    await worker.stop();
    backend.server.close();
  }
});
