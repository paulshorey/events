// Houston: https://houstonsymphony.org/performance-calendar/
// Strategy and selectors: sources/registry.json (url-111). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-111', process.argv.slice(2));
