const params = new URLSearchParams(location.search);
const views = {
  events: "Events",
  runs: "Collection runs",
  sources: "Sources",
  local: "Local journals",
  previews: "Manual previews",
};
const tab = Object.hasOwn(views, params.get("tab"))
  ? params.get("tab")
  : "events";
const $ = (s) => document.querySelector(s),
  output = $("#output"),
  filters = $("#filters");
function el(tag, ...children) {
  const n = document.createElement(tag);
  for (const child of children.flat())
    if (child !== null && child !== undefined)
      n.append(child instanceof Node ? child : String(child));
  return n;
}
function link(label, values) {
  const a = el("a", label);
  a.href = "?" + new URLSearchParams(values);
  return a;
}
function replace(values) {
  const p = Object.fromEntries(params);
  for (const [k, v] of Object.entries(values)) {
    if (v == null) delete p[k];
    else p[k] = v;
  }
  return p;
}
const runLink = (r, label) => link(label ?? r.id, { tab: "runs", run: r.id });
const time = (v) =>
  v == null
    ? "—"
    : new Date(v).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
const val = (v) =>
  v == null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);
function details(title, ...nodes) {
  return el("details", el("summary", title), ...nodes);
}
function pairs(items) {
  return el(
    "dl",
    Object.entries(items).flatMap(([k, v]) => [
      el("dt", k),
      el("dd", v instanceof Node ? v : val(v)),
    ]),
  );
}
function table(headers, rows) {
  const wrap = el("div");
  wrap.className = "table";
  wrap.append(
    el(
      "table",
      el(
        "thead",
        el(
          "tr",
          headers.map((h) => el("th", h)),
        ),
      ),
      el("tbody", rows),
    ),
  );
  return wrap;
}
const tr = (...cells) =>
  el(
    "tr",
    cells.map((c) => el("td", c ?? "—")),
  );
