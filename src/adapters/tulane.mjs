import { load } from "cheerio";
import { eventRecord, safeUrl, validTimestamp } from "../records.mjs";

const minimum = "field_smart_date_value_1[min]";
const maximum = "field_smart_date_value_1[max]";
const listingPageSize = 10;
const field = (name) =>
  `.node-content [class~="block-type-field-block:node:event:${name}"]`;

function requireContract(condition, message) {
  if (!condition)
    throw Object.assign(new Error(`Tulane Drupal calendar: ${message}`), {
      code: "contract_changed",
    });
}

function inScope(url, date) {
  return (
    url.origin === "https://events.tulane.edu" &&
    url.pathname === "/" &&
    [minimum, maximum].every(
      (key) =>
        url.searchParams.getAll(key).length === 1 &&
        url.searchParams.get(key) === date,
    ) &&
    [...url.searchParams.keys()].every((key) =>
      [minimum, maximum, "page"].includes(key),
    ) &&
    url.searchParams.getAll("page").length <= 1 &&
    /^(?:0|[1-9]\d*)$/.test(url.searchParams.get("page") ?? "0")
  );
}

function detailUrl(href, base) {
  const resolved = safeUrl(href, base);
  if (!resolved) return null;
  const url = new URL(resolved);
  return url.origin === "https://events.tulane.edu" &&
    /^\/content\/[^/]+$/.test(url.pathname) &&
    !url.search &&
    !url.hash
    ? url.href
    : null;
}

function offsetTime(value) {
  return validTimestamp(value) && /(?:Z|[+-]\d\d:\d\d)$/.test(value);
}

export function parseTulaneList(html, url, config, task) {
  const $ = load(html);
  const current = new URL(url);
  const view = $("main .views-element-container").filter(
    (_, el) => $(el).find(".display-name").text().trim() === "Upcoming Events",
  );
  requireContract(
    view.length === 1 && inScope(current, config.asOf),
    "missing Upcoming Events view or changed date window",
  );
  for (const name of [minimum, maximum]) {
    const input = view.find(`input[type="date"][name="${name}"]`);
    requireContract(
      input.length === 1 && input.val() === config.asOf,
      "exposed date filter did not acknowledge requested day",
    );
  }
  const content = view.find(
    "[data-drupal-views-infinite-scroll-content-wrapper]",
  );
  const rows = content.find("li.views-row");
  requireContract(
    content.length === 1 &&
      rows.length > 0 &&
      rows.length === view.find(".views-row").length,
    "missing or empty Drupal listing rows",
  );

  const nextRequests = [],
    sourceItemIds = [],
    issues = [];
  let lastEvent;
  for (const row of rows) {
    const title = $(row).find(".field-title a");
    const href = detailUrl(title.attr("href"), url);
    const start = $(row).find("time[datetime]").first().attr("datetime");
    requireContract(
      title.length === 1 && href && offsetTime(start),
      "listing row lacks a dated first-party detail link",
    );
    const event = { url: href, start };
    const previous = lastEvent ?? task?.meta?.previousBoundary;
    // Drupal sorts by start, but identical start times have changed order on
    // consecutive requests. A page break inside such a group can lose events
    // even if this particular run happened to see no repeated detail URL.
    if (
      !lastEvent &&
      Number(current.searchParams.get("page") ?? 0) > 0 &&
      !previous
    )
      issues.push({ code: "tulane_pager_boundary_unverified", first: event });
    if (previous) {
      const delta = Date.parse(start) - Date.parse(previous.start);
      if (delta < 0 || (!lastEvent && delta === 0)) {
        issues.push({
          code:
            delta < 0
              ? "tulane_listing_order_changed"
              : "tulane_pager_tied_start",
          previous,
          current: event,
        });
      }
    }
    lastEvent = event;
    sourceItemIds.push(href);
    nextRequests.push({
      kind: "detail",
      depth: 1,
      url: href,
      meta: { discoveredOn: url, listingStart: start },
    });
  }

  const pager = view.find("[data-drupal-views-infinite-scroll-pager]");
  const next = view.find('a[rel~="next"]');
  const hasPager =
    pager.length || next.length || view.find(".pager, .js-pager__items").length;
  if (hasPager) {
    requireContract(
      pager.length === 1 &&
        next.length === 1 &&
        next.closest("[data-drupal-views-infinite-scroll-pager]").length &&
        next.attr("href"),
      "unrecognized continuation control",
    );
    const nextUrl = new URL(next.attr("href"), url);
    requireContract(
      inScope(nextUrl, config.asOf) &&
        Number(nextUrl.searchParams.get("page")) ===
          Number(current.searchParams.get("page") ?? 0) + 1,
      "pagination did not advance within the requested day",
    );
    nextRequests.push({
      kind: "api",
      depth: 0,
      url: nextUrl.href,
      meta: { pagination: true, previousBoundary: lastEvent },
    });
  }
  const terminal = !hasPager && rows.length < listingPageSize;
  if (!hasPager && !terminal)
    issues.push({
      code: "tulane_pager_terminal_unverified",
      rows: rows.length,
    });

  return {
    records: [],
    nextRequests,
    sourceItemIds,
    terminal,
    coverage: "verified-list",
    method: "tulane-drupal-day",
    observedCount: rows.length,
    rejected: 0,
    issues,
  };
}

