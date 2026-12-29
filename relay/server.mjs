// Small playback relay for adblocktape.wiki (Streamtape) embeds.
//
// Streamtape locks the CDN file to the IP address that loaded the embed page.
// A Cloudflare Worker loads the embed page and the file from different
// Cloudflare addresses, so the CDN refuses the file. This relay runs on one
// server with one fixed IP: it loads the embed page, reads the get_video link,
// follows the 302 to the tapecontent CDN file and streams the bytes back.
//
// Env:
//   RELAY_SECRET  required. Requests must send it in the x-relay-key header.
//   PORT          listen port (default 8080).
//   HOST          listen address (default 127.0.0.1, put a TLS proxy in front).

import http from "node:http";
import { Readable } from "node:stream";
import { timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "127.0.0.1";
const SECRET = process.env.RELAY_SECRET || "";
const SITE = "https://bestbondagevideos.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TAPE_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:adblocktape\.wiki|streamtape\.[a-z]+)$/i;
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const RESOLVE_TIMEOUT_MS = 25000;
const cache = new Map();

function normalizeEmbedUrl(embedUrl) {
  const parsed = new URL(embedUrl);
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  parsed.hash = "";
  return parsed.href;
}

// Evaluate the simple JS string expressions the Streamtape embed uses to hide
// its get_video link, for example:
// '//adblocktape.wiki/get_video?id' + ('xyza=CODE&...').substring(4)
function evalJsStringConcat(expression) {
  let out = "";
  for (const rawTerm of String(expression).split("+")) {
    const term = rawTerm.trim();
    const match = term.match(
      /^\(?\s*(["'])([\s\S]*?)\1\s*\)?((?:\.(?:substring|substr)\(\s*\d+\s*(?:,\s*\d+\s*)?\))*)$/
    );
    if (!match) continue;
    let value = match[2];
    for (const call of match[3].matchAll(
      /\.(?:substring|substr)\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/g
    )) {
      const from = Number(call[1]);
      value =
        call[2] !== undefined
          ? value.substring(from, Number(call[2]))
          : value.substring(from);
    }
    out += value;
  }
  return out;
}

function extractStreamtapeLink(html) {
  let link = "";
  const re = /getElementById\(\s*["']botlink["']\s*\)\.innerHTML\s*=\s*([^;]+);/g;
  let match;
  while ((match = re.exec(html))) {
    const value = evalJsStringConcat(match[1]).trim();
    if (value) link = value;
  }
  if (!link) {
    const staticMatch = html.match(/id=["']botlink["'][^>]*>([^<]*)</i);
    if (staticMatch) link = staticMatch[1].trim();
  }
  if (!link) return "";
  if (link.startsWith("//")) link = "https:" + link;
  else if (link.startsWith("/")) link = "https://adblocktape.wiki" + link;
  if (!/^https?:\/\//i.test(link)) return "";
  if (!/[?&]stream=1(?:&|$)/.test(link)) {
    link += (link.includes("?") ? "&" : "?") + "stream=1";
  }
  return link;
}

async function openFromCdn(cdn, referer, range) {
  const headers = { "User-Agent": UA, Accept: "*/*", Referer: referer };
  if (range) headers.Range = range;
  let up;
  try {
    up = await fetch(cdn, { headers, redirect: "follow" });
  } catch {
    return null;
  }
  if (up.ok || up.status === 206) return up;
  try {
    await up.body?.cancel();
  } catch {
    // ignore
  }
  return null;
}

async function resolveTape(embedUrl, range) {
  const embed = normalizeEmbedUrl(embedUrl);
  for (let attempt = 0; attempt < 2; attempt++) {
    const hit = cache.get(embed);
    if (hit && hit.expires > Date.now()) {
      const up = await openFromCdn(hit.cdn, hit.referer, range);
      if (up) {
        hit.expires = Date.now() + CACHE_MS;
        return { upstream: up };
      }
      cache.delete(embed);
    }

    let page;
    try {
      page = await fetch(embed, {
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          Referer: `${SITE}/`,
        },
        redirect: "follow",
        signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
      });
    } catch {
      return { status: 502, error: "embed fetch failed" };
    }
    if (!page.ok) {
      try {
        await page.body?.cancel();
      } catch {
        // ignore
      }
      return { status: 502, error: `embed page ${page.status}` };
    }
    const html = await page.text();
    const link = extractStreamtapeLink(html);
    if (!link) return { status: 502, error: "embed link not found" };

    let referer = `${SITE}/`;
    try {
      referer = new URL(page.url || embed).origin + "/";
    } catch {
      // keep site referer
    }

    let gate;
    try {
      const headers = {
        "User-Agent": UA,
        Accept: "*/*",
        Referer: referer,
      };
      if (range) headers.Range = range;
      gate = await fetch(link, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
      });
    } catch {
      return { status: 502, error: "get_video fetch failed" };
    }

    if (gate.status >= 300 && gate.status < 400) {
      const location = gate.headers.get("location");
      try {
        await gate.body?.cancel();
      } catch {
        // ignore
      }
      if (!location) return { status: 502, error: "redirect without address" };
      let cdn;
      try {
        cdn = new URL(location, link).href;
      } catch {
        return { status: 502, error: "bad redirect address" };
      }
      if (!/^https?:\/\//i.test(cdn)) {
        return { status: 502, error: "bad redirect address" };
      }
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(embed, { cdn, referer, expires: Date.now() + CACHE_MS });
      const up = await openFromCdn(cdn, referer, range);
      if (up) return { upstream: up };
      cache.delete(embed);
      continue;
    }

    if (gate.ok || gate.status === 206) {
      const cdn = gate.url || link;
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(embed, { cdn, referer, expires: Date.now() + CACHE_MS });
      return { upstream: gate };
    }

    try {
      await gate.body?.cancel();
    } catch {
      // ignore
    }
    return { status: 502, error: `get_video answered ${gate.status}` };
  }
  return { status: 502, error: "cdn refused the file" };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
    "cache-control": "no-store",
  });
  res.end(body);
}

function keyOk(value) {
  if (!SECRET) return false;
  const given = Buffer.from(String(value || ""));
  const wanted = Buffer.from(SECRET);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", "http://relay.local");
  } catch {
    sendJson(res, 400, { error: "bad request" });
    return;
  }

  if (url.pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (url.pathname !== "/tape") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  if (!keyOk(req.headers["x-relay-key"])) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }

  const embedParam = url.searchParams.get("embed") || "";
  let parsed;
  try {
    parsed = new URL(embedParam);
  } catch {
    sendJson(res, 400, { error: "bad embed url" });
    return;
  }
  if (parsed.protocol !== "https:" || !TAPE_HOST_RE.test(parsed.hostname)) {
    sendJson(res, 400, { error: "host not allowed" });
    return;
  }

  const range = req.headers.range ? String(req.headers.range) : undefined;
  let result;
  try {
    result = await resolveTape(embedParam, range);
  } catch {
    sendJson(res, 502, { error: "relay fetch failed" });
    return;
  }
  if (!result || !result.upstream) {
    sendJson(res, (result && result.status) || 502, {
      error: (result && result.error) || "stream unavailable",
    });
    return;
  }

  const up = result.upstream;
  const headers = {
    "content-type": up.headers.get("content-type") || "video/mp4",
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  };
  for (const name of [
    "content-length",
    "content-range",
    "last-modified",
    "etag",
  ]) {
    const value = up.headers.get(name);
    if (value) headers[name] = value;
  }
  res.writeHead(up.status, headers);

  if (req.method === "HEAD" || !up.body) {
    try {
      await up.body?.cancel();
    } catch {
      // ignore
    }
    res.end();
    return;
  }

  const body = Readable.fromWeb(up.body);
  body.on("error", () => {
    try {
      res.destroy();
    } catch {
      // ignore
    }
  });
  res.on("close", () => {
    try {
      body.destroy();
    } catch {
      // ignore
    }
  });
  body.pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`relay listening on ${HOST}:${PORT}`);
});
