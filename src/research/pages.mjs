import { registry } from "../registry.mjs";
import { badInput } from "./data.mjs";
import { pilotStatus } from "./pilot.mjs";
import { localPage } from "./local.mjs";

import { reviewPlaces, venuePage } from "./venues.mjs";

const tabs = {
  venues: "venues",
  venue: "venues",
  "venue-review": "venue-review",
  events: "events",
  source: "events",
  event: "events",
  collections: "runs",
  collection: "runs",
  sources: "sources",
  journals: "local",
  journal: "local",
  "local-run": "local",
  previews: "previews",
  preview: "previews",
};

// Map the operator's URL to one data URL. The browser reads this link from
// the document, and a JSON client can follow it through content negotiation.
export function pageUrl(params) {
  const query = new URLSearchParams(params);
  const tab = query.get("tab");
  query.delete("tab");
  let name;
  switch (tab) {
    case "venues":
      name = query.has("venue") ? "venue" : "venues";
      break;
    case "venue-review":
      name = "venue-review";
      break;
    case "runs":
      name = query.has("run") ? "collection" : "collections";
      break;
    case "sources":
      name = "sources";
      break;
    case "local":
      name = query.has("run")
        ? "local-run"
        : query.get("journal")
          ? "journal"
          : "journals";
      break;
    case "previews":
      name = query.get("report") ? "preview" : "previews";
      break;
    default:
      name = query.has("event")
        ? "event"
        : query.get("source")
          ? "source"
          : "events";
  }
  return "/api/pages/" + name + (query.size ? "?" + query : "");
}

function required(params, key) {
  const value = params.get(key);
  if (!value) throw badInput();
  return encodeURIComponent(value);
}

function replayCommand(root, id, pageId) {
  if (
    !/^\.artifacts\/[\w/-]+$/.test(root) ||
    root.split("/").includes("..") ||
    !/^[0-9a-f-]{36}$/i.test(id)
  )
    return null;
  const page = Number.isSafeInteger(pageId) ? " " + pageId : "";
  return (
    "npm run framework -- replay " +
    id +
    page +
    " --root " +
    root +
    " --config-mode frozen"
  );
}

function runPage(data) {
  const { run, pages } = data;
  return {
    ...data,
    run: { ...run, replay: replayCommand(run.journal, run.id) },
    pages: {
      ...pages,
      rows: pages.rows.map((p) => ({
        ...p,
        replay: replayCommand(run.journal, run.id, p.page_id),
      })),
    },
  };
}

function eventPage({ event, history, prior }) {
  const rows = history.rows.map((r, i) => {
    const older = history.rows[i + 1]?.facts ?? prior;
    const changes = older
      ? [...new Set([...Object.keys(older), ...Object.keys(r.facts)])]
          .filter(
            (field) =>
              JSON.stringify(older[field]) !== JSON.stringify(r.facts[field]),
          )
          .map((field) => ({
            field,
            before: older[field] ?? null,
            after: r.facts[field] ?? null,
          }))
      : null;
    return { ...r, changes };
  });
  return { event, history: { ...history, rows } };
}

function dashboardUrl(view, params) {
  const query = new URLSearchParams(params);
  query.delete("tab");
  if (tabs[view] !== "events") query.set("tab", tabs[view]);
  return query.size ? "/?" + query : "/";
}

function pagination(view, params, data) {
  const links = {};
  function href(updates) {
    const query = new URLSearchParams(params);
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) query.delete(key);
      else query.set(key, value);
    }
    return dashboardUrl(view, query);
  }
  if (view === "events" || view === "source") {
    if (params.has("after")) links.newest = href({ after: null, key: null });
    if (data.more) {
      const last = data.rows.at(-1);
      links.next = href({ after: last.first_seen, key: last.id });
    }
  } else {
    const list = data.history ?? data.pages ?? data.runs ?? data;
    if (typeof list.more === "boolean") {
      const offset = Number(params.get("offset") || 0);
      if (offset) links.previous = href({ offset: Math.max(0, offset - 40) });
      if (list.more)
        links.next = href({
          offset: offset + (list.rows ?? list.events).length,
        });
    }
  }
  return links;
}
export async function readPage(view, params, query, root, db) {
  let data;
  switch (view) {
    case "venues":
    case "venue":
      data = await venuePage(db(), view, params);
      break;
    case "venue-review":
      data = await reviewPlaces(db(), params);
      break;
    case "source":
    case "events":
    case "collections": {
      if (view === "source") required(params, "source");
      const all = params.get("all") !== "0";
      const filters = new URLSearchParams(params);
      if (view === "collections") filters.set("all", all ? "1" : "0");
      const listing = async () => {
        try {
          return await query(
            view === "collections" ? "runs" : "events",
            filters,
          );
        } catch (e) {
          if (view !== "collections" || e.status) throw e;
          return {
            rows: [],
            more: false,
            sectionError: {
              status: 503,
              message: "Delivered runs unavailable",
            },
          };
        }
      };
      const [list, registered, pilot] = await Promise.all([
        listing(),
        registry(),
        view === "collections" ? pilotStatus(root, db) : null,
      ]);
      data = {
        ...list,
        ...(pilot ? { pilot } : {}),
        filters: {
          source: params.get("source") || null,
          ...(view === "collections"
            ? { all }
            : {
                q: params.get("q") ?? "",
                recent: params.get("recent") === "1",
              }),
        },
        sources: registered.map((s) => ({ id: s.id, publisher: s.sourceKey })),
      };
      break;
    }
    case "event":
      data = eventPage(
        await query("events/" + required(params, "event"), params),
      );
      break;
    case "collection":
      data = runPage(await query("runs/" + required(params, "run"), params));
      break;
    case "sources":
      data = { sources: await query("sources", params) };
      break;
    case "local-run":
      required(params, "journal");
      required(params, "run");
      data = runPage(await localPage(root, view, params));
      break;
    case "journal":
      required(params, "journal");
      data = await localPage(root, view, params);
      break;
    case "preview":
      required(params, "report");
      data = await localPage(root, view, params);
      break;
    case "journals":
    case "previews":
      data = await localPage(root, view, params);
      break;
    default:
      throw Object.assign(new Error("Page not found"), { status: 404 });
  }
  return {
    view,
    dashboardUrl: dashboardUrl(view, params),
    ...data,
    pagination: pagination(view, params, data),
  };
}
