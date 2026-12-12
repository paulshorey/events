// Houston: https://matchouston.org/calendar/list
// Strategy and selectors: sources/registry.json (url-104). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-104', process.argv.slice(2));
