import { createHash } from "node:crypto";
import { load } from "cheerio";

const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" });
const time = (value) => {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !/(?:GMT|Z|[+-]\d\d:\d\d)$/.test(value))
    throw new Error("Expected a dated timestamp with an explicit offset");
  return ms;
};

export function readTulaneRun(journal, id) {
  const run = journal.run(id);
  if (
    run?.collection_id !== "url-102" ||
    run.config.apiFormat !== "tulane-drupal" ||
    !run.result
  )
    throw new Error(
      "Expected a terminal Tulane Drupal run with a saved result",
    );
  const pages = journal.pages(id).filter((p) => p.kind === "api");
  const links = new Map();
  for (const p of pages.filter((page) => page.state === "done")) {
    if (
      p.result.method !== "tulane-drupal-day" ||
      !Array.isArray(p.result.sourceItemIds)
    )
      throw new Error(`Listing page ${p.id} has no saved Tulane membership`);
    for (const href of p.result.sourceItemIds) {
      if (!links.has(href)) links.set(href, []);
      links.get(href).push(p.id);
    }
  }
  const nodes = journal.records(id).map((r) => ({
    nodeId: r.sourceRecordId,
    url: r.url,
    title: r.title,
    start: r.startLocal,
    end: r.endLocal,
    contentHash: r.evidence.contentHash,
  }));
  return {
    runId: id,
    asOf: run.options.asOf,
    scope: run.config.entrypoints,
    status: run.status,
    dashboardUrl: `/?tab=runs&run=${id}`,
    links,
    nodes,
    problems: (run.result.issues ?? []).map((i) => i.code),
    pages: pages.map((p) => ({
      id: p.id,
      url: p.url,
      state: p.state,
      contentHash: p.content_hash,
      rows: p.result?.observedCount ?? null,
    })),
  };
}

function summary(run) {
  return {
    runId: run.runId,
    dashboardUrl: run.dashboardUrl,
    status: run.status,
    issues: run.problems,
    pages: run.pages,
    uniqueListingLinks: run.links.size,
    savedNodes: run.nodes.length,
    repeatedLinks: [...run.links]
      .filter(([, pages]) => pages.length > 1)
      .map(([url, pageIds]) => ({ url, pageIds })),
  };
}

function difference(left, right) {
  const ownNodes = new Map(left.nodes.map((n) => [n.url, n.nodeId]));
  return [...left.links]
    .filter(([url]) => !right.links.has(url))
    .map(([url, pageIds]) => ({
      url,
      pageIds,
      nodeId: ownNodes.get(url) ?? null,
    }));
}

function nodeDifference(left, right) {
  const keys = new Set(right.nodes.map((r) => r.nodeId));
  return left.nodes.filter((r) => !keys.has(r.nodeId));
}

function occurrenceKey({ title, start, end }) {
  if (!start || !end) return null;
  return JSON.stringify([
    title.normalize("NFC").trim().replace(/\s+/g, " "),
    time(start),
    time(end),
  ]);
}

function compareExport(bytes, runs) {
  const xml = bytes.toString("utf8");
  if (!/<\/channel>\s*<\/rss>\s*$/.test(xml))
    throw new Error("Expected a complete Tulane WaveSync public RSS channel");
  const $ = load(xml, { xml: true });
  const channel = $("rss > channel");
  const header = (name) => channel.children(name).text().trim();
  if (
    channel.length !== 1 ||
    !header("title") ||
    !header("lastBuildDate") ||
    header("link") !== "https://tulane.campuslabs.com/engage/events" ||
    header("category") !== "Public Events"
  )
    throw new Error("Expected the Tulane WaveSync public RSS channel");
  const items = channel.children("item"),
    ids = new Set(),
    feedEvents = [];
  const asOf = runs[0].asOf;
  for (const item of items) {
    const get = (selector) => $(item).children(selector).text().trim();
    const guid = get("guid"),
      title = get("title"),
      start = get('start[xmlns="events"]'),
      end = get('end[xmlns="events"]');
    if (
      !/^https:\/\/tulane\.campuslabs\.com\/engage\/event\/\d+$/.test(guid) ||
      guid !== get("link") ||
      ids.has(guid) ||
      !title
    )
      throw new Error(
        "WaveSync RSS item lacks a unique public event identity or title",
      );
    ids.add(guid);
    const from = time(start),
      to = time(end);
    if (to < from) throw new Error(`Inverted WaveSync event range: ${guid}`);
    // A midnight end is exclusive, as in the downloadable calendar.
    if (day.format(from) <= asOf && day.format(Math.max(from, to - 1)) >= asOf)
      feedEvents.push({ guid, title, start, end });
  }
  const byOccurrence = new Map(),
    byId = new Map();
  for (const run of runs) {
    for (const node of run.nodes) {
      byId.set(node.nodeId, node.url);
      const key = occurrenceKey(node);
      if (!key) continue;
      if (!byOccurrence.has(key)) byOccurrence.set(key, []);
      byOccurrence.get(key).push({
        runId: run.runId,
        nodeId: node.nodeId,
        url: node.url,
        contentHash: node.contentHash,
      });
    }
  }
  const matchedNodes = new Set(),
    candidates = [],
    unmatchedWaveSync = [];
  for (const item of feedEvents) {
    const observations = byOccurrence.get(occurrenceKey(item));
    if (!observations) {
      unmatchedWaveSync.push(item);
      continue;
    }
    for (const node of observations) matchedNodes.add(node.nodeId);
    candidates.push({ ...item, drupalObservations: observations });
  }
  return {
    url: "https://tulane.campuslabs.com/engage/events.rss",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    publisherScope: header("title"),
    lastBuildDate: header("lastBuildDate"),
    feedItems: items.length,
    eventsOverlappingDay: feedEvents.length,
    comparisonBasis:
      "Exact normalized title and both time instants. These are candidate associations across different publisher identifiers.",
    candidates,
    unmatchedWaveSync,
    unmatchedDrupal: [...byId]
      .filter(([id]) => !matchedNodes.has(id))
      .map(([nodeId, url]) => ({ nodeId, url })),
  };
}

export function compareTulaneCoverage(first, second, rss) {
  if (!second && !rss)
    throw new Error("Supply another run or a saved WaveSync RSS export");
  if (
    second &&
    (first.runId === second.runId ||
      first.asOf !== second.asOf ||
      JSON.stringify(first.scope) !== JSON.stringify(second.scope))
  )
    throw new Error(
      "Compare distinct Tulane runs with the same date and entrypoints",
    );
  const runs = second ? [first, second] : [first];
  return {
    asOf: first.asOf,
    evidenceOnly: true,
    runs: runs.map(summary),
    ...(second && {
      drupalMembership: {
        combinedDistinctLinks: new Set([
          ...first.links.keys(),
          ...second.links.keys(),
        ]).size,
        combinedDistinctNodes: new Set(
          [...first.nodes, ...second.nodes].map((r) => r.nodeId),
        ).size,
        onlyInFirstListing: difference(first, second),
        onlyInSecondListing: difference(second, first),
        nodesOnlyInFirst: nodeDifference(first, second),
        nodesOnlyInSecond: nodeDifference(second, first),
      },
    }),
    ...(rss && { waveSyncPublicExport: compareExport(rss, runs) }),
  };
}
