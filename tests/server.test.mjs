import { get } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { registry } from "../src/registry.mjs";
import { createService, probeRuntime } from "../src/server.mjs";

async function listening(app) {
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${app.server.address().port}`;
}
test("health waits for readiness, publishes only release metadata, and exposes no dispatch routes", async (t) => {
  let resolveReady;
  const app = createService({
    readiness: () =>
      new Promise((resolve) => {
        resolveReady = resolve;
      }),
    environment: {
      APP_ENVIRONMENT: "dev",
      RAILWAY_GIT_COMMIT_SHA: "test-commit",
      RAILWAY_GIT_BRANCH: "main",
      DB_EVENTS_URL: "must-not-appear",
      DATABASE_URL: "unrelated-project-must-not-appear",
    },
  });
  t.after(() => app.close());
  const base = await listening(app);
  assert.equal((await fetch(base + "/api/health")).status, 503);
  resolveReady({
    chromium: true,
    sqliteEngine: true,
    registeredCollections: 97,
  });
  await app.ready;
  const response = await fetch(base + "/api/health"),
    body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.commit, "test-commit");
  assert.equal(body.schedulerRunning, false);
  assert.equal(body.collectionMode, "manual-only");
  assert.equal(body.capabilities.registeredCollections, 97);
  assert.ok(!JSON.stringify(body).includes("must-not-appear"));
  assert.equal((await fetch(base + "/admin/run")).status, 404);
  assert.equal(
    (await fetch(base + "/api/health", { method: "POST" })).status,
    405,
  );
  const head = await fetch(base + "/healthz", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});
test("a failed capability probe stays unhealthy", async (t) => {
  let rejectReady;
  const app = createService({
    readiness: () =>
      new Promise((_, reject) => {
        rejectReady = reject;
      }),
  });
  t.after(() => app.close());
  const base = await listening(app);
  const checked = assert.rejects(app.ready, /browser unavailable/);
  rejectReady(new Error("browser unavailable"));
  await checked;
  const r = await fetch(base + "/healthz");
  assert.equal(r.status, 503);
  assert.equal((await r.json()).status, "unhealthy");
});
test("real readiness launches Chromium, opens SQLite in memory and validates the registry", async () => {
  assert.deepEqual(await probeRuntime(), {
    chromium: true,
    sqliteEngine: true,
    registeredCollections: (await registry()).length,
  });
});

test("research and offline diagnostics require a loopback listener and trusted host", async (t) => {
  const opts = {
    readiness: async () => ({}),
    research: {
      poolFactory() {
        throw new Error("private connection unavailable");
      },
    },
  };
  const app = createService(opts);
  t.after(() => app.close());
  const base = await listening(app);
  assert.match(await (await fetch(base)).text(), /Event research/);
  const untrusted = await new Promise((resolve, reject) => {
    get(base, { headers: { host: "untrusted.example" } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on("error", reject);
  });
  assert.equal(untrusted, 404);
  const local = await fetch(base + "/api/research/local");
  assert.equal(local.status, 200);
  assert.ok(Array.isArray((await local.json()).journals));
  const unavailable = await fetch(base + "/api/research/events");
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private connection/);
  const hosted = createService(opts);
  t.after(() => hosted.close());
  await new Promise((resolve) => hosted.server.listen(0, "0.0.0.0", resolve));
  const publicBase = "http://127.0.0.1:" + hosted.server.address().port;
  for (const path of ["/", "/research.js", "/api/research/local"])
    assert.equal((await fetch(publicBase + path)).status, 404);
});
