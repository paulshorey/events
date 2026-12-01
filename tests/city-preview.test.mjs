import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

test("local city preview filters a second city, overlapping dates and source cancellations", async (t) => {
  const html = await readFile(
    new URL("../client/city.html", import.meta.url),
    "utf8",
  );
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const fixture = {
    title: "Factual listing",
    start_date: "2026-12-02",
    end_date: null,
    status: "listed",
    venue_id: "library",
    venue: "Library",
    street_address: "19 North Square",
    venue_reference: "https://example.org/library",
    last_verified_at: "2026-12-01T00:00:00Z",
    claims: [
      {
        start_date: "2026-12-02",
        publisher: "City",
        url: "https://example.org/event",
      },
    ],
  };
  const data = {
    exported: "2026-12-01",
    cities: [
      {
        name: "Boston",
        id: "boston",
        events: [
          fixture,
          {
            ...fixture,
            title: "Canceled talk",
            status: "cancellation_reported",
          },
        ],
      },
      { name: "Houston", id: "houston", events: [] },
    ],
  };
  await page.setContent(html.replace("<!--CATALOGUE-->", JSON.stringify(data)));
  assert.equal(await page.locator("article").count(), 1);
  await page.getByLabel("Include cancellations").check();
  assert.equal(await page.locator("article").count(), 2);
  await page.getByLabel("From", { exact: true }).fill("2026-12-03");
  assert.equal(await page.locator("article").count(), 0);
  await page.getByLabel("Through").fill("2026-12-01");
  assert.match(await page.locator("#count").textContent(), /end date/);
  await page.getByLabel("Through").fill("");
  await page.getByLabel("From", { exact: true }).fill("");
  await page.getByLabel("City", { exact: true }).selectOption("houston");
  assert.equal(await page.locator("h1").textContent(), "Houston events");
  assert.equal(await page.locator("#count").textContent(), "0 events");
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
});
