// Houston: https://whiteoakmusichall.com/
// Strategy and selectors: sources/registry.json (url-110). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-110', process.argv.slice(2));
