// New Orleans: https://events.tulane.edu/
// Strategy and selectors: sources/registry.json (url-102). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-102', process.argv.slice(2));
