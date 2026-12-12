// Houston: https://performingartshouston.org/events/
// Strategy and selectors: sources/registry.json (url-112). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-112', process.argv.slice(2));
