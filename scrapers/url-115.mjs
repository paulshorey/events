// Houston: https://levyparkhouston.org/events-calendar/list/?ical=1
// Strategy and selectors: sources/registry.json (url-115). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-115', process.argv.slice(2));
