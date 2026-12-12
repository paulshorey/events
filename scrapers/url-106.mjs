// Houston: https://camh.org/event-calendar/
// Strategy and selectors: sources/registry.json (url-106). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-106', process.argv.slice(2));
