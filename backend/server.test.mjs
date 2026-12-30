import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./server.mjs";

const TOKEN = "test-token-not-a-real-secret";
let server, base;

before(async () => {
  ({ server } = createApp({ token: TOKEN }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test("health is public", async () => {
  const r = await call("GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

test("api requires token", async () => {
  const r = await call("GET", "/api/v1/sessions?clientId=desktop-1");
  assert.equal(r.status, 401);
});

test("register local session, list, get, resume, heartbeat, disconnect, delete", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", serverName: "Example", origin: "local", status: "local_connected" },
  });
  assert.equal(reg.status, 201);
  const id = reg.json.id;
  assert.ok(id);

  const list = await call("GET", "/api/v1/sessions?clientId=desktop-1", { token: TOKEN });
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].id, id);

  const other = await call("GET", "/api/v1/sessions?clientId=someone-else", { token: TOKEN });
  assert.equal(other.json.length, 0);

  const got = await call("GET", `/api/v1/sessions/${id}?clientId=desktop-1`, { token: TOKEN });
  assert.equal(got.status, 200);
  assert.equal(got.json.serverAddress, "play.example.net");

  const wrongOwner = await call("GET", `/api/v1/sessions/${id}?clientId=someone-else`, { token: TOKEN });
  assert.equal(wrongOwner.status, 404);

  const resume = await call("POST", `/api/v1/sessions/${id}/resume`, { token: TOKEN, body: { clientId: "desktop-1" } });
  assert.equal(resume.status, 200);
  assert.equal(resume.json.status, "resume_requested");
  assert.ok(resume.json.resumeRequestedAt);

  const beat = await call("POST", `/api/v1/sessions/${id}/heartbeat`, { token: TOKEN, body: { clientId: "desktop-1", status: "connected" } });
  assert.equal(beat.status, 200);
  assert.equal(beat.json.status, "connected");

  const disc = await call("POST", `/api/v1/sessions/${id}/disconnect`, { token: TOKEN, body: { clientId: "desktop-1" } });
  assert.equal(disc.status, 200);
  assert.equal(disc.json.status, "disconnect_requested");

  const del = await call("DELETE", `/api/v1/sessions/${id}?clientId=desktop-1`, { token: TOKEN });
  assert.equal(del.status, 204);

  const gone = await call("GET", `/api/v1/sessions/${id}?clientId=desktop-1`, { token: TOKEN });
  assert.equal(gone.status, 404);
});

test("validation rejects bad input", async () => {
  const bad = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "bad client!", serverAddress: "ok.host", origin: "local" },
  });
  assert.equal(bad.status, 400);

  const badOrigin = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "ok.host", origin: "evil" },
  });
  assert.equal(badOrigin.status, 400);
});

test("worker-origin session registers like local", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "worker-1", serverAddress: "mc.example.org:25565", origin: "worker", status: "connected" },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.origin, "worker");
});

test("handoff protocol: start -> worker_ready -> verify -> complete", async () => {
  // Register a local session
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", serverName: "Example", origin: "local", status: "local_connected" },
  });
  assert.equal(reg.status, 201);
  const id = reg.json.id;

  // Local client starts handoff
  const start = await call("POST", `/api/v1/sessions/${id}/handoff/start`, {
    token: TOKEN,
    body: { clientId: "desktop-1", playerState: { x: 100, y: 64, z: 200, health: 20, inventory: [] } }
  });
  assert.equal(start.status, 200);
  assert.equal(start.json.status, "handoff_preparing");
  assert.ok(start.json.handoffStartedAt);
  assert.deepEqual(start.json.playerState, { x: 100, y: 64, z: 200, health: 20, inventory: [] });

  // Worker claims the handoff (owner clientId + its own workerId)
  const claim = await call("POST", `/api/v1/sessions/${id}/handoff/claim`, {
    token: TOKEN,
    body: { clientId: "desktop-1", workerId: "worker-1" }
  });
  assert.equal(claim.status, 200);
  assert.equal(claim.json.claimed, true);
  assert.ok(claim.json.claimId);

  // Worker signals ready
  const workerReady = await call("POST", `/api/v1/sessions/${id}/handoff/worker_ready`, {
    token: TOKEN,
    body: { clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId }
  });
  assert.equal(workerReady.status, 200);
  assert.equal(workerReady.json.status, "remote_established");
  assert.ok(workerReady.json.workerConnectedAt);

  // Worker verifies player online at the captured position
  const verify = await call("POST", `/api/v1/sessions/${id}/handoff/verify`, {
    token: TOKEN,
    body: {
      clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId,
      verification: {
        positionPreserved: true,
        expected: { x: 100, y: 64, z: 200, dimension: "minecraft:overworld" },
        actual: { x: 100.1, y: 64, z: 200.1, dimension: "minecraft:overworld" },
        deltaBlocks: 0.14,
        identity: { verified: true },
      },
    }
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.json.status, "remote_verified");
  assert.ok(verify.json.verifiedAt);

  // Local client completes handoff
  const complete = await call("POST", `/api/v1/sessions/${id}/handoff/complete`, {
    token: TOKEN,
    body: { clientId: "desktop-1" }
  });
  assert.equal(complete.status, 200);
  assert.equal(complete.json.status, "local_disconnected");
});

