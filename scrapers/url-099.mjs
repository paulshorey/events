// Boston: https://www.paulreverehouse.org/events/list/
// Strategy and selectors: sources/registry.json (url-099). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-099', process.argv.slice(2));
