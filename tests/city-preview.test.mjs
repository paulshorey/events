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
    start_local: "2026-12-02T22:00:00Z",
    time_zone: "America/New_York",
    status: "listed",
    venue_id: "library",
    venue: "Library",
    street_address: "19 North Square",
    venue_reference: "https://example.org/library",
    last_verified_at: "2026-12-01T00:00:00Z",
    claims: [
      {
        start_date: "2026-12-02",
        start_local: "2026-12-02T22:00:00Z",
        verified_at: "2026-12-01T00:00:00Z",
        zone: "America/New_York",
        publisher: "City",
        url: "https://example.org/event",
        listing_page: "https://example.org/calendar",
        listing_hash: "a".repeat(64),
      },
    ],
  };
  const data = {
    exported: "2026-12-01",
    cities: [
      {
        name: "Boston",
        id: "boston",
        from_date: "2026-12-01",
        through_date: "2027-02-28",
        events: [
          fixture,
          {
            ...fixture,
            title: "Canceled talk",
            start_local: null,
            claims: [
              fixture.claims[0],
              { ...fixture.claims[0], start_local: "2026-12-02T10:00:00Z" },
            ],
            status: "cancellation_reported",
          },
          {
            ...fixture,
            title: "Board meeting",
            claims: [
              {
                ...fixture.claims[0],
                publisher: "lacity.gov",
                agenda_canceled: true,
              },
            ],
            status: "check_publisher_status",
          },
        ],
      },
      {
        name: "Houston",
        id: "houston",
        from_date: "2026-11-30",
        through_date: "2027-02-27",
        events: [],
      },
    ],
  };
  await page.setContent(html.replace("<!--CATALOGUE-->", JSON.stringify(data)));
  assert.equal(await page.locator("article").count(), 2);
  assert.match(
    await page.locator("#snapshot").textContent(),
    /Dec 1, 2026 through Feb 28, 2027/,
  );
  const listing = page
    .locator("article")
    .filter({ hasText: "Factual listing" });
  assert.match(await listing.locator(".when").textContent(), /10:00 PM UTC/);
  await listing.getByText("Publisher details").click();
  const publisher = listing.locator(".claim");
  assert.match(
    await publisher.textContent(),
    /10:00 PM UTC.*Verified Dec 1, 2026.*SHA-256/,
  );
  assert.equal(
    await publisher
      .getByRole("link", { name: "Listing source" })
      .getAttribute("href"),
    "https://example.org/calendar",
  );
  const meeting = page.locator("article").filter({ hasText: "Board meeting" });
  assert.equal(
    await meeting.locator(".status").textContent(),
    "Check publisher for meeting status",
  );
  await meeting.getByText("Publisher details").click();
  assert.match(
    await meeting.locator(".claim").textContent(),
    /Agenda withdrawn/,
  );
  await page.getByLabel("Include cancellations").check();
  assert.equal(await page.locator("article").count(), 3);
  assert.match(
    await page
      .locator("article")
      .filter({ hasText: "Canceled talk" })
      .locator(".when")
      .textContent(),
    /Listed start times differ/,
  );
  await page.getByLabel("From", { exact: true }).fill("2026-12-03");
  assert.equal(await page.locator("article").count(), 0);
  await page.getByLabel("Through").fill("2026-12-01");
  assert.match(await page.locator("#count").textContent(), /end date/);
  await page.getByLabel("Through").fill("");
  await page.getByLabel("From", { exact: true }).fill("");
  await page.getByLabel("City", { exact: true }).selectOption("houston");
  assert.equal(await page.locator("h1").textContent(), "Houston events");
  assert.match(
    await page.locator("#snapshot").textContent(),
    /Nov 30, 2026 through Feb 27, 2027/,
  );
  assert.equal(await page.locator("#count").textContent(), "0 events");
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
});
