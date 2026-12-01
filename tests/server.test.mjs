import { get } from "node:http";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const root = await mkdtemp(join(tmpdir(), "events-research-server-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reports = join(root, "manual-refresh", "reports");
  const archive = "2026-12-01T123456Z-abcd1234";
  const sources = [{ source: "url-045", status: "complete" }];
  await mkdir(reports, { recursive: true });
  await writeFile(
    join(reports, archive + ".json"),
    JSON.stringify({
      started_at: "2026-12-01T12:34:56+00:00",
      dev_error: null,
      portfolio: {},
      sources,
    }),
  );
  const opts = {
    readiness: async () => ({}),
    research: {
      root,
      poolFactory() {
        throw new Error("private connection unavailable");
      },
    },
    environment: { TAILSCALE_DEV_HOST: "private-events.example" },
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
  const trusted = await new Promise((resolve, reject) => {
    get(base, { headers: { host: "private-events.example" } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on("error", reject);
  });
  assert.equal(trusted, 200);
  const trustedJson = await new Promise((resolve, reject) => {
    get(
      base + "/?tab=previews",
      {
        headers: {
          host: "private-events.example",
          accept: "application/json, text/plain, */*",
        },
      },
      (r) => {
        r.resume();
        resolve({ status: r.statusCode, location: r.headers.location });
      },
    ).on("error", reject);
  });
  assert.deepEqual(trustedJson, { status: 303, location: "/api/pages/previews" });
  for (const [accept, status] of [
    ["application/json; charset=utf-8", 303],
    ["text/html;q=0.4, application/json;q=0.7", 303],
    ["text/html, application/json;q=0.5", 200],
    ["application/json;q=0, */*", 200],
  ]) {
    const response = await fetch(base + "/?tab=previews", {
      headers: { Accept: accept },
      redirect: "manual",
    });
    assert.equal(response.status, status, accept);
  }
  const local = await fetch(base + "/api/research/local");
  assert.equal(local.status, 200);
  assert.ok(Array.isArray((await local.json()).journals));
  const unavailable = await fetch(base + "/api/research/events");
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private connection/);
  const archives = await fetch(base + "/api/research/previews");
  assert.deepEqual(await archives.json(), [archive]);
  const preview = await fetch(base + "/api/research/previews/" + archive);
  assert.deepEqual((await preview.json()).sources, sources);
  const archivedPage = await fetch(base + "/?tab=previews", {
    headers: { Accept: "application/json" },
  });
  assert.equal(
    (await archivedPage.json()).report.sources[0].source,
    sources[0].source,
  );
  assert.equal((await fetch(base + "/api/pages/journals")).status, 200);
  assert.equal((await fetch(base + "/api/pages/events")).status, 503);
  const hosted = createService(opts);
  t.after(() => hosted.close());
  await new Promise((resolve) => hosted.server.listen(0, "0.0.0.0", resolve));
  const publicBase = "http://127.0.0.1:" + hosted.server.address().port;
  for (const path of [
    "/",
    "/research.js",
    "/api/research/local",
    "/api/pages/events",
    "/api/pages/journals",
  ])
    assert.equal((await fetch(publicBase + path)).status, 404);
});

test(
  "the private dashboard starts without a Chromium installation",
  { timeout: 10000 },
  async (t) => {
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    socket.close();
    await once(socket, "close");
    const root = await mkdtemp(join(tmpdir(), "events-no-browser-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dashboard = spawn(
      process.execPath,
      ["src/server.mjs", "--dashboard"],
      {
        env: {
          ...process.env,
          PORT: String(port),
          PLAYWRIGHT_BROWSERS_PATH: root,
        },
      },
    );
    t.after(() => dashboard.kill());
    await Promise.race([
      once(dashboard.stdout, "data"),
      once(dashboard, "exit").then(([code]) =>
        assert.fail(`Dashboard exited with ${code}`),
      ),
    ]);
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).capabilities.sqliteEngine, true);
  },
);
