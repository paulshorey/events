// Houston: https://www.cmhouston.org/events
// Strategy and selectors: sources/registry.json (url-118). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-118', process.argv.slice(2));