test("claim race: second worker loses, wrong worker cannot verify", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", origin: "local" },
  });
  const id = reg.json.id;
  await call("POST", `/api/v1/sessions/${id}/handoff/start`, { token: TOKEN, body: { clientId: "desktop-1" } });

  const c1 = await call("POST", `/api/v1/sessions/${id}/handoff/claim`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1" },
  });
  assert.equal(c1.status, 200);

  const c2 = await call("POST", `/api/v1/sessions/${id}/handoff/claim`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-2" },
  });
  assert.equal(c2.status, 400); // no longer claimable (remote_authenticating, active claim)

  await call("POST", `/api/v1/sessions/${id}/handoff/worker_ready`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1", claimId: c1.json.claimId },
  });
  const badVerify = await call("POST", `/api/v1/sessions/${id}/handoff/verify`, {
    token: TOKEN,
    body: { clientId: "desktop-1", workerId: "worker-2", verification: { positionPreserved: true } },
  });
  assert.equal(badVerify.status, 403);
});

test("position mismatch verify is not completable", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", origin: "local" },
  });
  const id = reg.json.id;
  await call("POST", `/api/v1/sessions/${id}/handoff/start`, {
    token: TOKEN,
    body: { clientId: "desktop-1", playerState: { x: 100, y: 64, z: 200, dimension: "minecraft:overworld" } },
  });
  const claim = await call("POST", `/api/v1/sessions/${id}/handoff/claim`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1" },
  });
  await call("POST", `/api/v1/sessions/${id}/handoff/worker_ready`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId },
  });
  const verify = await call("POST", `/api/v1/sessions/${id}/handoff/verify`, {
    token: TOKEN,
    body: {
      clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId,
      verification: {
        positionPreserved: false,
        expected: { x: 100, y: 64, z: 200, dimension: "minecraft:overworld" },
        actual: { x: 0, y: 65, z: 0, dimension: "minecraft:overworld" },
        deltaBlocks: 250,
      },
    },
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.json.status, "remote_verified_position_mismatch");

  const complete = await call("POST", `/api/v1/sessions/${id}/handoff/complete`, {
    token: TOKEN, body: { clientId: "desktop-1" },
  });
  assert.equal(complete.status, 400);
});

test("invalid playerState is rejected", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", origin: "local" },
  });
  const id = reg.json.id;
  const bad = await call("POST", `/api/v1/sessions/${id}/handoff/start`, {
    token: TOKEN,
    body: { clientId: "desktop-1", playerState: { x: "not-a-number" } },
  });
  assert.equal(bad.status, 400);
});

test("worker pending without serverAddress returns any pending handoff", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "anywhere.example.net", origin: "local" },
  });
  const id = reg.json.id;
  await call("POST", `/api/v1/sessions/${id}/handoff/start`, { token: TOKEN, body: { clientId: "desktop-1" } });
  const pending = await call("GET", "/api/v1/sessions/worker/pending", { token: TOKEN });
  assert.equal(pending.status, 200);
  assert.equal(pending.json.pending, true);
  assert.equal(pending.json.session.id, id);
  assert.equal(pending.json.session.serverAddress, "anywhere.example.net");
});

