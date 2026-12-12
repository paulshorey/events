// Houston: https://www.archwaygallery.com/music--dance--literary.html
// Strategy and selectors: sources/registry.json (url-114). Shared implementation: src/adapters/.
import { scraperMain } from '../src/cli.mjs';
await scraperMain('url-114', process.argv.slice(2));