const title = (heading, info) => {
  $("h1").textContent = heading;
  $("#intro").textContent = info;
};
async function get(route, query = {}) {
  const response = await fetch(
    "/api/research/" + route + "?" + new URLSearchParams(query),
  );
  if (!response.ok) throw new Error((await response.json()).error);
  return response.json();
}
function pager(more, extra = {}) {
  const offset = Number(params.get("offset") || 0),
    bar = el("div");
  bar.className = "paging";
  if (offset)
    bar.append(
      link("← Previous", replace({ offset: Math.max(0, offset - 40) })),
    );
  if (more)
    bar.append(link("Next 40 →", replace({ offset: offset + 40, ...extra })));
  output.append(bar);
}
function select(label, name, choices, current) {
  const s = el("select");
  s.name = name;
  for (const [v, text] of choices) {
    const o = el("option", text);
    o.value = v;
    s.append(o);
  }
  s.value = current ?? "";
  return el("label", label, s);
}
function form(...fields) {
  const f = el("form"),
    hidden = el("input");
  hidden.type = "hidden";
  hidden.name = "tab";
  hidden.value = tab;
  f.append(hidden, ...fields, el("button", "Apply"));
  filters.append(f);
}
async function scopeSelect() {
  const sources = await get("sources");
  return select(
    "Source",
    "source",
    [
      ["", "All registered sources"],
      ...sources.map((s) => [s.id, s.id + " · " + s.publisher]),
    ],
    params.get("source"),
  );
}
async function eventList() {
  title(
    "Event records",
    "Publisher records from delivered runs, ordered by first ingestion. Select an event to compare its observations.",
  );
  const q = el("input");
  q.name = "q";
  q.type = "search";
  q.value = params.get("q") ?? "";
  const [scope, data] = await Promise.all([
    scopeSelect(),
    get("events", params),
  ]);
  form(
    el("label", "Title contains", q),
    scope,
    select(
      "First ingested",
      "recent",
      [
        ["", "Any time"],
        ["1", "Last 24 hours"],
      ],
      params.get("recent"),
    ),
  );
  if (!data.rows.length) {
    output.append(el("p", "No records match these filters."));
    return;
  }
  output.append(
    table(
      ["Event", "Source", "Event date", "Venue", "First ingested"],
      data.rows.map((r) => {
        const name = el(
          "span",
          link(r.title || "Untitled record", { tab, event: r.id }),
        );
        if (r.recent) {
          const badge = el("span", "New · 24h");
          badge.className = "badge";
          name.append(badge);
        }
        const row = tr(
          name,
          r.publisher + " · " + r.collection_id,
          r.event_date,
          r.venue,
          time(r.first_seen),
        );
        if (r.recent) row.className = "recent";
        return row;
      }),
    ),
  );
  const last = data.rows.at(-1);
  if (params.has("after"))
    output.append(link("Back to newest", replace({ after: null, key: null })));
  if (data.more)
    output.append(
      el(
        "p",
        link("Next 40 →", replace({ after: last.first_seen, key: last.id })),
      ),
    );
}
async function eventHistory() {
  const {
    event: e,
    history,
    prior,
  } = await get("events/" + encodeURIComponent(params.get("event")), params);
  title(e.title || "Untitled record", e.publisher + " · " + e.collection_id);
  output.append(
    pairs({
      "First ingested": time(e.first_ingested_at),
      "Publisher record": e.record_key,
    }),
  );
  output.append(el("h2", "Observation history"));
  history.rows.forEach((r, i) => {
    const older = history.rows[i + 1]?.facts ?? (history.more ? prior : null);
    const fields = older
      ? Array.from(
          new Set([...Object.keys(older), ...Object.keys(r.facts)]),
        ).filter((k) => JSON.stringify(older[k]) !== JSON.stringify(r.facts[k]))
      : [];
    const summary =
      time(r.created_at) +
      " · " +
      (older
        ? fields.length
          ? fields.length + " changed fields"
          : "Same displayed facts"
        : "First observation");
    const entry = details(
      summary,
      runLink(r, "Open collection run"),
      pairs(r.facts),
    );
    if (fields.length)
      entry.append(
        table(
          ["Field", "Earlier", "This observation"],
          fields.map((k) => tr(k, val(older[k]), val(r.facts[k]))),
        ),
      );
    entry.open = i === 0;
    output.append(entry);
  });
  pager(history.more);
}
async function runs() {
  title(
    "Collection runs",
    "Inspect a stopped or partial run, including its attempts, rejected candidates and saved evidence.",
  );
  const [scope, result] = await Promise.all([
    scopeSelect(),
    get("runs", params),
  ]);
  form(
    scope,
    select(
      "Outcome",
      "all",
      [
        ["", "Incomplete runs"],
        ["1", "All outcomes"],
      ],
      params.get("all"),
    ),
  );
  if (!result.rows.length) output.append(el("p", "No matching runs."));
  else
    output.append(
      table(
        ["Source", "Outcome", "Reason", "Records observed", "Run updated"],
        result.rows.map((r) =>
          tr(
            runLink(r, r.collection_id),
            r.status + (r.probe === "true" ? " · probe" : ""),
            r.reason,
            r.observations,
            time(r.updated),
          ),
        ),
      ),
    );
  pager(result.more);
}
function replay(root, id, pageId) {
  // This text is copied into a shell by an operator. Only simple repo-local
  // journal paths and UUIDs can form an executable example.
  if (
    !/^\.artifacts\/[\w/-]+$/.test(root) ||
    root.split("/").includes("..") ||
    !/^[0-9a-f-]{36}$/i.test(id)
  )
    return null;
  return el(
    "pre",
    "npm run framework -- replay " +
      id +
      (Number.isSafeInteger(pageId) ? " " + pageId : "") +
      " --root " +
      root +
      " --config-mode frozen",
  );
}
async function inspectRun() {
  const id = params.get("run"),
    local = tab === "local";
  const {
    run: r,
    attempts,
    pages,
  } = await get(
    local
      ? "local/" +
          encodeURIComponent(params.get("journal")) +
          "/" +
          encodeURIComponent(id)
      : "runs/" + encodeURIComponent(id),
    params,
  );
  title("Run details", r.collection_id + " · " + r.id);
  output.append(
    pairs({
      Outcome: r.status,
      Reason: r.code ?? r.reason,
      Message: r.message,
      "Run issues": r.issue_codes?.join(", "),
      Quality: r.quality,
      "Observed records": r.observations,
      "Saved listing records": r.saved_listings,
      Requests: r.requests,
      Started: time(r.created_at),
      "Last updated": time(r.journal_updated_at),
      ...(local
        ? {}
        : {
            "First delivery": time(r.first_delivered_at),
            Receipts: r.receipts,
          }),
      "Parser revision": r.config_revision,
      Build: r.build_id,
      Journal: r.journal,
      ...(r.capture_hash ? { "Run error capture": r.capture_hash } : {}),
    }),
  );
  if (attempts.length)
    output.append(
      el("h2", "Attempts"),
      table(
        ["Attempt", "Started", "Finished", "Outcome"],
        attempts.map((a) =>
          tr(
            a.number,
            time(a.started_at),
            time(a.finished_at),
            a.outcome ?? a.error,
          ),
        ),
      ),
    );
  output.append(el("h2", "Page failures and extraction issues"));
  if (!pages.rows.length)
    output.append(
      el(
        "p",
        "No page-level failure or rejection was recorded for this run. Check its stop reason and run issues above.",
      ),
    );
  for (const p of pages.rows) {
    const archived = (value) =>
      value == null ? "Unknown" : value ? "Yes" : "Metadata only";
    const entry = details(
      "Page " + p.page_id + " · " + p.kind + " · " + (p.code ?? p.state),
      pairs({
        URL: p.url,
        Tries: p.tries,
        Error: p.message,
        "Rejected candidates": p.rejected,
        "Page capture": p.content_hash,
        "Error capture": p.error_capture_hash,
        ...(!local && p.content_hash
          ? { "Page bytes in PostgreSQL": archived(p.page_archived) }
          : {}),
        ...(!local && p.error_capture_hash
          ? { "Error bytes in PostgreSQL": archived(p.error_archived) }
          : {}),
      }),
    );
    for (const issue of Array.isArray(p.issues)
      ? p.issues.filter((item) => item && typeof item === "object")
      : [])
      entry.append(
        el("h3", issue.code ?? "Parser issue"),
        pairs(
          Object.fromEntries(
            Object.entries(issue).filter(([k]) => k !== "code"),
          ),
        ),
      );
    const command = replay(r.journal, r.id, p.page_id);
    if (command) entry.append(command);
    entry.open = pages.rows.length === 1;
    output.append(entry);
  }
  pager(pages.more);
  const cmd = replay(r.journal, r.id);
  if (cmd)
    output.append(
      el("h2", "Replay saved inputs"),
      el(
        "p",
        "From the project checkout that holds this journal and its captures, run the frozen parser configuration against the saved pages.",
      ),
      cmd,
    );
}
async function sources() {
  title(
    "Source coverage",
    "Every registered collection and its latest delivered run.",
  );
  const rows = await get("sources");
  output.append(
    table(
      [
        "Collection",
        "Publisher",
        "Market or group",
        "Latest delivery outcome",
        "Reason",
      ],
      rows.map((s) =>
        tr(
          link(s.id, { tab: "events", source: s.id }),
          s.publisher,
          s.group,
          s.latest ? runLink(s.latest, s.latest.status) : "No delivered run",
          s.latest?.reason,
        ),
      ),
    ),
  );
}
async function local() {
  title(
    "Local journals",
    "Delivery failures are recorded beside the crawler journal. These records are available during a database outage.",
  );
  const data = await get("local");
  if (data.warnings.length)
    output.append(
      el("p", "Could not inspect these outboxes: " + data.warnings.join(", ")),
    );
  output.append(el("h2", "Recorded delivery failures"));
  if (data.failures.length)
    output.append(
      table(
        ["Stage", "Journal", "Run", "Error", "Last attempt"],
        data.failures.map((r) =>
          tr(
            r.stage,
            r.journal,
            r.run_id
              ? link(r.run_id, { tab, journal: r.key, run: r.run_id })
              : "Before run selection",
            r.detail ? details(r.error, pairs(r.detail)) : r.error,
            time(r.updated),
          ),
        ),
      ),
    );
  else
    output.append(
      el(
        "p",
        "No unresolved delivery failures in the readable development outboxes.",
      ),
    );
  const key = params.get("journal");
  form(
    select(
      "Inspect a local journal",
      "journal",
      [["", "Select a journal"], ...data.journals.map((j) => [j.key, j.label])],
      key,
    ),
  );
  if (key) {
    const r = await get("local/" + encodeURIComponent(key), params);
    output.append(
      el("h2", "Journal runs"),
      table(
        ["Source", "Outcome", "Reason", "Updated"],
        r.rows.map((x) =>
          tr(
            link(x.collection_id, { tab, journal: key, run: x.id }),
            x.status,
            x.code ?? x.reason,
            time(x.updated),
          ),
        ),
      ),
    );
    pager(r.more);
  }
}
async function previews() {
  title(
    "Manual previews",
    "Compare a foreground collection with its previous verified run and the delivered development baseline.",
  );
  const list = await get("previews"),
    key = params.get("report") || list[0];
  if (!key) {
    output.append(
      el(
        "p",
        "No saved preview. Run npm run preview:refresh from the primary checkout.",
      ),
    );
    return;
  }
  form(
    select(
      "Saved preview",
      "report",
      list.map((k) => [k, k]),
      key,
    ),
  );
  const report = await get("previews/" + encodeURIComponent(key));
  if (report.dev_error)
    output.append(el("p", "Development comparison unavailable."));
  for (const s of report.sources) {
    output.append(
      el("h2", s.source + " · " + s.status),
      el("p", (s.count ?? "Unknown") + " verified records"),
    );
    if (s.reason || s.error) output.append(el("p", s.reason ?? s.error));
    if (s.run)
      output.append(
        link("Inspect preview run", {
          tab: "local",
          journal: report.journal,
          run: s.run,
        }),
      );
    for (const [name, label] of [
      ["previous", "Previous manual run"],
      ["development", "Delivered baseline"],
    ]) {
      const c = s[name];
      if (!c) continue;
      const section = details(label + " · " + c.state);
      if (c.state === "compared") {
        section.append(el("p", c.unchanged + " unchanged"));
        for (const kind of ["added", "changed", "absent", "expired"]) {
          section.append(
            details(
              c[kind].length + " " + kind,
              ...c[kind].map((row) =>
                el(
                  "div",
                  el("strong", row.title ?? row.id),
                  pairs(row.fields ?? row),
                ),
              ),
            ),
          );
        }
      }
      output.append(section);
    }
    if (s.baseline_records?.length)
      output.append(
        details(
          "Baseline records",
          ...s.baseline_records.map((r) => el("p", r.title ?? r.id)),
        ),
      );
  }
}
for (const [key, label] of Object.entries(views)) {
  const a = link(label, { tab: key });
  if (tab === key) a.setAttribute("aria-current", "page");
  $("nav").append(a);
}
output.textContent = "Loading…";
try {
  output.textContent = "";
  if (tab === "events")
    await (params.has("event") ? eventHistory() : eventList());
  if (tab === "runs") await (params.has("run") ? inspectRun() : runs());
  if (tab === "sources") await sources();
  if (tab === "local") await (params.has("run") ? inspectRun() : local());
  if (tab === "previews") await previews();
} catch (error) {
  const note = el(
    "p",
    error.message + ". ",
    link("Retry", Object.fromEntries(params)),
  );
  note.className = "notice";
  output.append(note);
}