test("auth code relay: worker publishes, owner reads, wrong worker rejected", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", origin: "local" },
  });
  const id = reg.json.id;
  await call("POST", `/api/v1/sessions/${id}/handoff/start`, { token: TOKEN, body: { clientId: "desktop-1" } });
  const claim = await call("POST", `/api/v1/sessions/${id}/handoff/claim`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1" },
  });
  assert.equal(claim.status, 200);

  const pub = await call("POST", `/api/v1/sessions/${id}/handoff/auth_code`, {
    token: TOKEN,
    body: { clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId, userCode: "ABCD1234", verificationUri: "https://www.microsoft.com/link", expiresInSeconds: 900 },
  });
  assert.equal(pub.status, 200);

  const got = await call("GET", `/api/v1/sessions/${id}/handoff/auth_code?clientId=desktop-1`, { token: TOKEN });
  assert.equal(got.status, 200);
  assert.equal(got.json.pending, true);
  assert.equal(got.json.userCode, "ABCD1234");

  const wrong = await call("POST", `/api/v1/sessions/${id}/handoff/auth_code`, {
    token: TOKEN,
    body: { clientId: "desktop-1", workerId: "worker-2", userCode: "ZZZZ9999", verificationUri: "https://www.microsoft.com/link" },
  });
  assert.equal(wrong.status, 403);

  const ok = await call("POST", `/api/v1/sessions/${id}/handoff/auth_ok`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId },
  });
  assert.equal(ok.status, 200);
  const cleared = await call("GET", `/api/v1/sessions/${id}/handoff/auth_code?clientId=desktop-1`, { token: TOKEN });
  assert.equal(cleared.json.pending, false);
});

test("sequential takeover: waiting_local_disconnect -> awaiting_worker", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", origin: "local" },
  });
  const id = reg.json.id;
  await call("POST", `/api/v1/sessions/${id}/handoff/start`, { token: TOKEN, body: { clientId: "desktop-1" } });
  const claim = await call("POST", `/api/v1/sessions/${id}/handoff/claim`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1" },
  });

  const need = await call("POST", `/api/v1/sessions/${id}/handoff/local_disconnect_required`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId, reason: "already_logged_on" },
  });
  assert.equal(need.status, 200);
  assert.equal(need.json.status, "waiting_local_disconnect");

  const done = await call("POST", `/api/v1/sessions/${id}/handoff/local_disconnected`, {
    token: TOKEN, body: { clientId: "desktop-1" },
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.status, "awaiting_worker");

  // worker_ready is accepted from awaiting_worker (sequential rejoin).
  const ready = await call("POST", `/api/v1/sessions/${id}/handoff/worker_ready`, {
    token: TOKEN, body: { clientId: "desktop-1", workerId: "worker-1", claimId: claim.json.claimId },
  });
  assert.equal(ready.status, 200);
  assert.equal(ready.json.status, "remote_established");
});

test("handoff fail endpoint", async () => {
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", origin: "local" },
  });
  const id = reg.json.id;

  const fail = await call("POST", `/api/v1/sessions/${id}/handoff/fail`, {
    token: TOKEN,
    body: { clientId: "desktop-1", error: "worker authentication failed" }
  });
  assert.equal(fail.status, 200);
  assert.equal(fail.json.status, "handoff_failed");
  assert.equal(fail.json.lastError, "worker authentication failed");
});

test("worker pending handoff polling", async () => {
  // No pending handoff initially
  const none = await call("GET", "/api/v1/sessions/worker/pending?serverAddress=play.example.net", { token: TOKEN });
  assert.equal(none.status, 200);
  assert.equal(none.json.pending, false);

  // Create session and start handoff
  const reg = await call("POST", "/api/v1/sessions/register", {
    token: TOKEN,
    body: { clientId: "desktop-1", serverAddress: "play.example.net", origin: "local" },
  });
  const id = reg.json.id;
  await call("POST", `/api/v1/sessions/${id}/handoff/start`, {
    token: TOKEN,
    body: { clientId: "desktop-1" }
  });

  // Worker polls and finds pending
  const pending = await call("GET", "/api/v1/sessions/worker/pending?serverAddress=play.example.net", { token: TOKEN });
  assert.equal(pending.status, 200);
  assert.equal(pending.json.pending, true);
  assert.equal(pending.json.session.id, id);
  assert.equal(pending.json.session.serverAddress, "play.example.net");
});