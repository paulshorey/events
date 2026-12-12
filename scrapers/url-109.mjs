// Houston: https://www.mcgonigels.com/Shows/
// Strategy and selectors: sources/registry.json (url-109). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-109', process.argv.slice(2));