export function parseTulaneDetail(html, url, config, task) {
  const $ = load(html);
  const nodeId = $("body.node-type-event")
    .attr("class")
    ?.match(/(?:^|\s)node-(\d+)(?:\s|$)/)?.[1];
  const canonical = $('link[rel="canonical"]');
  const title = $(field("title")).find("h1");
  requireContract(
    nodeId &&
      canonical.length === 1 &&
      detailUrl(canonical.attr("href"), url) === url &&
      url === task.url &&
      title.length === 1,
    "event node, canonical URL or title did not match the queued detail",
  );

  const times = $(field("field-smart-date"))
    .find("time[datetime]")
    .map((_, el) => $(el).attr("datetime"))
    .get();
  const [start, end] = times;
  requireContract(
    times.length >= 1 &&
      times.length <= 2 &&
      times.every(offsetTime) &&
      start === task.meta.listingStart &&
      start.slice(0, 10) <= config.asOf &&
      (end ?? start).slice(0, 10) >= config.asOf,
    "detail boundaries do not match one listed occurrence within the requested day",
  );

  const room = $(field("field-room")).text().replace(/\s+/g, " ").trim();
  const unknownRoom =
    /^(?:tba|tbd|n\/?a|to be (?:announced|determined))$/i.test(room);
  const virtual =
    /^(?:online(?: via (?:zoom|teams))?|virtual(?: event| meeting)?|(?:via )?zoom(?: meeting)?|(?:microsoft )?teams(?: meeting)?)$/i.test(
      room,
    );
  // A room may instead contain application or registration instructions.
  const instructions =
    /\b(?:apply|register|sign up|visit the|online|virtual|zoom|https?:\/\/)\b/i.test(
      room,
    );
  const location =
    !room || unknownRoom
      ? null
      : virtual
        ? { "@type": "VirtualLocation" }
        : instructions
          ? null
          : { name: room, basis: "Tulane event room field" };
  const record = eventRecord(
    config,
    {
      id: `node:${nodeId}`,
      url,
      title: title.text(),
      startDate: start,
      endDate: end,
      location,
      dateTimeBasis: {
        start: "Drupal smart date with UTC offset",
        end: end ? "Drupal smart date with UTC offset" : null,
      },
      raw: { nodeId, start, end: end ?? null, room: location ? room : null },
    },
    { method: "tulane-drupal-event", url, listingUrl: task.meta.discoveredOn },
  );
  requireContract(record, "invalid normalized event");
  record.validationStatus = "parser-validated";
  return {
    records: [record],
    nextRequests: [],
    terminal: false,
    method: "tulane-drupal-event",
    issues: [],
    rejected: 0,
    observedCount: 1,
  };
}
