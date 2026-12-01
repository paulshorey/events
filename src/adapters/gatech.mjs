// The category RSS embeds Drupal's rendered Event time and Location fields in
// each description. Publication dates describe feed updates, not performances.
import { load } from "cheerio";
import { eventRecord, safeUrl, validTimestamp } from "../records.mjs";

function fail(message) {
  throw Object.assign(new Error(message), { code: "contract_changed" });
}

function localTimestamp(markup, formatter) {
  const $ = load(markup);
  const utc = $("time").attr("datetime");
  const date = $("time")
    .text()
    .trim()
    .match(/^\w+, (\d\d)\/(\d\d)\/(\d{4}) - (\d\d:\d\d)$/);
  if (!date || !utc?.endsWith("Z") || !validTimestamp(utc)) return null;
  const actual = Object.fromEntries(
    formatter
      .formatToParts(new Date(utc))
      .map(({ type, value }) => [type, value]),
  );
  const wallTime = `${date[3]}-${date[1]}-${date[2]}T${date[4]}`;
  if (
    wallTime !==
    `${actual.year}-${actual.month}-${actual.day}T${actual.hour}:${actual.minute}`
  )
    return null;
  const offset = actual.timeZoneName.replace(/^GMT/, "") || "+00:00";
  const fraction = utc.match(/\.\d+(?=Z$)/)?.[0] ?? "";
  const local = `${wallTime}:${actual.second}${fraction}${offset}`;
  return validTimestamp(local) ? local : null;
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
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: config.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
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
    const timeField = parts[1]?.split(
      /^[ \t]*(?:Location(?: URL)?[ \t]*$|<div\b)/m,
      1,
    )[0];
    const period = timeField
      ?.trimStart()
      .match(
        /^(<time\b[^>]*>[^<]*<\/time>)\s*-\s*(<time\b[^>]*>[^<]*<\/time>)/i,
      );
    if (
      parts.length !== 2 ||
      !period ||
      /<time\b/i.test(period.input.slice(period[0].length))
    )
      fail("Unrecognized Georgia Tech event time field");
    const startDate = localTimestamp(period[1], formatter),
      endDate = localTimestamp(period[2], formatter);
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
