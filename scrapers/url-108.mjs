// Houston: https://calendar.houstonlibrary.org/calendar/events
// Strategy and selectors: sources/registry.json (url-108). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-108', process.argv.slice(2));
