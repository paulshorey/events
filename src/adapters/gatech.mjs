// The category RSS embeds Drupal's rendered Event time and Location fields in
// each description. Publication dates describe feed updates, not performances.
import { load } from "cheerio";
import { eventRecord, safeUrl, validTimestamp } from "../records.mjs";

function fail(message) {
  throw Object.assign(new Error(message), { code: "contract_changed" });
}

function localTimestamp(markup) {
  const $ = load(markup);
  const utc = $("time").attr("datetime");
  const date = $("time")
    .text()
    .trim()
    .match(/^\w+, (\d\d)\/(\d\d)\/(\d{4}) - (\d\d:\d\d)$/);
  if (!date || !utc?.endsWith("Z") || !validTimestamp(utc)) return null;
  const local = `${date[3]}-${date[1]}-${date[2]}T${date[4]}:${utc.slice(17, 19)}`;
  if (!validTimestamp(local)) return null;
  const offset = (Date.parse(local + "Z") - Date.parse(utc)) / 60000;
  if (!Number.isInteger(offset) || Math.abs(offset) > 14 * 60) return null;
  const minutes = Math.abs(offset);
  return (
    local +
    (offset < 0 ? "-" : "+") +
    String(Math.floor(minutes / 60)).padStart(2, "0") +
    ":" +
    String(minutes % 60).padStart(2, "0")
  );
}

export function parseGeorgiaTech(body, url, config) {
  const $ = load(body, { xml: true });
  if (
    !$("rss > channel").length ||
    !/<\/rss>\s*$/.test(body) ||
    $("channel > link[rel=next], channel > atom\\:link[rel=next]").length
  )
    fail("Incomplete or paginated Georgia Tech RSS document");
  const items = $("rss > channel > item"),
    seen = new Set(),
    records = [];
  let past = 0;
  for (const item of items) {
    const field = (name) => $(item).children(name).text().trim();
    const guid = field("guid");
    const link = safeUrl(field("link"), url);
    if (
      !/^\d+ at https:\/\/calendar\.gatech\.edu$/.test(guid) ||
      seen.has(guid) ||
      !link ||
      new URL(link).origin !== new URL(url).origin ||
      !new URL(link).pathname.startsWith("/event/")
    )
      fail("Missing, conflicting or out-of-scope Georgia Tech event identity");
    seen.add(guid);
    const parts = field("description").split(/^\s*Event time\s*$/m);
    const period = parts[1]
      ?.trimStart()
      .match(
        /^(<time\b[^>]*>[^<]*<\/time>)\s*-\s*(<time\b[^>]*>[^<]*<\/time>)/i,
      );
    if (parts.length !== 2 || !period)
      fail("Unrecognized Georgia Tech event time field");
    const startDate = localTimestamp(period[1]),
      endDate = localTimestamp(period[2]);
    if (!startDate || !endDate || Date.parse(endDate) < Date.parse(startDate))
      fail("Invalid Georgia Tech time boundaries");
    if (endDate.slice(0, 10) < config.asOf) {
      past++;
      continue;
    }
    const venue = parts[1]
      .match(/^\s*Location[^\S\n]*\n[ \t]*([^<>\n]+)/m)?.[1]
      .trim();
    const record = eventRecord(
      config,
      {
        id: guid,
        url: link,
        title: field("title"),
        startDate,
        endDate,
        location: venue
          ? { venue, basis: "publisher RSS location field" }
          : undefined,
        dateTimeBasis: {
          start: "publisher wall time and UTC instant",
          end: "publisher wall time and UTC instant",
        },
        raw: { guid },
      },
      { url, guid },
    );
    if (!record) fail("Invalid Georgia Tech event fields");
    records.push(record);
  }
  return {
    records,
    nextRequests: [],
    terminal: true,
    coverage: "api-query",
    method: "georgia-tech-category-rss",
    issues: [],
    rejected: 0,
    observedCount: items.length,
    excluded: { pastEvents: past },
  };
}
