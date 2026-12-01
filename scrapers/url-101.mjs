// Denver: https://calendar.du.edu/
// Strategy and selectors: sources/registry.json (url-101). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-101', process.argv.slice(2));
