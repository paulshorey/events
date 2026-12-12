// Houston: https://memorialparkconservancy.org/visit/event-calendar/
// Strategy and selectors: sources/registry.json (url-116). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-116', process.argv.slice(2));
