import { readFile, writeFile, mkdir } from "node:fs/promises";
const assessed = JSON.parse(
  await readFile("_working/source_assessment.json"),
).rows;
const overrides = {
  "laconventioncenter.com": {
    adapter: "la",
    coverage: "verified-list",
    readySelector: ".eventItem",
    detailPattern: "/events/detail/",
    timeZone: "America/Los_Angeles",
  },
  "boston.gov": {
    adapter: "boston",
    coverage: "verified-list",
    readySelector: "article.calendar-listing-wrapper",
    detailPattern: "/calendar/|/node/",
    timeZone: "America/New_York",
  },
  "network.vegas": {
    adapter: "tribe",
    readySelector: ".tribe-events-calendar-list__event",
    apiEndpoint: "https://network.vegas/wp-json/tribe/events/v1/events",
    timeZone: "America/Los_Angeles",
    detailPattern: "/calendar/[^/?]+/",
  },
  "networkinvegas.com": {
    adapter: "tribe",
    apiEndpoint: "https://networkinvegas.com/wp-json/tribe/events/v1/events",
    timeZone: "America/Los_Angeles",
    detailPattern: "/event/",
  },
  "choosechicago.com": {
    adapter: "tribe",
    apiEndpoint: "https://www.choosechicago.com/wp-json/tribe/events/v1/events",
    timeZone: "America/Chicago",
    detailPattern: "/event/",
  },
  "festivalindex.com": {
    adapter: "festivalindex",
    readySelector: "[data-event-payload]",
    detailPattern: "/en-us/events/",
  },
  "washington.org": {
    adapter: "dc-tourism",
    readySelector: ".event-wrapper",
    detailPattern: "/event/",
    timeZone: "America/New_York",
  },
  "javitscenter.com": {
    adapter: "javits",
    readySelector: "h3.uppercase",
    detailPattern: "/events?/|/calendar",
    timeZone: "America/New_York",
  },
  "allevents.in": {
    adapter: "jsonld",
    readySelector: ".event-card",
    detailPattern: "/[^/]+/[^/]+/\\d+|/e\\d+",
  },
  "eventbrite.com": {
    adapter: "jsonld",
    readySelector: ".event-card",
    detailPattern: "/e/",
  },
  "dothisnyc.com": {
    adapter: "jsonld",
    detailPattern: "street-fairs-nyc|#e=",
    timeZone: "America/New_York",
  },
  "nycgovparks.org": {
    adapter: "microdata",
    detailPattern: "/events/\\d{4}/|/events/festivals",
    timeZone: "America/New_York",
  },
  "conventiongrid.com": {
    adapter: "conventiongrid",
    detailPattern: "/shows/[^/?#]+/\\d{4}/[^/?#]+/?$",
    discoverDetails: false,
  },
  "tradefest.io": {
    adapter: "tradefest",
    discoverDetails: false,
    enrichDetails: false,
    maxDepth: 0,
  },
  "conventioncalendar.com": {
    adapter: "conventioncalendar",
    discoverDetails: false,
    maxDepth: 0,
  },
  "thetradeshowcalendar.com": {
    adapter: "trade-table",
    detailPattern: "/ttn/index.php",
    discoverDetails: false,
    pagination: { mode: "offset-table", parameter: "vPos", maxRows: 20000 },
  },
  "nyctourism.com": {
    adapter: "nyc-tourism",
    readySelector: "[class*=ContentCard_headerLink]",
    detailPattern: "/events/[^/?]+",
    timeZone: "America/New_York",
  },
  "portal.sftravel.com": {
    adapter: "sf-portal",
    readySelector: "tr.resultlist",
    detailPattern: "/calendar_public/",
    timeZone: "America/Los_Angeles",
  },
  "miamiandbeaches.com": {
    adapter: "cards",
    cardSelectors: ["article.ys-card"],
    detailPattern: "/event/",
    timeZone: "America/New_York",
  },
  "orlando.gov": {
    adapter: "opencities",
    cardSelectors: [
      ".list-item-container",
      ".list-item",
      ".event-item",
      "article",
    ],
    detailPattern: "/Events/[^/?]+",
    timeZone: "America/New_York",
  },
  "downtownorlando.com": {
    adapter: "opencities",
    cardSelectors: [".list-item-container", ".list-item", "article"],
    detailPattern: "/Fun/Events/[^/?]+",
    timeZone: "America/New_York",
  },
  "visitdallas.com": {
    adapter: "cards",
    cardSelectors: ["article.card--listing"],
    detailPattern: "/events/[^/?]+",
    timeZone: "America/Chicago",
  },
  "chicagoparkdistrict.com": {
    adapter: "chicago-parks",
    cardSelectors: [".views-row"],
    detailPattern: "/events/[^/?]+",
    timeZone: "America/Chicago",
  },
  "discoverlosangeles.com": {
    adapter: "cards",
    cardSelectors: ["article.node--type-event", ".views-row"],
    detailPattern: "/event/|/events/[^/?]+",
    timeZone: "America/Los_Angeles",
  },
  "eventsdc.com": {
    adapter: "cards",
    cardSelectors: [".views-row"],
    detailPattern: "/events/[^/?]+",
    timeZone: "America/New_York",
  },
  "visitseattle.org": {
    adapter: "cards",
    cardSelectors: [
      ".search-result",
      ".event-result",
      ".event-item",
      ".search-result-preview",
    ],
    detailPattern: "/events/[^/?]+",
    timeZone: "America/Los_Angeles",
  },
  "visitsandiego.com": {
    adapter: "san-diego",
    cardSelectors: [".event", ".event-item", ".event-card"],
    detailPattern: "/event/|/calendar/[^/?]+",
    timeZone: "America/Los_Angeles",
    coverage: "verified-list",
    listCompleteness: "client-reveal",
    revealProbe: {
      control: ".calendar .loadMore",
      item: ".calendar .item",
      maxClicks: 20,
      settleMs: 800,
      quietMs: 2500,
      // Observed November 4, 2026: the UserWay accessibility widget's
      // requests during clicks; unrelated to calendar rows.
      ignoreHosts: ["api.userway.org", "cdn.userway.org"],
    },
  },
};
const sourceOverrides = {
  "url-037": {
    entrypoints: ["https://www.laconventioncenter.com/events/all"],
    aliasOf: "url-038",
  },
  // Collected 2026-11-05 from the endpoints observed behind each page; see
  // src/adapters/{washington,eventsdc,sfgov,lacity}.mjs and sources/registry.json.
  "url-036": {
    adapter: "lacity-api",
    apiParser: "lacity",
    apiEndpoint: "https://api.lacity.org/city_calendar",
    defaultTransport: "api",
    allowedHosts: ["lacity.gov", "api.lacity.org", "calendar.lacity.org"],
    coverage: "verified-list",
    notes:
      "lacity.gov/calendar is a directory of other calendars. Its meeting pages embed calendarui.lacity.org, which reads the City calendar feed at api.lacity.org/city_calendar (public meetings plus community events); this entry collects that feed from the as-of date.",
  },
  "url-049": {
    entrypoints: ["https://washington.org/find-dc-listings/events"],
    readySelector: ".dcevent-wrapper",
    pagination: {
      mode: "drupal-pager",
      parameter: "page",
      maxPages: 300,
    },
    discoverDetails: false,
  },
  "url-051": {
    adapter: "eventsdc-api",
    apiParser: "eventsdc",
    apiEndpoint: "https://eventsdc.com/api/events",
    defaultTransport: "api",
    coverage: "verified-list",
    venueOptions: [
      {
        id: "2",
        name: "Walter E. Washington Convention Center",
      },
      {
        id: "11",
        name: "Carnegie Library at Mt. Vernon Square",
      },
      {
        id: "12",
        name: "RFK Stadium",
      },
      {
        id: "13",
        name: "The Fields at RFK Campus",
      },
      {
        id: "14",
        name: "Festival Grounds at RFK Campus",
      },
      {
        id: "15",
        name: "Skate Park at RFK Campus",
      },
      {
        id: "16",
        name: "DC Armory",
      },
      {
        id: "17",
        name: "Nationals Park",
      },
      {
        id: "18",
        name: "CareFirst Arena",
      },
      {
        id: "19",
        name: "Gateway DC",
      },
      {
        id: "20",
        name: "R.I.S.E. Demonstration Center",
      },
      {
        id: "289",
        name: "GATHER by Events DC",
      },
    ],
    eventTypeOptions: [
      {
        id: "5",
        name: "Conventions & Meetings",
      },
      {
        id: "6",
        name: "Cultural Programs",
      },
      {
        id: "29",
        name: "Entertainment",
      },
      {
        id: "28",
        name: "Sports",
      },
      {
        id: "7",
        name: "Sports & Entertainment",
      },
    ],
  },
  "url-066": {
    adapter: "sfgov-api",
    apiParser: "sfgov",
    apiPageSize: 10,
    entrypoints: [
      {
        url: "https://api.sf.gov/api/related-events/?list=upcoming&locale=en&page=1&groupby=date",
        kind: "api",
        depth: 0,
      },
    ],
    allowedHosts: ["www.sf.gov", "api.sf.gov"],
    coverage: "verified-list",
    notes:
      "Mayor's calendar route shows almost no events. The page is a Next.js app over api.sf.gov related-events (list=upcoming), which backs the citywide Upcoming calendar (meetings and events from all agencies); this entry collects that citywide query.",
  },
  "url-054": { adapter: "boston", coverage: "verified-list" },
  "url-055": {
    adapter: "discovery",
    coverage: "discovery",
    readySelector: null,
  },
  "url-019": { coverage: "verified-list" },
  "url-020": {
    coverage: "verified-list",
    apiEndpoint: "https://network.vegas/wp-json/tribe/events/v1/events",
    apiQuery: { categories: "convention" },
  },
  "url-084": { coverage: "historical-view" },
  "url-088": {
    adapter: "expofp-venue",
    coverage: "unverified",
    readySelector: "tr.event-row",
  },
  "url-089": {
    adapter: "hotel-event-list",
    coverage: "unverified",
    readySelector: "table.events-table",
  },
  "url-092": {
    adapter: "hotel-event-list",
    coverage: "unverified",
    readySelector: ".panel-body p",
  },
  "url-095": {
    adapter: "jsonld",
    coverage: "unverified",
    detailEventIdentity: "page-title",
  },
  "url-023": {
    adapter: "eventbrite-search",
    coverage: "unverified",
    entrypoints: ["https://www.eventbrite.com/d/nv--las-vegas/all-events/"],
    readySelector: null,
    discoverDetails: false,
    enrichDetails: false,
    searchMaxPages: 100,
  },
  "url-034": {
    adapter: "eventbrite-search",
    coverage: "unverified",
    entrypoints: ["https://www.eventbrite.com/d/ny--new-york/all-events/"],
    readySelector: null,
    discoverDetails: false,
    enrichDetails: false,
    searchMaxPages: 100,
  },
  "url-017": {
    adapter: "vegas-festival-guide",
    coverage: "unverified",
    readySelector: "h3[id]",
    discoverDetails: false,
  },
  // Chicago Parks: single-day cards print no year, so detail pages are the
  // observations; multi-day cards are enriched from theirs. Inspected Nov 5, 2026.
  "url-042": {
    enrichDetails: true,
    // The listing already queues every event card's detail page; link
    // discovery would also follow site furniture such as /events/map.
    discoverDetails: false,
    notes:
      "Drupal event finder: pages follow the pager's next link; single-day cards print only month/day, so each detail page (which prints the year and clock) is its own observation. Multi-day cards print full dates and are enriched from their detail page. Inspected November 5, 2026.",
  },
  // Houston city calendar: the page embeds a published Outlook calendar; its
  // calendar.ics sibling is the public iCalendar feed (904 VEVENTs, no RRULEs).
  "url-045": {
    adapter: "icalendar",
    apiFormat: "ics",
    entrypoints: [
      {
        url: "https://outlook.office365.com/owa/calendar/378a27e8d0ee477ebd4c9db5ce3a600f@houstontx.gov/9d0692828d624e8bb74ce935644940f417387657915531835411/calendar.ics",
        kind: "api",
        depth: 0,
      },
    ],
    allowedHosts: ["www.houstontx.gov", "outlook.office365.com"],
    discoverDetails: false,
    notes:
      "The page embeds the city's published Outlook calendar (iframe); its calendar.ics sibling is the public iCalendar feed of the same calendar. Inspected November 5, 2026: 904 VEVENTs, no RRULEs, Central time zone ids. A curated selection of venue and city events, not every Houston event.",
  },
  // houston.com: Event JSON-LD on /events/<slug> pages (UTC instants), found
  // through the listing and the published events sitemap.
  "url-047": {
    adapter: "houston-com",
    apiFormat: "sitemap",
    localizeUtcInstants: true,
    discoveryOnly: true,
    entrypoints: [
      "https://houston.com/events",
      { url: "https://houston.com/events-sitemap.xml", kind: "api", depth: 0 },
    ],
    detailPattern: "^/events/[a-z0-9][a-z0-9-]*-[a-z0-9]{8}$",
    notes:
      "Next.js listing without pagination; each /events/<slug> page carries schema.org Event JSON-LD whose startDate is a UTC instant (converted to America/Chicago and checked against the listing's printed local time). The published events sitemap adds pages the listing does not show. Inspected November 5, 2026.",
  },
  // UChicago: public Live calendar JSON API linked from the feeds page.
  "url-096": {
    adapter: "live-calendar",
    apiFormat: "live-json",
    entrypoints: [
      {
        url: "https://events.uchicago.edu/live/json/events/response_fields/location,event_types,event_types_audience,event_types_campus,tags",
        kind: "api",
        depth: 0,
      },
    ],
    discoverDetails: false,
    notes:
      "Public JSON API linked from the calendar's feed page (/live/json/events). Default window is the next ~3 months of occurrences, 100 per page, links.next pagination, explicit local ISO timestamps and IANA time zone. Includes internal campus events; audience is kept as raw metadata. Inspected November 5, 2026.",
  },
  // Seattle, Dallas and Miami (inspected November 5, 2026). Keep in step with
  // sources/registry.json; see adapters/regional.mjs for the parsers.
  "url-058": {
    adapter: "visitseattle",
    discoverDetails: false,
    coverage: "unverified",
    minIntervalMs: 2000,
  },
  "url-059": {
    adapter: "visitseattle",
    discoverDetails: false,
    coverage: "unverified",
    minIntervalMs: 2000,
    entrypoints: ["https://visitseattle.org/?s=&frm=events"],
  },
  "url-060": {
    adapter: "visitseattle",
    discoverDetails: false,
    coverage: "unverified",
    minIntervalMs: 2000,
    entrypoints: [
      "https://visitseattle.org/?s=&frm=events&event_begin=&event_end=&event_type%5B%5D=festivals-special-events&partner_parent_cat=",
    ],
  },
  "url-086": {
    adapter: "visitseattle",
    discoverDetails: false,
    coverage: "unverified",
    minIntervalMs: 2000,
    entrypoints: [
      "https://visitseattle.org/?s=&frm=events&event_type=festivals-special-events",
    ],
  },
  "url-070": {
    entrypoints: [
      {
        url: "https://www.visitdallas.com/sitemaps-1-event-default-1-sitemap.xml",
        kind: "api",
        depth: 0,
      },
    ],
    apiMode: "sitemap",
    detailPattern: "^/events/[^/]+/?$",
    discoverDetails: false,
    coverage: "unverified",
    minIntervalMs: 1500,
    detailTransport: "http",
    detailProfile: "simpleview",
  },
  "url-071": { detailProfile: "simpleview" },
  "url-072": {
    entrypoints: [
      {
        url: "https://dallascityhall.com/calendar/_api/Web/Lists/GetByTitle('City%20Calendar')/items?$filter=EventDate%20ge%20datetime'{asOf}T00:00:00'&$orderby=EventDate&$top=1000",
        kind: "api",
        depth: 0,
      },
    ],
    apiMode: "sharepoint-calendar",
    apiHeaders: { Accept: "application/json;odata=nometadata" },
    discoverDetails: false,
    coverage: "api-query",
  },
  "url-056": {
    entrypoints: [
      {
        url: "https://www.miamiandbeaches.com/sitemap.xml",
        kind: "api",
        depth: 0,
      },
    ],
    apiMode: "sitemap",
    detailPattern: "^/event/[^/]+/\\d+$",
    discoverDetails: false,
    coverage: "unverified",
    minIntervalMs: 1000,
    enrichDetails: false,
    detailTransport: "http",
  },
  ...festivalSourceOverrides(),
};
// Festival and general-discovery collectors added 2026-11-05 (collect/festivals).
// Each entry records the contract observed on the publisher; see tests/festival-*.test.mjs.
function festivalSourceOverrides() {
  const cities =
    "new-york los-angeles chicago houston london toronto san-francisco miami dallas atlanta boston seattle sydney melbourne mumbai singapore dubai paris berlin las-vegas philadelphia denver".split(
      " ",
    );
  const usStates =
    "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(
      " ",
    );
  const festivalNetJurisdictions =
    "Alabama Alaska Arizona Arkansas Armed-Forces-Americas Armed-Forces-Europe Armed-Forces-Pacific American-Samoa California Colorado Connecticut Delaware Washington-DC Florida Georgia Guam Hawaii Idaho Illinois Indiana Iowa Kansas Kentucky Louisiana Maine Maryland Massachusetts Michigan Minnesota Mississippi Missouri Montana Nebraska Nevada New-Hampshire New-Jersey New-Mexico New-York North-Carolina North-Dakota Northern-Mariana-Islands Ohio Oklahoma Oregon Pennsylvania Puerto-Rico Rhode-Island South-Carolina South-Dakota Tennessee Texas Utah Vermont Virgin-Islands Virginia Washington West-Virginia Wisconsin Wyoming Alberta British-Columbia Manitoba New-Brunswick Newfoundland-and-Labrador Northwest-Territories Nova-Scotia Nunavut Ontario Prince-Edward-Island Qu%C3%A9bec Saskatchewan Yukon-Territory".split(
      " ",
    );
  const festivalCard = '.festiv-block[itemtype$="schema.org/Festival"]';
  return {
    // AllEvents: city list pages, "?page=N" via <link rel=next>; no detail follow.
    "url-002": {
      entrypoints: cities.map((c) => `https://allevents.in/${c}/all`),
      // Event JSON-LD is server-rendered; a missing .event-card must not stop a run.
      readySelector: null,
      enrichDetails: false,
      discoverDetails: false,
      maxDepth: 0,
      pagination: {
        mode: "page-query-links",
        parameter: "page",
        maxPages: 400,
      },
    },
    // Eventfinder: POST /api/getEvents search from the as-of day (see journal seeding).
    "url-004": {
      adapter: "eventfinder",
      apiFormat: "eventfinder",
      apiEndpoint: "https://www.eventfinder.site/api/getEvents",
      apiPageSize: 250,
      defaultTransport: "api",
      defaultMaxPages: 240,
      defaultMaxRecords: 60000,
      defaultMaxRuntimeMs: 720000,
      coverage: "api-query",
      allowedHosts: ["eventfinder.site", "www.eventfinder.site"],
    },
    // FestivalNet: one state/province list each; dated cards only.
    "url-005": {
      adapter: "microdata",
      itemSelector: festivalCard,
      itemIdPattern: "^https?://[^/]+/(\\d+)/",
      entrypoints: festivalNetJurisdictions.map(
        (s) => `https://festivalnet.com/fairs-festivals/${s}`,
      ),
      discoverDetails: false,
      maxDepth: 0,
      pagination: {
        mode: "festivalnet-list",
        listSelector: ".festiv-list",
        cardSelector: festivalCard,
        maxPages: 200,
      },
    },
    // Festival Trekker: GeoDirectory REST events (default upcoming query).
    "url-006": {
      adapter: "geodirectory",
      apiFormat: "geodirectory",
      apiEndpoint: "https://festivaltrekker.com/wp-json/geodir/v2/events",
      defaultTransport: "api",
    },
    // FestivalIndex: /explore pages "Page N / M" with a declared event total.
    "url-007": {
      entrypoints: ["https://festivalindex.com/en-us/explore"],
      discoverDetails: false,
      enrichDetails: false,
      pagination: { mode: "festivalindex-explore", maxPages: 40, pageSize: 12 },
    },
    // Countyfairgrounds: one public JSON request per state page.
    "url-008": {
      adapter: "countyfairgrounds",
      apiFormat: "countyfairgrounds",
      coverage: "api-query",
      entrypoints: usStates.toSorted().map((state) => ({
        url: `https://www.countyfairgrounds.net/ajax/ajax_state.php?state=${state}&eventtype=all`,
        kind: "api",
        depth: 0,
      })),
      discoverDetails: false,
      maxDepth: 0,
    },
    // Meet Me at the Fair: /events/all ItemList (declared count) plus event pages.
    "url-009": {
      detailPattern:
        "^(?:https://meetmeatthefair\\.com)?/events/(?!(?:all|past|undefined|null|maine|vermont|new-hampshire|massachusetts|connecticut|rhode-island)(?:[/?#]|$))[^/?#]+/?$",
      maxDepth: 1,
      detailEventUrlAlias: true,
      detailSeriesAsEvent: true,
      tentativeMarker: "This event has not yet been verified by our team",
      pagination: { mode: "itemlist-total", maxItems: 2000 },
    },
  };
}
const timeZones = {
  "Las Vegas": "America/Los_Angeles",
  "New York City": "America/New_York",
  "Los Angeles": "America/Los_Angeles",
  Chicago: "America/Chicago",
  Houston: "America/Chicago",
  "Washington, DC": "America/New_York",
  Boston: "America/New_York",
  Miami: "America/New_York",
  Seattle: "America/Los_Angeles",
  "San Francisco": "America/Los_Angeles",
  Atlanta: "America/New_York",
  Dallas: "America/Chicago",
  "New Orleans": "America/Chicago",
  Denver: "America/Denver",
  Orlando: "America/New_York",
  "San Diego": "America/Los_Angeles",
};
const configs = assessed.map((row) => {
  const platform = row.familyHint;
  const generic = {
    adapter: platform.includes("simpleview")
      ? "jsonld"
      : platform.includes("trumba")
        ? "embedded-calendar"
        : "discovery",
    coverage: "unverified",
    detailPattern:
      "/events?/[^/?#]+|/calendar/[^/?#]+|/shows/|/festivals?/[^/?#]+",
    cardSelectors: [
      ".event-card",
      ".event-item",
      ".events-item",
      ".event-listing",
      "[data-event-id]",
      ".views-row",
      "article",
    ],
    readySelector: null,
  };
  const c = {
    id: row.id,
    url: row.url,
    sourceKey: row.sourceHost,
    rateKey: row.sourceHost,
    group: row.group,
    origin: row.origin,
    cityMarket: row.cityMarketHint,
    categoryHints: row.categoryHints,
    intervalHours: row.proposedCadenceHours,
    enabled: false,
    adapterVersion: "framework-v1",
    timeZone: timeZones[row.group] ?? "America/New_York",
    ...generic,
    ...overrides[row.sourceHost],
    ...sourceOverrides[row.id],
    notes: sourceOverrides[row.id]?.notes ?? row.nextStep,
    role: row.role,
    allowedHosts: [new URL(row.url).hostname],
    maxDepth: overrides[row.sourceHost]?.maxDepth ?? 2,
    validationStatus: "needs-validation",
    script: `scrapers/${row.id}.mjs`,
  };
  // Source-specific overrides win over the derived notes and allowed hosts.
  Object.assign(c, sourceOverrides[row.id]);
  if (
    row.role.includes("guide") ||
    row.role.includes("information") ||
    row.role === "homepage" ||
    row.role.includes("press") ||
    row.role.includes("reference")
  )
    c.coverage = "discovery";
  return c;
});
// Supplemental venue source. The original supplied 97 URLs retain their IDs.
configs.push({
  id: "url-098",
  url: "https://www.plazahotelcasino.com/entertainment/downtown-christmas-expo/",
  sourceKey: "plazahotelcasino.com",
  rateKey: "plazahotelcasino.com",
  group: "Las Vegas",
  origin: "venue-validation",
  cityMarket: "Las Vegas",
  categoryHints: [],
  intervalHours: 24,
  enabled: false,
  timeZone: "America/Los_Angeles",
  adapter: "plaza-expo",
  coverage: "verified-list",
  role: "single venue event",
  scopeBasis: "one edition on the venue's named Downtown Christmas Expo page",
  readySelector: ".event-details-bar",
  detailPattern: "^$",
  allowedHosts: ["www.plazahotelcasino.com"],
  maxDepth: 0,
  quality: {
    scope: "plaza-downtown-christmas-expo",
    minRecords: 1,
    minCoverage: { startDate: 1, endDate: 1, city: 1, textLocation: 1 },
    maxRejectedRate: 0,
  },
  script: "scrapers/url-098.mjs",
});
// Independent Boston venue calendar with publisher-counted TEC API pagination.
configs.push({
  id: "url-099",
  url: "https://www.paulreverehouse.org/events/list/",
  sourceKey: "paulreverehouse.org",
  rateKey: "paulreverehouse.org",
  group: "Boston",
  origin: "venue-validation",
  cityMarket: "Boston",
  categoryHints: [],
  intervalHours: 24,
  enabled: false,
  timeZone: "America/New_York",
  adapter: "tribe",
  defaultTransport: "api",
  apiEndpoint: "https://www.paulreverehouse.org/wp-json/tribe/events/v1/events",
  coverage: "api-query",
  role: "museum calendar",
  detailPattern: "/event/",
  allowedHosts: ["www.paulreverehouse.org"],
  maxDepth: 0,
  notes:
    "Publisher's public TEC calendar from the requested start date. The discovery pilot uses factual dates and venue claims with links back to the museum.",
  quality: {
    scope: "paul-revere-house-tec-start-date-v1",
    minRecords: 1,
    minCoverage: { startBoundary: 1, endBoundary: 1, textLocation: 1, city: 1 },
    maxRejectedRate: 0,
  },
  script: "scrapers/url-099.mjs",
});
configs.push({
  id: "url-100",
  url: "https://calendar.gatech.edu/taxonomy/term/12/feed",
  sourceKey: "calendar.gatech.edu",
  rateKey: "calendar.gatech.edu",
  group: "Atlanta",
  origin: "university-calendar-research",
  cityMarket: "Atlanta",
  timeZone: "America/New_York",
  categoryHints: [],
  enabled: false,
  intervalHours: 24,
  adapter: "structured",
  apiFormat: "gatech-rss",
  defaultTransport: "api",
  entrypoints: [
    { kind: "api", url: "https://calendar.gatech.edu/taxonomy/term/12/feed" },
  ],
  coverage: "api-query",
  scopeBasis:
    "all items in the published Arts and Performance RSS document, excluding events ended before the as-of date",
  role: "university category feed",
  maxDepth: 0,
  allowedHosts: ["calendar.gatech.edu"],
  quality: {
    scope: "gatech-arts-rss-v1",
    minRecords: 1,
    minCoverage: { startBoundary: 1, endBoundary: 1 },
    maxRejectedRate: 0,
  },
  script: "scrapers/url-100.mjs",
});
configs.push({
  id: "url-101",
  url: "https://calendar.du.edu/",
  sourceKey: "calendar.du.edu",
  rateKey: "calendar.du.edu",
  group: "Denver",
  origin: "university-calendar-research",
  cityMarket: "Denver",
  timeZone: "America/Denver",
  categoryHints: [],
  enabled: false,
  intervalHours: 24,
  adapter: "structured",
  defaultTransport: "api",
  apiFormat: "livewhale-window",
  apiEndpoint: "https://calendar.du.edu/live/json/v2/events",
  windowDays: 14,
  apiPageSize: 50,
  coverage: "api-query",
  scopeBasis:
    "LiveWhale listings overlapping 14 calendar days from the as-of date, consolidated to one representative per recurring series. Ambiguous all-day projections are excluded for detail review.",
  role: "university calendar",
  maxDepth: 0,
  allowedHosts: ["calendar.du.edu"],
  quality: {
    scope: "denver-livewhale-14-day-v1",
    minRecords: 1,
    minCoverage: { startBoundary: 1 },
    maxRejectedRate: 0,
  },
  script: "scrapers/url-101.mjs",
});
configs.push({
  id: "url-102",
  url: "https://events.tulane.edu/",
  sourceKey: "events.tulane.edu",
  rateKey: "events.tulane.edu",
  group: "New Orleans",
  origin: "university-calendar-research",
  cityMarket: "New Orleans",
  timeZone: "America/Chicago",
  categoryHints: [],
  enabled: false,
  intervalHours: 24,
  adapter: "structured",
  apiFormat: "tulane-drupal",
  baselineWindow: "same-as-of",
  defaultTransport: "api",
  detailTransport: "http",
  entrypoints: [{
    kind: "api",
    url: "https://events.tulane.edu/?field_smart_date_value_1%5Bmin%5D={asOf}&field_smart_date_value_1%5Bmax%5D={asOf}",
  }],
  coverage: "verified-list",
  scopeBasis: "all pages of the public Upcoming Events Drupal calendar filtered to the single requested as-of day, including campus-audience listings",
  role: "university calendar",
  maxDepth: 1,
  allowedHosts: ["events.tulane.edu"],
  defaultMaxPages: 80,
  defaultMaxRuntimeMs: 360000,
  quality: {
    scope: "tulane-drupal-day-v1",
    minRecords: 1,
    minCoverage: { startBoundary: 1 },
    maxRejectedRate: 0,
  },
  script: "scrapers/url-102.mjs",
});
// Houston publisher calendars imported from ~/git/events-houston (2026-12-11).
// Visit Houston (https://www.visithoustontexas.com/events/) is already url-043.
// Detail-following entries set detailPatternTarget: "pathname" so link
// discovery resolves relative/protocol-relative/absolute links first and tests
// detailPattern against the resolved same-host pathname (matching events-houston).
for (const entry of [
  {
    id: "url-103",
    url: "https://www.discoverygreen.com/upcoming-events/",
    sourceKey: "discoverygreen.com",
    adapter: "jsonld",
    role: "park venue calendar",
    categoryHints: ["park"],
    detailPattern: "^/event/",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): 18 upcoming events observed via JSON-LD on detail pages (/event/). Single-venue park at 1500 McKinney Street. Needs live validation and quality policy before enabling.",
  },
  {
    id: "url-104",
    url: "https://matchouston.org/calendar/list",
    sourceKey: "matchouston.org",
    adapter: "jsonld",
    role: "performing arts venue calendar",
    categoryHints: ["performing arts"],
    detailPattern: "^/events/[0-9]{4}/",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): 55 upcoming events observed via JSON-LD on detail pages (/events/YYYY/). Single-venue complex at 3400 Main Street with onsite rooms (Gallery, Matchbox 1-4) and virtual label 'Virtual Event'. Needs live validation and quality policy before enabling.",
  },
  {
    id: "url-105",
    url: "https://houstonarboretum.org/events/list/",
    sourceKey: "houstonarboretum.org",
    adapter: "jsonld",
    role: "nature center venue calendar",
    categoryHints: ["nature center"],
    detailPattern: "^/event/",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): 22 upcoming events observed via JSON-LD on detail pages (/event/). Single venue at 4501 Woodway Drive. Check whether a public TEC REST API is available during validation.",
  },
  {
    id: "url-106",
    url: "https://camh.org/event-calendar/",
    sourceKey: "camh.org",
    adapter: "jsonld",
    role: "museum venue calendar",
    categoryHints: ["museum"],
    detailPattern: "^/event/",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): 18 upcoming events observed via JSON-LD on detail pages (/event/). Single venue at 5216 Montrose Boulevard. Needs live validation and quality policy before enabling.",
  },
  {
    id: "url-107",
    url: "https://calendar.houstonlibrary.org/ical_subscribe.php?src=p&cid=15272",
    sourceKey: "calendar.houstonlibrary.org",
    adapter: "icalendar",
    apiFormat: "ics",
    entrypoints: [
      {
        url: "https://calendar.houstonlibrary.org/ical_subscribe.php?src=p&cid=15272",
        kind: "api",
        depth: 0,
      },
    ],
    discoverDetails: false,
    role: "public library iCalendar feed",
    categoryHints: ["library"],
    detailPattern: "^$",
    maxDepth: 0,
    notes:
      "Imported from events-houston research (2026-12-11): LibCal iCalendar subscription paired with url-108. Stays non-complete (partial when populated, repair_needed when empty) until qualified: add an explicit quality policy, verify feed contents/RRULE/VEVENT URL handling, and pass validate:collectors (two quality-passed runs on the frozen revision) plus matching db:deliver receipts before enabling.",
  },
  {
    id: "url-108",
    url: "https://calendar.houstonlibrary.org/calendar/events",
    sourceKey: "calendar.houstonlibrary.org",
    adapter: "discovery",
    role: "public library calendar",
    categoryHints: ["library"],
    detailPattern: "^/event/[0-9]+",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): LibCal HTML calendar. Returned no_structured_events on Dec 11; inspect LibCal public AJAX/JSON or detail pages when building the adapter.",
  },
  {
    id: "url-109",
    url: "https://www.mcgonigels.com/Shows/",
    sourceKey: "mcgonigels.com",
    adapter: "discovery",
    role: "live music venue calendar",
    categoryHints: ["live music"],
    detailPattern: "^/shows/",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): Single venue at 2425 Norfolk Street. Returned no_structured_events on Dec 11; needs inspected HTML/API adapter before enabling.",
  },
  {
    id: "url-110",
    url: "https://whiteoakmusichall.com/",
    sourceKey: "whiteoakmusichall.com",
    adapter: "discovery",
    role: "live music venue calendar",
    categoryHints: ["live music"],
    detailPattern: "^$",
    maxDepth: 0,
    notes:
      "Imported from events-houston research (2026-12-11): 12 upcoming events observed via TicketWeb (.tw-section) listing markup with ticketmaster.com date/event IDs. Single venue at 2915 North Main Street; add shared TicketWeb adapter before validation.",
  },
  {
    id: "url-111",
    url: "https://houstonsymphony.org/performance-calendar/",
    sourceKey: "houstonsymphony.org",
    adapter: "discovery",
    role: "performing arts calendar",
    categoryHints: ["performing arts"],
    detailPattern: "^/(?:tickets/concerts|concerts|event)/",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): Returned no_structured_events on Dec 11; inspect dynamic calendar/API and concert detail pages before enabling.",
  },
  {
    id: "url-112",
    url: "https://performingartshouston.org/events/",
    sourceKey: "performingartshouston.org",
    adapter: "discovery",
    role: "performing arts calendar",
    categoryHints: ["performing arts"],
    detailPattern: "^/event/",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): Returned no_structured_events on Dec 11; inspect rendered markup or feed before enabling.",
  },
  {
    id: "url-113",
    url: "https://downtownhouston.org/calendar",
    sourceKey: "downtownhouston.org",
    adapter: "discovery",
    role: "district event calendar",
    categoryHints: ["district"],
    detailPattern: "^/(?:calendar|event)/[^/]+/?$",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): Returned no_structured_events on Dec 11; inspect rendered calendar/API before enabling.",
  },
  {
    id: "url-114",
    url: "https://www.archwaygallery.com/music--dance--literary.html",
    sourceKey: "archwaygallery.com",
    adapter: "discovery",
    role: "gallery venue calendar",
    categoryHints: ["gallery"],
    detailPattern: "^$",
    maxDepth: 0,
    notes:
      "Imported from events-houston research (2026-12-11): Single venue at 2305 Dunlavy Street. Returned no_structured_events on Dec 11; needs inspected text/HTML adapter before enabling.",
  },
  {
    id: "url-115",
    url: "https://levyparkhouston.org/events-calendar/list/?ical=1",
    sourceKey: "levyparkhouston.org",
    adapter: "icalendar",
    apiFormat: "ics",
    entrypoints: [
      {
        url: "https://levyparkhouston.org/events-calendar/list/?ical=1",
        kind: "api",
        depth: 0,
      },
    ],
    discoverDetails: false,
    role: "park venue iCalendar feed",
    categoryHints: ["park"],
    detailPattern: "^$",
    maxDepth: 0,
    notes:
      "Imported from events-houston research (2026-12-11): 30 upcoming events observed via TEC iCalendar feed (?ical=1). Single venue at 3801 Eastside Street. Stays non-complete (partial when populated, repair_needed when empty) until qualified: check TEC REST API or add bounded RRULE/VEVENT URL support, add an explicit quality policy, and pass validate:collectors (two quality-passed runs on the frozen revision) plus matching db:deliver receipts before enabling.",
  },
  {
    id: "url-116",
    url: "https://memorialparkconservancy.org/visit/event-calendar/",
    sourceKey: "memorialparkconservancy.org",
    adapter: "jsonld",
    role: "park venue calendar",
    categoryHints: ["park"],
    detailPattern: "^$",
    maxDepth: 0,
    notes:
      "Imported from events-houston research (2026-12-11): 8 upcoming events observed via JSON-LD on listing page. Needs live validation and quality policy before enabling.",
  },
  {
    id: "url-117",
    url: "https://www.thehobbycenter.org/events/list/?ical=1",
    sourceKey: "thehobbycenter.org",
    adapter: "icalendar",
    apiFormat: "ics",
    entrypoints: [
      {
        url: "https://www.thehobbycenter.org/events/list/?ical=1",
        kind: "api",
        depth: 0,
      },
    ],
    discoverDetails: false,
    role: "performing arts venue iCalendar feed",
    categoryHints: ["performing arts"],
    detailPattern: "^$",
    maxDepth: 0,
    notes:
      "Imported from events-houston research (2026-12-11): 29 upcoming events observed via TEC iCalendar feed (?ical=1). Single venue at 800 Bagby Street. Stays non-complete (partial when populated, repair_needed when empty) until qualified: check TEC REST API or add bounded RRULE/VEVENT URL support, add an explicit quality policy, and pass validate:collectors (two quality-passed runs on the frozen revision) plus matching db:deliver receipts before enabling.",
  },
  {
    id: "url-118",
    url: "https://www.cmhouston.org/events",
    sourceKey: "cmhouston.org",
    adapter: "jsonld",
    role: "museum venue calendar",
    categoryHints: ["museum"],
    detailPattern:
      "^/events/(?!(?:friends-and-families-luncheon|spring-golf-classic|toddler-takeover)/?$)[^/]+/?$",
    detailPatternTarget: "pathname",
    maxDepth: 1,
    notes:
      "Imported from events-houston research (2026-12-11): 33 upcoming events observed via JSON-LD on detail pages (excluding three non-calendar fundraiser/takeover slugs). Single venue at 1500 Binz Street. Needs live validation and quality policy before enabling.",
  },
]) {
  configs.push({
    id: entry.id,
    url: entry.url,
    sourceKey: entry.sourceKey,
    rateKey: entry.sourceKey,
    group: "Houston",
    origin: "events-houston-import",
    cityMarket: "Houston",
    categoryHints: entry.categoryHints,
    intervalHours: 24,
    enabled: false,
    adapterVersion: "framework-v1",
    timeZone: "America/Chicago",
    adapter: entry.adapter,
    ...(entry.apiFormat ? { apiFormat: entry.apiFormat } : {}),
    ...(entry.entrypoints ? { entrypoints: entry.entrypoints } : {}),
    ...(entry.discoverDetails === false ? { discoverDetails: false } : {}),
    coverage: "unverified",
    detailPattern: entry.detailPattern,
    ...(entry.detailPatternTarget
      ? { detailPatternTarget: entry.detailPatternTarget }
      : {}),
    cardSelectors: [],
    readySelector: null,
    notes: entry.notes,
    role: entry.role,
    allowedHosts: entry.allowedHosts ?? [new URL(entry.url).hostname],
    maxDepth: entry.maxDepth,
    validationStatus: "needs-validation",
    script: `scrapers/${entry.id}.mjs`,
  });
}
// Entries maintained directly in sources/registry.json (ordinary parser repairs,
// validation contracts) are pinned verbatim so regeneration cannot revert them.
// Refresh with `npm run registry:pin` after editing sources/registry.json.
const pins = JSON.parse(
  await readFile("sources/registry-pins.json", "utf8").catch(() => "[]"),
);
for (const pin of pins) {
  const i = configs.findIndex((c) => c.id === pin.id);
  if (i < 0)
    throw new Error(`Pinned registry entry ${pin.id} is not generated`);
  configs[i] = pin;
}
await mkdir("scrapers", { recursive: true });
for (const c of configs)
  await writeFile(
    c.script,
    `// ${c.group}: ${c.url}\n// Strategy and selectors: sources/registry.json (${c.id}). Shared implementation: src/adapters/.\nimport { scraperMain } from '../src/cli.mjs';\nawait scraperMain('${c.id}', process.argv.slice(2));\n`,
  );
await writeFile(
  "sources/registry.json",
  JSON.stringify(configs, null, 2) + "\n",
);
console.log(
  JSON.stringify({ registered: configs.length, entrypoints: configs.length }),
);
