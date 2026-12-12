// Houston: https://calendar.houstonlibrary.org/ical_subscribe.php?src=p&cid=15272
// Strategy and selectors: sources/registry.json (url-107). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-107', process.argv.slice(2));
