// Houston: https://houstonarboretum.org/events/list/
// Strategy and selectors: sources/registry.json (url-105). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-105', process.argv.slice(2));
