import test from "node:test";
import assert from "node:assert/strict";

import contactWorker from "../workers/contact.js";
import statusWorker from "../workers/status.js";

function makeKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
  };
}

test("contact worker rejects missing or foreign Origin", async () => {
  const env = { RATE_LIMIT_KV: makeKv() };
  const noOrigin = new Request("https://www.undo.is/api/contact", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Alice",
      email: "alice@example.com",
      subject: "Hello",
      message: "This is a valid message body.",
    }),
  });
  assert.equal((await contactWorker.fetch(noOrigin, env)).status, 403);

  const evilOrigin = new Request("https://www.undo.is/api/contact", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://evil.example",
    },
    body: JSON.stringify({
      name: "Alice",
      email: "alice@example.com",
      subject: "Hello",
      message: "This is a valid message body.",
    }),
  });
  assert.equal((await contactWorker.fetch(evilOrigin, env)).status, 403);
});

test("contact worker rejects non-string fields and falls back on whitespace-only subject", async () => {
  const env = { RATE_LIMIT_KV: makeKv() };
  const badTypes = new Request("https://www.undo.is/api/contact", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://www.undo.is",
    },
    body: JSON.stringify({
      name: { nested: true },
      email: "alice@example.com",
      message: "This is a valid message body.",
    }),
  });
  assert.equal((await contactWorker.fetch(badTypes, env)).status, 400);

  const whitespaceSubject = new Request("https://www.undo.is/api/contact", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://www.undo.is",
    },
    body: JSON.stringify({
      name: "Alice",
      email: "alice@example.com",
      subject: "   ",
      message: "This is a valid message body.",
    }),
  });
  // No delivery secrets configured -> passes validation and returns 503
  assert.equal((await contactWorker.fetch(whitespaceSubject, env)).status, 503);
});

test("status worker handles heartbeat auth, sanitization, core flags, and caching", async () => {
  const kv = makeKv();
  const env = { STATUS_KV: kv, HEARTBEAT_TOKEN: "test-secret-token" };

  const badAuth = new Request("https://status.undo.is/api/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer wrong" },
    body: JSON.stringify({ hosts: {} }),
  });
  assert.equal((await statusWorker.fetch(badAuth, env)).status, 401);

  const okHeartbeat = new Request("https://status.undo.is/api/heartbeat", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-secret-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      hosts: {
        "intelligence-1": { status: "online", uptime: 100 },
        "glados-core-1": { status: "online", uptime: 200 },
        "adventure-2": { status: "online", uptime: 300 },
        "adventure-1": { status: "offline", uptime: -5 },
        "untrusted-host": { status: "online", uptime: 999 },
      },
    }),
  });
  assert.equal((await statusWorker.fetch(okHeartbeat, env)).status, 200);

  const stored = JSON.parse(kv.store.get("latest"));
  assert.equal("untrusted-host" in stored.hosts, false);
  assert.equal(stored.hosts["adventure-1"].uptime, null);

  const statusRes = await statusWorker.fetch(
    new Request("https://status.undo.is/api/status", {
      headers: { Origin: "https://www.undo.is" },
    }),
    env
  );
  assert.equal(statusRes.status, 200);
  assert.match(statusRes.headers.get("Cache-Control") || "", /s-maxage=30/);
  assert.equal(statusRes.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");

  const payload = await statusRes.json();
  assert.equal(payload.overall, "operational");
  const valheim = payload.hosts.find((h) => h.id === "valheim");
  assert.equal(valheim.core, false);
  assert.equal(valheim.status, "online");
  const mc = payload.hosts.find((h) => h.id === "minecraft");
  assert.equal(mc.core, false);
  assert.equal(mc.status, "offline");

  // Both game servers offline should still keep overall operational when core hosts are online
  const coreOnlyHeartbeat = new Request("https://status.undo.is/api/heartbeat", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-secret-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      hosts: {
        "intelligence-1": { status: "online", uptime: 120 },
        "glados-core-1": { status: "online", uptime: 220 },
        "adventure-2": { status: "offline", uptime: 0 },
        "adventure-1": { status: "offline", uptime: 0 },
      },
    }),
  });
  assert.equal((await statusWorker.fetch(coreOnlyHeartbeat, env)).status, 200);
  const coreOnlyRes = await statusWorker.fetch(
    new Request("https://status.undo.is/api/status?ts=1", {
      headers: { Origin: "https://www.undo.is" },
    }),
    env
  );
  const coreOnlyPayload = await coreOnlyRes.json();
  assert.equal(coreOnlyPayload.overall, "operational");
  assert.equal(coreOnlyPayload.hosts.find((h) => h.id === "valheim").status, "offline");
  assert.equal(coreOnlyPayload.hosts.find((h) => h.id === "minecraft").status, "offline");
});

test("status worker returns 503 when KV write fails", async () => {
  const env = {
    HEARTBEAT_TOKEN: "test-secret-token",
    STATUS_KV: {
      async get() {
        return null;
      },
      async put() {
        throw new Error("KV write outage");
      },
    },
  };
  const req = new Request("https://status.undo.is/api/heartbeat", {
    method: "POST",
    headers: { Authorization: "Bearer test-secret-token" },
    body: JSON.stringify({ hosts: {} }),
  });
  assert.equal((await statusWorker.fetch(req, env)).status, 503);
});
