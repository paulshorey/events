import test from "node:test";
import assert from "node:assert/strict";
import { parseGeorgiaTech } from "../src/adapters/gatech.mjs";
const url = "https://calendar.gatech.edu/taxonomy/term/12/feed";
const config = {
  url,
  group: "Atlanta",
  categoryHints: [],
  timeZone: "America/New_York",
  asOf: "2026-12-01",
};
const item = `<item><guid>19745 at https://calendar.gatech.edu</guid><title>Stand-Up Club</title><link>https://calendar.gatech.edu/event/showcase</link><description><![CDATA[<time datetime="2026-11-20T11:47:33-05:00">Posting date</time>
    Event time
      <time datetime="2027-04-20T22:00:00Z">Tue, 04/20/2027 - 18:00</time>
 - <time datetime="2027-04-21T01:00:00Z">Tue, 04/20/2027 - 21:00</time>
    Location
      Walter G. Ehmer Theater, Student Center
]]></description></item>`;
const rss = (body) => `<rss><channel>${body}</channel></rss>`;
test("Georgia Tech RSS distinguishes local event boundaries from publication, rejects identity and incomplete feeds", () => {
  const result = parseGeorgiaTech(rss(item), url, config),
    record = result.records[0];
  assert.equal(record.startLocal, "2027-04-20T18:00:00-04:00");
  assert.equal(record.endDate, "2027-04-20");
  assert.match(record.location.venue, /Ehmer/);
  assert.equal(
    parseGeorgiaTech(rss(item), url, { ...config, asOf: "2027-04-21" }).excluded
      .pastEvents,
    1,
  );
  for (const invalid of [
    rss(item + item),
    rss(item).slice(0, -7),
    rss(item.replace("Event time", "Unknown")),
    rss(item.replace("Tue, 04/20/2027 - 18:00", "Tue, 04/20/2027 - 19:00")),
    rss(
      item.replace(
        ' - <time datetime="2027-04-21T01:00:00Z">Tue, 04/20/2027 - 21:00</time>',
        "",
      ),
    ),
    rss(
      item.replace(
        "    Location",
        '      <time datetime="2027-04-22T22:00:00Z">Thu, 04/22/2027 - 18:00</time>\n    Location',
      ),
    ),
    rss(item.replace("/event/showcase", "/aggregator/showcase")),
    rss(
      item.replace(
        "19745 at https://calendar.gatech.edu",
        "19745 at https://example.org",
      ),
    ),
  ])
    assert.throws(() => parseGeorgiaTech(invalid, url, config));
});
