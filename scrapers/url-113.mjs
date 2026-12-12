// Houston: https://downtownhouston.org/calendar
// Strategy and selectors: sources/registry.json (url-113). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-113', process.argv.slice(2));
