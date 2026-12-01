import { chromium, request } from "playwright";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { hash } from "../storage/journal.mjs";
import { classifyResponse } from "../../examples/runtime.mjs";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function redactUrl(value) {
  const u = new URL(value);
  for (const key of [...u.searchParams.keys()])
    if (/token|secret|apikey|api_key|authorization|signature/i.test(key))
      u.searchParams.set(key, "REDACTED");
  return u.href;
}
export async function saveCapture(root, run, task, body, url, kind) {
  const dir = resolve(root, "runs", run.id, run.attemptId);
  await mkdir(dir, { recursive: true });
  const extension =
    kind === "json"
      ? ({ ics: "ics", sitemap: "xml", "gatech-rss": "xml" }[run.config?.apiFormat] ?? "json")
      : "html";
  const path = `${dir}/page-${task.id}.${extension}`;
  await writeFile(path, body, { flag: "wx" });
  return { path, hash: hash(body), url: redactUrl(url), kind };
}
async function snapshotPage(page) {
  // Read the document and its URL in one browser task. Separate awaits of
  // page.content() and page.url() can associate two different navigations.
  return page.evaluate(() => ({
    url: window.location.href,
    body:
      (document.doctype
        ? new XMLSerializer().serializeToString(document.doctype) + "\n"
        : "") + (document.documentElement?.outerHTML ?? ""),
  }));
}
export function robotsAllowed(
  content,
  path,
  userAgent = "EventsMiningFramework",
) {
  const groups = [];
  let group = null;
  for (const line of content.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, "").trim(),
      m = clean.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(),
      value = m[2].trim();
    if (key === "user-agent") {
      if (!group || group.rules.length) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (group && ["allow", "disallow"].includes(key) && value)
      group.rules.push({ allow: key === "allow", pattern: value });
  }
  const exact = groups.filter((g) =>
    g.agents.some((a) => a !== "*" && userAgent.toLowerCase().includes(a)),
  );
  const candidates = exact.length
    ? exact
    : groups.filter((g) => g.agents.includes("*"));
  let best = null;
  for (const rule of candidates.flatMap((g) => g.rules)) {
    const ending = rule.pattern.endsWith("$"),
      escaped = (ending ? rule.pattern.slice(0, -1) : rule.pattern)
        .split("*")
        .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
    if (new RegExp(`^${escaped}${ending ? "$" : ""}`).test(path)) {
      const length = rule.pattern.replace(/\*/g, "").length;
      if (
        !best ||
        length > best.length ||
        (length === best.length && rule.allow)
      )
        best = { ...rule, length };
    }
  }
  return best?.allow ?? true;
}
export class Transport {
  constructor({
    root,
    run,
    journal,
    timeoutMs = 25000,
    leaseCheck = () => {},
    runtimeCheck = () => {},
  }) {
    Object.assign(this, {
      root,
      run,
      journal,
      timeoutMs,
      leaseCheck,
      runtimeCheck,
    });
    this.robots = new Map();
    this.browser = null;
    this.context = null;
    this.api = null;
  }
  async initApi() {
    return (this.api ??= await request.newContext({
      timeout: this.timeoutMs,
      userAgent: "EventsMiningFramework/0.2 (public event research)",
    }));
  }
  async initBrowser() {
    this.browser ??= await chromium.launch({ headless: true });
    if (!this.context) {
      this.context = await this.browser.newContext({
        timezoneId: this.run.config.timeZone,
        serviceWorkers: "block",
      });
      await this.context.route("**/*", (route) =>
        ["font", "image", "media"].includes(route.request().resourceType())
          ? route.abort()
          : route.continue(),
      );
    }
    return this.context;
  }
  async permit(url) {
    const u = new URL(url);
    if (!["http:", "https:"].includes(u.protocol))
      throw Object.assign(new Error("Non-HTTP task"), {
        code: "contract_changed",
      });
    const allowed = [
      new URL(this.run.config.url).hostname,
      ...(this.run.config.allowedHosts ?? []),
    ].map((h) => h.replace(/^www\./, ""));
    if (!allowed.includes(u.hostname.replace(/^www\./, "")))
      throw Object.assign(new Error("Out-of-scope navigation host"), {
        code: "scope_violation",
      });
    // Private collection records the chosen robots policy in frozen run options.
    // Scope, pacing and HTTP denial handling still apply.
    if (this.run.options?.ignoreRobots) return;
    if (!this.robots.has(u.origin)) {
      let entry = { body: "", state: "unavailable" };
      try {
        const api = await this.initApi();
        const r = await api.get(`${u.origin}/robots.txt`, { timeout: 12000 });
        if (r.status() === 429) {
          const retryAfterMs = retryDelay(r.headers()["retry-after"]);
          this.journal.deferRate(this.run.source_key, retryAfterMs);
          throw Object.assign(new Error("Robots request throttled"), {
            code: "rate_limited",
            retryAfterMs,
          });
        }
        if (r.ok()) entry = { body: await r.text(), state: "loaded" };
        else if (r.status() >= 500)
          throw Object.assign(
            new Error("Robots request temporarily unavailable"),
            { code: "transport_error" },
          );
      } catch (error) {
        if (error.code) throw error;
        throw Object.assign(
          new Error(
            `Cannot verify robots policy: ${error.message.slice(0, 180)}`,
          ),
          { code: "transport_error" },
        );
      }
      this.robots.set(u.origin, entry);
    }
    if (!robotsAllowed(this.robots.get(u.origin).body, u.pathname + u.search))
      throw Object.assign(
        new Error("robots.txt disallows this collection path"),
        { code: "robots_disallowed" },
      );
  }
  async pace(recovery = false) {
    this.leaseCheck();
    if (recovery) this.runtimeCheck();
    const delay = this.journal.reserveRate(
      this.run.source_key,
      this.run.config.minIntervalMs ?? 1000,
    );
    if (delay > 5000)
      throw Object.assign(new Error("Publisher cooldown is still active"), {
        code: "rate_limited",
        retryAfterMs: delay,
      });
    // Stop before a pacing wait that would consume the remaining active budget.
    if (recovery) this.runtimeCheck(delay);
    await sleep(delay);
    this.leaseCheck();
    if (recovery) this.runtimeCheck();
  }
  async checkBrowserResponse(response) {
    if (!response) return;
    // Redirects must pass collection policy before HTTP errors can affect
    // the publisher's retry state. The failure path still retains evidence.
    await this.permit(response.url());
    try {
      classifyResponse(response.status());
    } catch (error) {
      const retry = response.headers()["retry-after"];
      if (retry) error.retryAfterMs = retryDelay(retry);
      if (error.code === "rate_limited")
        this.journal.deferRate(
          this.run.source_key,
          error.retryAfterMs ?? 60000,
        );
      error.httpResponse = response;
      throw error;
    }
  }
  async clickListingPage(page, current, before) {
    const requests = new Set();
    const hosts = [
      new URL(this.run.config.url).hostname,
      ...(this.run.config.allowedHosts ?? []),
    ].map((host) => host.replace(/^www\./, ""));
    const publisherRequest = (request) =>
      ["document", "xhr", "fetch"].includes(request.resourceType()) &&
      request.frame() === page.mainFrame() &&
      hosts.includes(new URL(request.url()).hostname.replace(/^www\./, ""));
    const onRequest = (request) => {
      if (publisherRequest(request)) requests.add(request);
    };
    let lastResponse, fail, block;
    const failed = new Promise((resolve) => {
      fail = resolve;
    });
    const blocked = new Promise((_, reject) => {
      block = reject;
    });
    const guardRequest = async (route, request) => {
      if (publisherRequest(request)) {
        try {
          this.leaseCheck();
          await this.permit(request.url());
          this.leaseCheck();
        } catch (error) {
          // Surface the policy failure before aborting can become a generic
          // navigation error. The publisher must never receive this request.
          block(error);
          await route.abort("blockedbyclient").catch(() => {});
          return;
        }
      }
      // Preserve the context's existing resource blocking and other routes.
      await route.fallback();
    };
    const onResponse = (response) => {
      if (!requests.has(response.request())) return;
      lastResponse = response;
      // HTTP errors are response events, not requestfailed events. Race them
      // against rendering so a denied click cannot become a generic timeout.
      if (response.status() >= 400) fail(response);
    };
    page.on("request", onRequest);
    page.on("response", onResponse);
    try {
      await page.route("**/*", guardRequest);
      const rendered = (async () => {
        await page
          .locator(
            'ul[class*="SearchPagination_pagination"] li.next:not(.disabled) a',
          )
          .click({ timeout: 7000 });
        await page.waitForFunction(
          ({ n, before }) =>
            Number(
              document
                .querySelector(
                  'ul[class*="SearchPagination_pagination"] li[class*="SearchPagination_active"]',
                )
                ?.textContent.trim(),
            ) === n &&
            [...document.querySelectorAll('a[class*="ContentCard_headerLink"]')]
              .map((a) => a.textContent.trim())
              .sort()
              .join("|") !== before,
          { n: current + 1, before },
          { timeout: 15000 },
        );
        return lastResponse;
      })();
      const response = await Promise.race([rendered, failed, blocked]);
      await this.checkBrowserResponse(response);
      return response;
    } finally {
      page.off("request", onRequest);
      page.off("response", onResponse);
      await page.unroute("**/*", guardRequest);
    }
  }
  async fetch(task) {
    await this.pace();
    await this.permit(task.url);
    this.leaseCheck();
    // Server-rendered detail pages may use the plain HTTP client (same declared
    // user agent, pacing, robots policy and capture) when the registry says the
    // event data is in the HTML response, which avoids loading a full browser page.
    const httpDetail =
      task.kind === "detail" && this.run.config.detailTransport === "http";
    if (task.kind === "api" || httpDetail) {
      const api = await this.initApi(),
        // A source whose public search endpoint is a POST (config.apiFormat
        // "eventfinder") queues its JSON request body in the task metadata.
        post = task.meta?.request?.method === "POST",
        response = post
          ? await api.post(task.url, {
              data: task.meta.request.body,
              headers: {
                "Content-Type": "application/json",
                ...(this.run.config.apiHeaders ?? {}),
              },
            })
          : await api.get(task.url, {
              headers: this.run.config.apiHeaders ?? undefined,
            }),
        body = await response.text();
      const capture = await saveCapture(
        this.root,
        this.run,
        task,
        body,
        response.url(),
        httpDetail || this.run.config.apiFormat === "tulane-drupal" ? "html" : "json",
      );
      try {
        // Playwright follows HTTP redirects. The effective page must still
        // belong to this collection before any observations can be parsed.
        await this.permit(response.url());
        classifyResponse(response.status(), body);
      } catch (error) {
        error.capture = capture;
        const retry = response.headers()["retry-after"];
        if (retry) error.retryAfterMs = retryDelay(retry);
        if (error.code === "rate_limited")
          this.journal.deferRate(
            this.run.source_key,
            error.retryAfterMs ?? 60000,
          );
        throw error;
      }
      const total = Number(response.headers()["x-wp-total"]),
        totalPages = Number(response.headers()["x-wp-totalpages"]);
      return {
        body,
        url: response.url(),
        capture,
        status: response.status(),
        ...(Number.isInteger(total) && Number.isInteger(totalPages)
          ? { apiTotals: { total, totalPages } }
          : {}),
      };
    }
    if (
      task.kind === "listing" &&
      this.run.config.pagination?.mode === "javits-months"
    )
      return this.fetchJavitsMonth(task);
    const context = await this.initBrowser(),
      browserPaging =
        task.kind === "listing" &&
        this.run.config.pagination?.mode === "nyc-browser",
      page = browserPaging
        ? (this.listingPage ??= await context.newPage())
        : await context.newPage();
    const diagnostics = {
      requestedUrl: redactUrl(task.url),
      startedAt: new Date().toISOString(),
      errors: [],
      failedRequests: [],
      selectors: [],
    };
    const onPageError = (error) => {
      if (diagnostics.errors.length < 20)
        diagnostics.errors.push(error.message.slice(0, 400));
    };
    const onRequestFailed = (request) => {
      if (
        diagnostics.failedRequests.length < 30 &&
        ["document", "xhr", "fetch"].includes(request.resourceType())
      )
        diagnostics.failedRequests.push({
          url: redactUrl(request.url()),
          error: request.failure()?.errorText,
        });
    };
    if (this.run.options?.diagnostics) {
      page.on("pageerror", onPageError);
      page.on("requestfailed", onRequestFailed);
    }
    let capture, snapshot;
    try {
      let response,
        browserRequestUsed = false;
      const target = task.meta?.browserPage ?? 1;
      if (
        !browserPaging ||
        !this.listingPageNumber ||
        target <= this.listingPageNumber
      ) {
        const navigationUrl = new URL(task.url);
        if (browserPaging) navigationUrl.hash = "";
        response = await page.goto(navigationUrl.href, {
          waitUntil: "domcontentloaded",
          timeout: this.timeoutMs,
        });
        await this.checkBrowserResponse(response);
        browserRequestUsed = true;
        if (browserPaging) {
          this.listingPageNumber = 1;
          this.journal.deferRate(
            this.run.source_key,
            this.run.config.minIntervalMs ?? 1000,
          );
        }
      }
      if (browserPaging) {
        if (
          !Number.isSafeInteger(target) ||
          target < 1 ||
          target > this.run.config.pagination.maxPages
        )
          throw Object.assign(new Error("Invalid browser page target"), {
            code: "pagination_changed",
          });
        while (this.listingPageNumber < target) {
          const recovery = browserRequestUsed;
          // nextPage reserved the first action. Reconstructing the browser's
          // lost state consumes another paced, fenced request for each click.
          if (recovery) {
            this.runtimeCheck();
            this.journal.reserveAdditionalRequest(this.run.id, this.run.token);
            await this.pace(true);
          }
          this.leaseCheck();
          browserRequestUsed = true;
          const current = this.listingPageNumber;
          const before = await page
            .locator('a[class*="ContentCard_headerLink"]')
            .evaluateAll((links) =>
              links
                .map((a) => a.textContent.trim())
                .sort()
                .join("|"),
            );
          if (recovery) this.runtimeCheck();
          response = await this.clickListingPage(page, current, before);
          this.listingPageNumber++;
          this.journal.deferRate(
            this.run.source_key,
            this.run.config.minIntervalMs ?? 1000,
          );
        }
      }
      snapshot = await snapshotPage(page);
      await this.permit(snapshot.url);
      // Capture denials before attempting a selector wait.
      try {
        classifyResponse(
          response?.status() ?? (browserPaging ? 200 : 0),
          snapshot.body,
        );
      } catch (error) {
        capture = await saveCapture(
          this.root,
          this.run,
          task,
          snapshot.body,
          snapshot.url,
          "html",
        );
        error.capture = capture;
        const retry = await response?.headerValue("retry-after");
        if (retry) error.retryAfterMs = retryDelay(retry);
        if (error.code === "rate_limited")
          this.journal.deferRate(
            this.run.source_key,
            error.retryAfterMs ?? 60000,
          );
        throw error;
      }
      const selector =
        task.kind === "detail"
          ? this.run.config.detailReadySelector
          : this.run.config.readySelector;
      if (selector) {
        try {
          await page
            .locator(selector)
            .first()
            .waitFor({ state: "attached", timeout: 7000 });
        } catch {
          throw Object.assign(
            new Error(`Expected selector missing: ${selector}`),
            { code: "contract_changed" },
          );
        }
      } else {
        // A bounded opportunity for client-rendered content; never evidence of completeness.
        await page
          .waitForLoadState("networkidle", { timeout: 2500 })
          .catch(() => {});
      }
      const reveal =
        task.kind === "listing" && this.run.config.revealProbe && !browserPaging
          ? await revealProbe(page, this.run.config)
          : null;
      // The probe leaves a context-level WebSocket route that cannot be
      // removed; this task's context is replaced afterwards.
      if (reveal) this.retireContext = true;
      let interaction;
      try {
        snapshot = await snapshotPage(page);
      } finally {
        interaction = await reveal?.release();
      }
      if (this.run.options?.diagnostics) {
        diagnostics.url = redactUrl(snapshot.url);
        diagnostics.status = response?.status() ?? 0;
        for (const selector of [
          ...new Set(
            [
              this.run.config.readySelector,
              ...(this.run.config.cardSelectors ?? []),
            ].filter(Boolean),
          ),
        ])
          diagnostics.selectors.push({
            selector,
            count: await page.locator(selector).count(),
          });
      }
      capture = await saveCapture(
        this.root,
        this.run,
        task,
        snapshot.body,
        snapshot.url,
        "html",
      );
      // A later navigation cannot change the checked URL for this snapshot.
      await this.permit(snapshot.url);
      return {
        body: snapshot.body,
        url: snapshot.url,
        capture,
        status: response?.status() ?? (browserPaging ? 200 : 0),
        ...(interaction ? { interaction } : {}),
      };
    } catch (error) {
      if (!capture && error.httpResponse) {
        const denied = error.httpResponse;
        capture = await saveCapture(
          this.root,
          this.run,
          task,
          await denied.text().catch(() => ""),
          denied.url(),
          /json/i.test(denied.headers()["content-type"] ?? "")
            ? "json"
            : "html",
        ).catch(() => null);
      }
      if (!capture) {
        const failure = await snapshotPage(page).catch(() => snapshot);
        if (failure)
          capture = await saveCapture(
            this.root,
            this.run,
            task,
            failure.body,
            failure.url,
            "html",
          ).catch(() => null);
      }
      if (capture) error.capture = capture;
      await page
        .screenshot({
          path: resolve(
            this.root,
            "runs",
            this.run.id,
            this.run.attemptId,
            `page-${task.id}-failure.png`,
          ),
        })
        .catch(() => {});
      throw error;
    } finally {
      page.off("pageerror", onPageError);
      page.off("requestfailed", onRequestFailed);
      if (this.run.options?.diagnostics && capture) {
        diagnostics.finishedAt = new Date().toISOString();
        const dir = resolve(this.root, "runs", this.run.id, this.run.attemptId);
        await writeFile(
          resolve(dir, `page-${task.id}-diagnostics.json`),
          JSON.stringify(diagnostics, null, 2),
          { flag: "wx" },
        ).catch(() => {});
        await page
          .screenshot({ path: resolve(dir, `page-${task.id}-sample.png`) })
          .catch(() => {});
      }
      if (!browserPaging) await page.close().catch(() => {});
      if (this.retireContext) {
        this.retireContext = false;
        await this.context?.close().catch(() => {});
        this.context = null;
        this.listingPage = null;
      }
    }
  }
  // Javits calendar: the first month is the server-rendered page; every other
  // month is obtained by clicking its button, which makes the site's own JSON
  // request. Buttons are independent, so a lost browser reloads the page and
  // clicks only the target month (one extra paced, fenced request).
  async fetchJavitsMonth(task) {
    const month = task.meta?.monthIndex ?? 0,
      context = await this.initBrowser(),
      page = (this.listingPage ??= await context.newPage());
    const monthApi = (url) => url.pathname === "/api/momentus/events";
    let block;
    const blocked = new Promise((_, reject) => {
      block = reject;
    });
    // A background request can reach the guard before a task waits for it.
    blocked.catch(() => {});
    // Browser-generated API calls must pass the same policy before dispatch
    // as the listing navigation. The synthetic month task URL is not the API.
    const guardMonth = async (route) => {
      try {
        this.leaseCheck();
        await this.permit(route.request().url());
        this.leaseCheck();
      } catch (error) {
        block(error);
        await route.abort("blockedbyclient").catch(() => {});
        return;
      }
      await route.fallback();
    };
    let used = false;
    try {
      await page.route(monthApi, guardMonth);
      if (!this.javitsLoaded || month === 0) {
        const entry = new URL(this.run.config.url);
        entry.hash = "";
        const response = await Promise.race([
          blocked,
          page.goto(entry.href, {
            waitUntil: "domcontentloaded",
            timeout: this.timeoutMs,
          }),
        ]);
        await this.checkBrowserResponse(response);
        const initial = await snapshotPage(page);
        classifyResponse(response?.status() ?? 0, initial.body);
        await Promise.race([
          blocked,
          page
            .locator(this.run.config.readySelector)
            .first()
            .waitFor({ state: "attached", timeout: 10000 })
            .catch(() => {
              throw Object.assign(new Error("Expected selector missing"), {
                code: "contract_changed",
              });
            }),
        ]);
        this.javitsLoaded = true;
        used = true;
        this.journal.deferRate(
          this.run.source_key,
          this.run.config.minIntervalMs ?? 1000,
        );
      }
      if (month === 0) {
        const snapshot = await snapshotPage(page);
        await this.permit(snapshot.url);
        const capture = await saveCapture(
          this.root,
          this.run,
          task,
          snapshot.body,
          snapshot.url,
          "html",
        );
        return { body: snapshot.body, url: snapshot.url, capture, status: 200 };
      }
      if (used) {
        this.runtimeCheck();
        this.journal.reserveAdditionalRequest(this.run.id, this.run.token);
        await this.pace(true);
      }
      this.leaseCheck();
      const button = page.locator(".month-selector-scroll button").nth(month);
      const label = String(
        await Promise.race([blocked, button.textContent({ timeout: 7000 })]),
      )
        .replace(/\s+/g, " ")
        .trim();
      if (label !== task.meta.monthLabel)
        throw Object.assign(
          new Error(
            `Javits month ${month} is "${label}", expected "${task.meta.monthLabel}"`,
          ),
          { code: "pagination_changed" },
        );
      const [response] = await Promise.race([
        blocked,
        Promise.all([
          page.waitForResponse((r) => monthApi(new URL(r.url())), {
            timeout: 20000,
          }),
          button.click({ timeout: 7000 }),
        ]),
      ]);
      const body = await response.text();
      const capture = await saveCapture(
        this.root,
        this.run,
        task,
        body,
        response.url(),
        "json",
      );
      this.journal.deferRate(
        this.run.source_key,
        this.run.config.minIntervalMs ?? 1000,
      );
      try {
        await this.permit(response.url());
        classifyResponse(response.status(), body);
      } catch (error) {
        error.capture = capture;
        const retry = response.headers()["retry-after"];
        if (retry) error.retryAfterMs = retryDelay(retry);
        if (error.code === "rate_limited")
          this.journal.deferRate(
            this.run.source_key,
            error.retryAfterMs ?? 60000,
          );
        throw error;
      }
      return { body, url: response.url(), capture, status: response.status() };
    } catch (error) {
      if (!error.capture) {
        const failure = await snapshotPage(page).catch(() => null);
        if (failure)
          error.capture = await saveCapture(
            this.root,
            this.run,
            task,
            failure.body,
            failure.url,
            "html",
          ).catch(() => undefined);
      }
      this.javitsLoaded = false;
      throw error;
    } finally {
      await page.unroute(monthApi, guardMonth).catch(async () => {
        // Keep the original failure and retire the page if its guard could
        // not be removed.
        this.javitsLoaded = false;
        this.listingPage = null;
        await page.close().catch(() => {});
      });
    }
  }
  async close() {
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
    await this.api?.dispose().catch(() => {});
  }
}
export function retryDelay(raw, now = Date.now()) {
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(1000, seconds * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(1000, date - now) : 60000;
}

// Behavioural evidence for a "Load more" control: click it until it is gone
// (bounded) and record every dynamic request it causes plus item counts.
// Static reading of page scripts cannot prove a handler makes no request;
// observing the click can. Nothing leaves the browser while the guard is on:
// every non-static request is aborted before transmission, so robots, pacing
// and budgets are never bypassed. Requests to `ignoreHosts` (reviewed,
// unrelated widgets) are aborted and counted; any other request, publisher or
// third-party, is recorded and fails the contract. The guard stays installed
// through a quiet period and the caller's snapshot; `release()` removes it
// and returns the final observation.
export async function revealProbe(page, config) {
  const probe = config.revealProbe,
    ignore = new Set(probe.ignoreHosts ?? []),
    requests = [];
  let ignored = 0,
    staticBlocked = 0;
  const guard = (route) => {
    const request = route.request(),
      type = request.resourceType();
    // Static resources are aborted too (nothing leaves the browser), but a
    // lazy-loaded image or stylesheet is not evidence of more rows.
    if (["image", "media", "font", "stylesheet"].includes(type)) {
      staticBlocked++;
      return route.abort("blockedbyclient");
    }
    let host = null;
    try {
      host = new URL(request.url()).hostname;
    } catch {}
    if (ignore.has(host)) ignored++;
    else requests.push({ url: redactUrl(request.url()), host, type });
    return route.abort("blockedbyclient");
  };
  const items = page.locator(probe.item),
    control = page.locator(probe.control).first();
  const visible = () =>
    items.evaluateAll(
      (els) =>
        els.filter((e) =>
          // The browser's own rule: display, visibility (inherited) and
          // opacity, plus a rendered box.
          e.checkVisibility({
            visibilityProperty: true,
            opacityProperty: true,
          }),
        ).length,
    );
  // Item identities (first link plus text), compared after the probe: a
  // handler that rewrites or replaces rows changes them even if counts hold.
  const signatures = () =>
    items.evaluateAll((els) =>
      els.map(
        (e) =>
          `${e.querySelector("a[href]")?.getAttribute("href") ?? ""}|${(e.textContent ?? "").replace(/\s+/g, " ").trim()}`,
      ),
    );
  const before = await signatures();
  const itemsBefore = await items.count(),
    controls = await page.locator(probe.control).count(),
    visibleBefore = await visible(),
    controlVisibleBefore = await control.isVisible().catch(() => false);
  let clicks = 0,
    error = null;
  // Context-level so a popup's first document request is guarded as well
  // (a page route would not see it). Registered last, it runs first.
  const context = page.context();
  await context.route("**/*", guard);
  // WebSockets bypass page.route. Without connectToServer() the socket never
  // reaches the network; it is recorded (failing the contract) and closed.
  // The probe page is closed after the task, so this route is not removed.
  // Context-level, so sockets from popups are covered too. Playwright has no
  // WebSocket unroute; the route stays for this run's context, where sockets
  // are not part of collection.
  const onPopup = (popup) => {
    requests.push({ url: redactUrl(popup.url()), host: null, type: "popup" });
    popup.close().catch(() => {});
  };
  context.on("page", onPopup);
  await context.routeWebSocket(/.*/, (ws) => {
    let host = null;
    try {
      host = new URL(ws.url()).hostname;
    } catch {}
    if (ignore.has(host)) ignored++;
    else requests.push({ url: redactUrl(ws.url()), host, type: "websocket" });
    ws.close();
  });
  try {
    while (
      clicks < (probe.maxClicks ?? 20) &&
      (await control.isVisible().catch(() => false))
    ) {
      await control.click({ timeout: 5000 });
      clicks++;
      await page.waitForTimeout(probe.settleMs ?? 800);
    }
    // Scroll-triggered loading (e.g. IntersectionObserver) is exercised
    // under the same guard.
    for (let i = 0; i < (probe.scrolls ?? 3); i++) {
      await page.evaluate(() =>
        window.scrollTo(0, document.documentElement.scrollHeight),
      );
      await page.waitForTimeout(probe.settleMs ?? 800);
    }
    // Delayed handlers get a bounded window while still guarded.
    await page.waitForTimeout(probe.quietMs ?? 2500);
  } catch (e) {
    error = e.message.slice(0, 200);
  }
  return {
    async release() {
      const observed = {
        probe: "reveal",
        controls,
        clicks,
        itemsBefore,
        itemsAfter: await items.count(),
        itemsUnchanged:
          JSON.stringify(await signatures()) === JSON.stringify(before),
        visibleBefore,
        visibleAfter: await visible(),
        controlVisibleBefore,
        controlVisibleAfter: await control.isVisible().catch(() => false),
        requests: [...requests],
        ignoredRequests: ignored,
        staticBlocked,
        error,
      };
      context.off("page", onPopup);
      await context.unroute("**/*", guard).catch(() => {});
      return observed;
    },
  };
}
