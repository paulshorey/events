// Houston: https://www.discoverygreen.com/upcoming-events/
// Strategy and selectors: sources/registry.json (url-103). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-103', process.argv.slice(2));
