// Houston: https://www.thehobbycenter.org/events/list/?ical=1
// Strategy and selectors: sources/registry.json (url-117). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-117', process.argv.slice(2));
