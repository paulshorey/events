import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { queryResearch, devPool } from "./data.mjs";
import { localResearch } from "./local.mjs";
import { pageUrl, readPage } from "./pages.mjs";
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/research.css", ["research.css", "text/css"]],
  ["/research.js", ["research.js", "text/javascript"]],
]);
export function researchHandler({
  root = resolve(".artifacts"),
  poolFactory = devPool,
} = {}) {
  let pool;
  const query = (route, params) =>
    queryResearch((pool ??= poolFactory()), route, params);
  async function handle(url, request, response) {
    const asset = assets.get(url.pathname);
    const pageApi = url.pathname.startsWith("/api/pages/");
    if (!asset && !pageApi && !url.pathname.startsWith("/api/research/"))
      return false;
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    response.setHeader("Referrer-Policy", "no-referrer");
    try {
      let body;
      if (url.pathname === "/") {
        const api = pageUrl(url.searchParams);
        response.setHeader("Vary", "Accept");
        response.setHeader(
          "Link",
          `<${api}>; rel="alternate"; type="application/json"`,
        );
        if (request.headers.accept?.trim() === "application/json") {
          response.writeHead(303, { Location: api }).end();
          return true;
        }
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        const html = await readFile(
          new URL("./index.html", import.meta.url),
          "utf8",
        );
        body = html.replace("__PAGE_JSON__", () =>
          api.replaceAll("&", "&amp;"),
        );
      } else if (pageApi) {
        body = JSON.stringify(
          await readPage(
            url.pathname.slice("/api/pages/".length),
            url.searchParams,
            query,
            root,
          ),
        );
      } else if (asset) {
        response.setHeader("Content-Type", asset[1] + "; charset=utf-8");
        body = await readFile(new URL("./" + asset[0], import.meta.url));
      } else {
        const route = url.pathname.slice("/api/research/".length);
        const isLocal = /^(local|previews)(\/|$)/.test(route);
        body = JSON.stringify(
          isLocal
            ? await localResearch(root, route, url.searchParams)
            : await query(route, url.searchParams),
        );
      }
      response.end(request.method === "HEAD" ? undefined : body);
    } catch (error) {
      response.statusCode = error.status ?? 503;
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      const message = error.status
        ? error.message
        : "Research data unavailable";
      response.end(
        request.method === "HEAD"
          ? undefined
          : JSON.stringify({ error: message }),
      );
      if (!error.status)
        console.error("Research read failed", error.code ?? error.name);
    }
    return true;
  }
  return { handle, close: () => pool?.end() };
}
