// Atlanta: https://calendar.gatech.edu/taxonomy/term/12/feed
// Strategy and selectors: sources/registry.json (url-100). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-100', process.argv.slice(2));
