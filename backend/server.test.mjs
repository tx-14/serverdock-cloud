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
    body: { clientId: "desktop-1", serverAddress: "play.example.net", serverName: "Example", origin: "local", status: "parked" },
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
