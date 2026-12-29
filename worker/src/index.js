// BestBondageVideos addon for Nuvio (Stremio addon protocol).
// Catalog + meta data comes from the JSON files the GitHub Actions scraper
// commits under data/. Streams are resolved live, for the clicked title only.
//
// bestbondagevideos.com is WordPress (WP-Script theme). A video page embeds
// either voe.sx (https://voe.sx/e/<code>) or adblocktape.wiki, a Streamtape
// clone (https://adblocktape.wiki/e/<code>).
//
// voe.sx answers with a small JS redirect page to a rotating domain; the final
// page holds an encoded JSON payload (<script type="application/json">["..."]
// </script>). This Worker decodes that payload (no JS execution), reads the
// direct MP4 address and proxies the bytes for the player through `/play/...`.
//
// The adblocktape.wiki embed page sets its get_video link through a small
// string expression. This Worker reads that link (no JS execution), follows
// the 302 to the tapecontent CDN file and proxies the bytes the same way.
//
// Both sites tie the file link to the IP address that loaded the embed page.
// The Worker resolves the page itself for every playback. Cloudflare uses a
// different outbound IP for each new connection, and the CDN accepts the file
// only when it matches, so handlePlay tries fresh resolves until the CDN
// accepts the file fetch.

import { connect } from "cloudflare:sockets";

const SITE = "https://bestbondagevideos.com";
const SITE_NAME = "BestBondageVideos";

const PAGE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const PAGE_HEADERS = {
  "User-Agent": PAGE_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const DATA_CACHE_MS = 120000; // in-isolate cache for data/*.json
const MAX_ITEMS_PER_RESPONSE = 200;
const SEARCH_PAGE_SIZE = 60;
const ID_RE = /^bv-video-\d+$/;
const CATALOG_ID_RE = /^bv-[a-z0-9-]+$/;
const SEARCH_CATALOG_RE = /^([a-z0-9]+)-search$/;
const ID_PARTS_RE = /^([a-z0-9]+)-video-(\d+)$/;
const SEARCH_KEY_LEN = 2;
// How long a saved quality list stays valid in the GitHub stream cache.
const STREAM_CACHE_TTL_S = 12 * 3600;
// In-memory caches inside one Worker isolate (per Cloudflare location).
const VOE_CACHE_MS = 2 * 60 * 1000; // video id -> voe file list (IP-bound URLs)
const CACHE_MAX = 60;
// How many fresh resolves one playback may try (see handlePlay).
const PLAY_TRIES = 12;
// A media address that just worked stays valid for a short time. Trying it
// first makes seeks and repeat Range requests fast.
const MEDIA_CACHE_MS = 5 * 60 * 1000;
const MEDIA_CACHE_MAX = 40;
// Must stay the same as STOP_WORDS in scraper/scrape.py.
const STOP_WORDS = new Set(
  (
    "the a an and or of in on at to for with from by as is are was were be been " +
    "being it its this that these those he she his her him they them their we our " +
    "you your i me my not no but so if then than too very just can will do does " +
    "did have has had what when where who how all any out up down off over under into"
  ).split(" ")
);

// Used for the manifest when GitHub raw is unreachable, so the addon still loads.
const FALLBACK_CATALOGS = [
  ["bv-home", "Home"],
  ["bv-tag-anal-hook", "Anal Hook"],
  ["bv-tag-armbinder", "Armbinder"],
  ["bv-tag-asian", "Asian"],
  ["bv-tag-ball-gag", "Ball Gag"],
  ["bv-tag-ball-tie", "Ball Tie"],
  ["bv-tag-belts", "Belts"],
  ["bv-tag-big-tits", "Big Tits"],
  ["bv-tag-bit-gag", "Bit Gag"],
  ["bv-tag-blindfold", "Blindfold"],
  ["bv-tag-blond", "Blond"],
  ["bv-tag-blowjob", "Blowjob"],
  ["bv-tag-bondage", "Bondage"],
  ["bv-tag-brunette", "Brunette"],
  ["bv-tag-cage", "Cage"],
  ["bv-tag-chains", "Chains"],
  ["bv-tag-chair-tied", "Chair Tied"],
  ["bv-tag-chicken-wing-tie", "Chicken Wing Tie"],
  ["bv-tag-cleave-gag", "Cleave Gag"],
  ["bv-tag-collar", "Collar"],
  ["bv-tag-cosplay", "Cosplay"],
  ["bv-tag-dark-hair", "Dark Hair"],
  ["bv-tag-dental-gag", "Dental Gag"],
  ["bv-tag-device-bondage", "Device Bondage"],
  ["bv-tag-dungeon", "Dungeon"],
  ["bv-tag-ebony", "Ebony"],
  ["bv-tag-extreme", "Extreme"],
  ["bv-tag-feet", "Feet"],
  ["bv-tag-foot-gagged", "Foot gagged"],
  ["bv-tag-foot-worship", "Foot Worship"],
  ["bv-tag-forced-orgasm", "Forced Orgasm"],
  ["bv-tag-frogtie", "Frogtie"],
  ["bv-tag-fucked", "Fucked"],
  ["bv-tag-gagged", "Gagged"],
  ["bv-tag-handcuffs", "Handcuffs"],
  ["bv-tag-harness-gag", "Harness Gag"],
  ["bv-tag-hd-porn", "HD porn"],
  ["bv-tag-hogtie", "Hogtie"],
  ["bv-tag-hood", "Hood"],
  ["bv-tag-humiliation", "Humiliation"],
  ["bv-tag-kidnapping", "Kidnapping"],
  ["bv-tag-latex", "Latex"],
  ["bv-tag-latina", "Latina"],
  ["bv-tag-leather", "Leather"],
  ["bv-tag-lezdom", "Lezdom"],
  ["bv-tag-maid", "Maid"],
  ["bv-tag-maledom", "Maledom"],
  ["bv-tag-mask", "Mask"],
  ["bv-tag-metal", "Metal"],
  ["bv-tag-milf", "MILF"],
  ["bv-tag-mummified", "Mummified"],
  ["bv-tag-muscular", "Muscular"],
  ["bv-tag-muzzle-gag", "Muzzle Gag"],
  ["bv-tag-nose-hook", "Nose Hook"],
  ["bv-tag-nude", "Nude"],
  ["bv-tag-outdoors", "Outdoors"],
  ["bv-tag-panel-gag", "Panel gag"],
  ["bv-tag-penis-gag", "Penis Gag"],
  ["bv-tag-petite", "Petite"],
  ["bv-tag-pump-gag", "Pump Gag"],
  ["bv-tag-redhead", "Redhead"],
  ["bv-tag-reverse-prayer", "Reverse Prayer"],
  ["bv-tag-ring-gag", "Ring Gag"],
  ["bv-tag-rope", "Rope"],
  ["bv-tag-rope-gag", "Rope Gag"],
  ["bv-tag-russian", "Russian"],
  ["bv-tag-self-bondage", "Self-Bondage"],
  ["bv-tag-slave", "Slave"],
  ["bv-tag-spider-gag", "Spider Gag"],
  ["bv-tag-spread-eagle", "Spread Eagle"],
  ["bv-tag-straitjacket", "Straitjacket"],
  ["bv-tag-strapon", "Strapon"],
  ["bv-tag-strappado", "Strappado"],
  ["bv-tag-strapped-down", "Strapped Down"],
  ["bv-tag-suspension", "Suspension"],
  ["bv-tag-tape-gagged", "Tape Gagged"],
  ["bv-tag-tape-tied", "Tape Tied"],
  ["bv-tag-tickling", "Tickling"],
  ["bv-tag-torture", "Torture"],
  ["bv-tag-transgender", "Transgender"],
  ["bv-tag-water", "Water"],
  ["bv-tag-wrap-gag", "Wrap Gag"],
  ["bv-tag-wrestling", "Wrestling"],
  ["bv-tag-ziptie", "Ziptie"],
];

// One search catalog per site. Nuvio's search screen sends
// /catalog/movie/<id>/search=<query>.json to each of these.
const SEARCH_CATALOGS = [
  {
    type: "movie",
    id: "bv-search",
    name: `${SITE_NAME} Search`,
    extra: [{ name: "search", isRequired: true }, { name: "skip" }],
  },
];

const dataCache = new Map();
const voeCache = new Map(); // video id -> {expires, title, referer, variants: [{height, codec, url}]}
const mediaCache = new Map(); // "<id>:<height>" -> {expires, url, referer, kind}

export default {
  async fetch(request, env, ctx) {
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return json({ error: "method not allowed" }, 405);
      }

      const url = new URL(request.url);
      const segments = url.pathname
        .split("/")
        .filter(Boolean)
        .map(safeDecode);

      if (segments.length === 0) {
        return text(`${SITE_NAME} addon for Nuvio. Manifest: /manifest.json\n`);
      }
      if (segments.length === 1 && stripJson(segments[0]) === "manifest") {
        return handleManifest(env);
      }
      if (segments[0] === "catalog" && segments[1] === "movie" && segments[2]) {
        const catalogId = stripJson(segments[2]);
        const extra = segments[3] ? stripJson(segments[3]) : "";
        return handleCatalog(env, catalogId, extra);
      }
      if (segments[0] === "meta" && segments[1] === "movie" && segments[2]) {
        return handleMeta(env, stripJson(segments[2]));
      }
      if (segments[0] === "stream" && segments[1] === "movie" && segments[2]) {
        return handleStream(env, stripJson(segments[2]), url.origin, ctx);
      }
      if (segments[0] === "play" && segments[1]) {
        return handlePlay(env, stripJson(segments[1]), segments[2] || "", request);
      }
      if (segments[0] === "dbgtape" && segments[1]) {
        return dbgTape(env, stripJson(segments[1]));
      }
      if (segments[0] === "dbgip") {
        return dbgIp();
      }
      if (segments[0] === "dbgsock") {
        return dbgSock(url.searchParams.get("mode") || "host", url.searchParams.get("u") || "");
      }
      if (segments[0] === "dbgraw") {
        return dbgRaw();
      }
      if (segments[0] === "dbgnet") {
        return dbgNet();
      }
      if (segments[0] === "dbgsockloop") {
        return dbgSockLoop();
      }
      if (segments[0] === "dbgcmp") {
        return dbgCmp();
      }
      if (segments[0] === "dbgloc") {
        const embed = await fetchTapeEmbed("https://adblocktape.wiki/e/QreV402m4wi8ja", `${SITE}/`);
        if (!embed) return json({ e: "embed failed" });
        const r = await fetch(embed.link, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer }, redirect: "manual" });
        const loc = r.headers.get("location") || "";
        try { await r.body?.cancel(); } catch {}
        return json({ link: embed.link, loc });
      }
      if (segments[0] === "dbgurl") {
        let target = "";
        try {
          target = atob(url.searchParams.get("u") || "");
        } catch {
          target = "";
        }
        try {
          const r = await fetch(target, {
            headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: "https://adblocktape.wiki/", Range: "bytes=0-1023" },
          });
          const b = await r.arrayBuffer();
          return json({ status: r.status, url: r.url.slice(0, 80), body: new TextDecoder().decode(b.slice(0, 200)) });
        } catch (error) {
          return json({ error: String(error) });
        }
      }
      return json({ error: "not found" }, 404);
    } catch (error) {
      return json({ error: "internal error", detail: String((error && error.message) || error) }, 500);
    }
  },

  // Cron trigger (see [triggers] in wrangler.toml): start the GitHub Actions
  // scrape. GitHub's built-in schedule did not fire for the other addon repo.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchScrape(env));
  },
};

// Ask GitHub to run .github/workflows/scrape.yml on the main branch.
// Uses the Worker secret GH_DISPATCH_TOKEN (fine-grained GitHub token with
// "Actions: read and write" and "Contents: read and write" on this repo).
// Without the secret this is a no-op, so a missing secret never breaks the
// addon.
async function dispatchScrape(env) {
  if (!env.GH_DISPATCH_TOKEN || !env.GH_REPO) return;
  try {
    await fetch(
      `https://api.github.com/repos/${env.GH_REPO}/actions/workflows/scrape.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "bestbondage-nuvio-addon",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: env.GH_BRANCH || "main" }),
      }
    );
  } catch {
    // Next cron tick tries again.
  }
}

// ---------------------------------------------------------------- handlers

async function handleManifest(env) {
  const catalogs = await getCatalogs(env);
  const home = catalogs.find((c) => c.id === "bv-home") || { id: "bv-home", name: "Home" };
  const manifest = {
    id: "community.bestbondagevideos.catalogs",
    version: "1.0.0",
    name: SITE_NAME,
    description: "BestBondageVideos catalogs by tag, plus title search, with video sources.",
    types: ["movie"],
    idPrefixes: ["bv-video-"],
    resources: [
      "catalog",
      { name: "meta", types: ["movie"], idPrefixes: ["bv-video-"] },
      { name: "stream", types: ["movie"], idPrefixes: ["bv-video-"] },
    ],
    // One catalog in Nuvio Discover, named after the site. Its genre filter
    // lists every site tag, so Discover shows: Movies / BestBondageVideos / Bondage.
    // A genre is the plain tag name ("Bondage", "Rope", ...).
    catalogs: [
      {
        type: "movie",
        id: home.id,
        name: SITE_NAME,
        extra: [{ name: "genre", options: genreOptions(catalogs) }, { name: "skip" }],
      },
      ...SEARCH_CATALOGS,
    ],
  };
  return json(manifest, 200, 300);
}

// Tag names shown in the Discover genre dropdown (every tag, not Home).
function genreOptions(catalogs) {
  return catalogs
    .filter((catalog) => catalog.id !== "bv-home")
    .map((catalog) => catalog.name)
    .sort((a, b) => {
      const x = String(a).toLowerCase();
      const y = String(b).toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
}

async function handleCatalog(env, catalogId, extra) {
  if (!CATALOG_ID_RE.test(catalogId)) return json({ metas: [] }, 200, 0);
  const searchMatch = catalogId.match(SEARCH_CATALOG_RE);
  if (searchMatch) return handleSearch(env, searchMatch[1], extra);

  const { skip, genre } = parseExtras(extra);
  let catalog = await getCatalog(env, catalogId);
  // Nuvio can send "All" / "All Genres" for the unfiltered list.
  if (genre && !/^(all|all genres|home|default)$/i.test(genre)) {
    // A genre filter is a site tag: serve that tag's catalog instead.
    const catalogs = await getCatalogs(env);
    const wanted = genre.toLowerCase();
    const match = catalogs.find(
      (c) => c.id !== "bv-home" && String(c.name || "").toLowerCase() === wanted
    );
    if (match) catalog = await getCatalog(env, match.id);
    else return json({ metas: [] }, 200, 0);
  }
  if (!catalog || !Array.isArray(catalog.items)) return json({ metas: [] }, 200, 30);

  const items = catalog.items.slice(skip, skip + MAX_ITEMS_PER_RESPONSE);
  return json({ metas: items.map(toMeta) }, 200, 120);
}

// Search reads the title index shards the scraper builds from the catalog data
// (data/search/<site>/<key>.json). It never fetches pages from the site. A
// search reads only the shard for the first two letters of the first content
// word in the query. Each row is [video number, title, poster]. Streams are
// still resolved only when the user opens one result.
async function handleSearch(env, site, extra) {
  const { skip, search } = parseExtras(extra);
  const query = (search || "").trim();
  if (!query) return json({ metas: [] }, 200, 0);

  const allTokens = tokenize(query);
  const contentTokens = allTokens.filter(
    (token) => token.length >= SEARCH_KEY_LEN && !STOP_WORDS.has(token)
  );
  if (!contentTokens.length) return json({ metas: [] }, 200, 0);

  const key = contentTokens[0].slice(0, SEARCH_KEY_LEN);
  const data = await getSearchData(env, site, key);
  const rows = (data && Array.isArray(data.items) && data.items) || [];
  if (!rows.length) return json({ metas: [] }, 200, 60);

  // One regex pair per token: the token must start a word in the title. A
  // one-letter token only matches a whole one-letter word.
  const matchers = allTokens.map((token) => {
    const esc = escapeRegExp(token);
    const prefix = token.length >= 2 ? "" : "(?:[^a-z0-9]|$)";
    return {
      re: new RegExp(`(?:^|[^a-z0-9])${esc}${prefix}`),
      wholeRe: new RegExp(`(?:^|[^a-z0-9])${esc}(?:[^a-z0-9]|$)`),
    };
  });
  const wholeQuery = allTokens.join(" ");
  const scored = [];

  for (const row of rows) {
    const title = (row && row[1]) || "";
    if (!title) continue;
    const lower = title.toLowerCase();

    let score = 0;
    let matches = true;
    for (const { re, wholeRe } of matchers) {
      if (!re.test(lower)) {
        matches = false;
        break;
      }
      // A whole-word match ranks higher than a prefix match.
      score += wholeRe.test(lower) ? 3 : 1;
    }
    if (!matches) continue;

    if (lower === wholeQuery) score += 100;
    else if (lower.includes(wholeQuery)) score += 20;
    else if (lower.startsWith(wholeQuery)) score += 10;
    scored.push({ row, score });
  }

  scored.sort((a, b) => b.score - a.score);
  const metas = scored.slice(skip, skip + SEARCH_PAGE_SIZE).map(({ row }) => ({
    id: `${site}-video-${row[0]}`,
    type: "movie",
    name: row[1],
    poster: row[2] || undefined,
    posterShape: "landscape",
  }));
  return json({ metas }, 200, 60);
}

async function handleMeta(env, id) {
  if (!ID_RE.test(id)) return json({ error: "bad id" }, 400);
  const entry = await getIndexEntry(env, id);
  if (!entry || !entry.p) return json({ error: "not found" }, 404);

  const catalogs = await getCatalogs(env);
  const names = new Map(catalogs.map((c) => [c.id, c.name]));
  const genres = (entry.c || []).map((cid) => names.get(cid)).filter(Boolean);
  const tags = genres.filter((name) => name !== "Home");

  const meta = {
    id,
    type: "movie",
    name: entry.t || id,
    poster: entry.o || undefined,
    background: entry.o || undefined,
    description: tags.length ? `Tags: ${tags.slice(0, 12).join(", ")}` : undefined,
    genres: genres.length ? genres : undefined,
    links: entry.p
      ? [{ name: `Open on ${SITE_NAME}`, category: SITE_NAME, url: entry.p }]
      : undefined,
  };
  return json({ meta }, 200, 300);
}

async function handleStream(env, id, origin, ctx) {
  if (!ID_RE.test(id)) return json({ streams: [] }, 200, 0);
  const now = Math.floor(Date.now() / 1000);

  // Fast path: quality list that was resolved before (saved in
  // data/streams/bv/<bucket>.json in the GitHub repo).
  const cached = await getStreamCache(env, id);
  const cachedVariants = variantsFromCache(cached, now);
  if (cachedVariants.length) {
    return json({ streams: streamsFromVariants(cachedVariants, cached.t || id, id, origin) }, 200, 0);
  }

  const entry = await getIndexEntry(env, id);
  if (!entry || !entry.p) return json({ streams: [] }, 200, 0);

  const video = await loadVideo(env, id, entry.p);
  if (!video || !video.variants.length) return json({ streams: [] }, 200, 0);

  const variants = video.variants.map((variant) => ({ height: variant.height, codec: variant.codec }));
  const pageTitle = video.title || (cached && cached.t) || id;
  const streams = streamsFromVariants(variants, pageTitle, id, origin);

  // Save the quality list to the GitHub cache for the next click.
  const entryToSave = {
    t: pageTitle,
    x: now + STREAM_CACHE_TTL_S,
    v: variants.map((variant) => [variant.height, variant.codec]),
  };
  const task = saveStreamCache(env, id, entryToSave);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
  else await task;
  return json({ streams }, 200, 0);
}

// Height 0 = no height label ("Auto").
function qualityLabel(height) {
  return height ? `${height}p` : "Auto";
}

function qualityKey(height) {
  return height ? `${height}p` : "auto";
}

// Stream URLs point at this Worker (`/play/<id>/<height>p.mp4`). The Worker
// resolves the IP-bound voe file address and streams the video for the player.
// See the comment at the top of this file.
function streamsFromVariants(variants, title, id, origin) {
  const fileName = safeFileName(title);
  return variants.map((variant) => ({
    name: SITE_NAME,
    title: `${qualityLabel(variant.height)} · ${variant.codec}`,
    url: `${origin}/play/${id}/${qualityKey(variant.height)}.mp4`,
    behaviorHints: {
      bingeGroup: `bestbondage-${variant.codec}-${qualityKey(variant.height)}`,
      filename: `${fileName}.${qualityKey(variant.height)}.mp4`,
    },
  }));
}

function variantsFromCache(entry, now) {
  if (!entry || typeof entry.x !== "number" || entry.x <= now) return [];
  if (!Array.isArray(entry.v)) return [];
  const variants = [];
  const seen = new Set();
  for (const row of entry.v) {
    if (!Array.isArray(row) || row.length < 1) continue;
    const height = Number(row[0]);
    if (!Number.isFinite(height) || height < 0 || seen.has(height)) continue;
    seen.add(height);
    variants.push({ height, codec: String(row[1] || "H.264") });
  }
  return variants;
}

// Cache shard: data/streams/<site>/<last two digits>.json
function streamShardInfo(env, id) {
  const parts = id.match(ID_PARTS_RE);
  if (!parts) return null;
  const digits = parts[2];
  if (digits.length < 2) return null;
  return { site: parts[1], bucket: digits.slice(-2) };
}

async function getStreamCache(env, id) {
  const info = streamShardInfo(env, id);
  if (!info) return null;
  try {
    const shard = await fetchData(env, `streams/${info.site}/${info.bucket}.json`);
    return (shard && shard.items && shard.items[id]) || null;
  } catch {
    return null;
  }
}

// Save one resolved stream entry in the GitHub repo (data/streams/...). Uses the
// GH_DISPATCH_TOKEN secret, which needs "Contents: read and write". Without a
// token, or when GitHub refuses, this is a silent no-op.
async function saveStreamCache(env, id, entry) {
  const token = env.GH_DISPATCH_TOKEN;
  const info = streamShardInfo(env, id);
  if (!token || !env.GH_REPO || !info) return;
  const branch = env.GH_BRANCH || "main";
  const path = `data/streams/${info.site}/${info.bucket}.json`;
  const apiUrl = `https://api.github.com/repos/${env.GH_REPO}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "bestbondage-nuvio-addon",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const dataUrl = `${dataBase(env)}/streams/${info.site}/${info.bucket}.json`;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Read the current shard and its sha (needed for the update).
      const current = await fetch(`${apiUrl}?ref=${encodeURIComponent(branch)}`, { headers });
      let sha;
      let shard = { items: {} };
      if (current.ok) {
        const body = await current.json();
        sha = body.sha;
        if (typeof body.content !== "string") return; // too big to read reliably: do not overwrite it
        const text = decodeBase64Utf8(body.content);
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.items === "object" && parsed.items) shard = parsed;
        } catch {
          shard = { items: {} };
        }
      } else if (current.status !== 404) {
        return; // 403 (token has no contents write), 5xx: try again on the next click
      }

      const existing = shard.items[id];
      // Never overwrite a fresher entry with an older one.
      if (existing && typeof existing.x === "number" && existing.x >= entry.x) return;
      shard.items[id] = entry;

      const payload = {
        message: `Cache streams for ${id}`,
        content: encodeBase64Utf8(JSON.stringify(shard) + "\n"),
        branch,
      };
      if (sha) payload.sha = sha;
      const put = await fetch(apiUrl, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (put.ok) {
        dataCache.set(dataUrl, { data: shard, expires: Date.now() + DATA_CACHE_MS });
        return;
      }
      // 409/422 = the file changed while we read it (scrape or another click).
      if (put.status !== 409 && put.status !== 422) return;
    } catch {
      // Network error: try again.
    }
  }
}

function encodeBase64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeBase64Utf8(value) {
  const binary = atob(String(value).replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// ------------------------------------------------------- stream resolution

function hostOf(url) {
  try {
    return new URL(url, SITE).hostname.toLowerCase();
  } catch {
    return "";
  }
}

// adblocktape.wiki is a Streamtape clone (same embed page and get_video link).
function isTapeUrl(url) {
  const host = hostOf(url);
  return /^(?:[a-z0-9-]+\.)*(?:adblocktape\.wiki|streamtape\.[a-z]+)$/.test(host);
}

function isVoeUrl(url) {
  const host = hostOf(url);
  return host === "voe.sx" || host.endsWith(".voe.sx");
}

// Read the video page and find the embed URL of the player (iframe).
function extractEmbedUrl(html) {
  const iframes = [...html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map((m) => decodeEntities(m[1]));
  let fallback = "";
  for (const src of iframes) {
    if (isTapeUrl(src) || isVoeUrl(src)) return src;
    if (!fallback && /\/e\//i.test(src)) fallback = src;
  }
  // Some pages keep the embed in an anchor or data attribute.
  const direct = html.match(/https?:\/\/(?:voe\.sx|(?:[a-z0-9-]+\.)*(?:adblocktape\.wiki|streamtape\.[a-z]+))\/e\/[A-Za-z0-9_-]+/i);
  return direct ? direct[0] : fallback;
}

function extractPageTitle(html) {
  const og =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["']/i);
  if (og) return cleanTitle(decodeEntities(og[1]));
  const match = html.match(/<title>([^<]*)<\/title>/i);
  if (!match) return "";
  return cleanTitle(decodeEntities(match[1]));
}

function cleanTitle(title) {
  return String(title || "")
    .replace(/\s*[-|–]\s*Best Bondage Videos.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Turn voe's encoded payload into its JSON config:
// ROT13 -> remove delimiters -> base64 -> shift every char by -3 -> reverse -> base64 -> JSON.
function decodeVoePayload(raw) {
  const rot13 = String(raw).replace(/[a-zA-Z]/g, (character) => {
    const base = character <= "Z" ? 65 : 97;
    return String.fromCharCode(((character.charCodeAt(0) - base + 13) % 26) + base);
  });
  let step = rot13;
  for (const token of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) step = step.split(token).join("_");
  step = step.split("_").join("");
  step = atob(step);
  step = step
    .split("")
    .map((character) => String.fromCharCode(character.charCodeAt(0) - 3))
    .join("");
  step = step.split("").reverse().join("");
  const binary = atob(step);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}

function extractVoePayload(html) {
  const match = html.match(
    /<script[^>]*type\s*=\s*["']application\/json["'][^>]*>\s*(\[[\s\S]*?\])\s*<\/script>/i
  );
  if (!match) return null;
  try {
    const records = JSON.parse(match[1]);
    if (!Array.isArray(records) || !records.length || typeof records[0] !== "string") return null;
    return decodeVoePayload(records[0]);
  } catch {
    return null;
  }
}

// Follow the JS redirect pages of voe until the player page is reached.
async function followVoe(startUrl, startReferer) {
  let current = startUrl;
  let referer = startReferer;
  for (let attempt = 0; attempt < 8; attempt++) {
    let response;
    try {
      response = await fetch(current, {
        headers: { ...PAGE_HEADERS, Referer: referer },
        redirect: "follow",
      });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    const html = await response.text();
    const finalUrl = response.url || current;

    const redirect = html.match(/window\.location\.href\s*=\s*['"]([^'"]+)['"]/);
    if (redirect && redirect[1]) {
      try {
        referer = new URL(finalUrl).origin + "/";
        current = new URL(redirect[1], finalUrl).href;
      } catch {
        return null;
      }
      continue;
    }
    if (/Redirecting/i.test(html) && /permanentToken/.test(html)) {
      const next = html.match(/https?:\/\/[^'"]+\/e\/[^'"]+/);
      if (next) {
        try {
          referer = new URL(finalUrl).origin + "/";
          current = next[0];
        } catch {
          return null;
        }
        continue;
      }
    }
    return { html, url: finalUrl };
  }
  return null;
}

// voe.sx redirects to a mirror domain that changes from time to time.
async function fetchVoePage(embedUrl) {
  let parsed;
  try {
    parsed = new URL(embedUrl, SITE);
  } catch {
    return null;
  }
  return followVoe(parsed.href, `${SITE}/`);
}

// adblocktape.wiki answers 404 when the embed path ends with a slash.
function normalizeTapeEmbedUrl(embedUrl) {
  const parsed = new URL(embedUrl, SITE);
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
    const match = term.match(/^\(?\s*(["'])([\s\S]*?)\1\s*\)?((?:\.(?:substring|substr)\(\s*\d+\s*(?:,\s*\d+\s*)?\))*)$/);
    if (!match) continue;
    let value = match[2];
    for (const call of match[3].matchAll(/\.(?:substring|substr)\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/g)) {
      const from = Number(call[1]);
      value = call[2] !== undefined ? value.substring(from, Number(call[2])) : value.substring(from);
    }
    out += value;
  }
  return out;
}

// The Streamtape player sets the real video link on #botlink by script. The
// static text in that element uses a different (decoy) token.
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
    if (staticMatch) link = decodeEntities(staticMatch[1]).trim();
  }
  if (!link) return "";
  if (link.startsWith("//")) link = "https:" + link;
  else if (link.startsWith("/")) link = "https://adblocktape.wiki" + link;
  if (!/^https?:\/\//i.test(link)) return "";
  if (!/[?&]stream=1(?:&|$)/.test(link)) link += (link.includes("?") ? "&" : "?") + "stream=1";
  return link;
}

// Load the Streamtape embed page and read its get_video link.
async function fetchTapeEmbed(embedUrl, referer) {
  let url;
  try {
    url = normalizeTapeEmbedUrl(embedUrl);
  } catch {
    return null;
  }
  let response;
  try {
    response = await fetch(url, {
      headers: { ...PAGE_HEADERS, Referer: referer || `${SITE}/` },
      redirect: "follow",
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const html = await response.text();
  const link = extractStreamtapeLink(html);
  if (!link) return null;
  const finalUrl = response.url || url;
  let embedReferer = `${SITE}/`;
  try {
    embedReferer = new URL(finalUrl).origin + "/";
  } catch {
    // keep site referer
  }
  return { html, url: finalUrl, link, referer: embedReferer };
}

// Fetch a Streamtape get_video link: it answers 302 to the tapecontent CDN
// file. Follow the redirect inside this request so the Range header reaches
// the file. Returns the accepted upstream response.
async function resolveTapeMedia(embedLink, embedReferer, range) {
  const headers = {
    "User-Agent": PAGE_UA,
    Accept: "*/*",
    Referer: embedReferer,
  };
  if (range) headers.Range = range;
  let upstream = null;
  try {
    upstream = await fetch(embedLink, { headers, redirect: "follow" });
  } catch {
    upstream = null;
  }
  if (!upstream) return null;
  if (upstream.ok || upstream.status === 206) {
    return {
      upstream,
      url: upstream.url || embedLink,
      referer: embedReferer,
      kind: "tape",
    };
  }
  try {
    await upstream.body?.cancel();
  } catch {
    // ignore
  }
  return null;
}

// Fetch a direct media address. Returns the upstream response when the CDN
// accepts it (200 or 206), otherwise null.
async function fetchMediaUrl(media, range) {
  const headers = {
    "User-Agent": PAGE_UA,
    Accept: "*/*",
    Referer: media.referer || `${SITE}/`,
  };
  if (range) headers.Range = range;
  let upstream = null;
  try {
    upstream = await fetch(media.url, { headers, redirect: "follow" });
  } catch {
    upstream = null;
  }
  if (!upstream) return null;
  if (upstream.ok || upstream.status === 206) {
    return { upstream, url: media.url, referer: media.referer, kind: media.kind || "voe" };
  }
  try {
    await upstream.body?.cancel();
  } catch {
    // ignore
  }
  return null;
}

// Read the highest quality from an HLS master playlist (small text file).
async function heightFromMaster(masterUrl, referer) {
  if (!masterUrl) return 0;
  try {
    const response = await fetch(masterUrl, {
      headers: { ...PAGE_HEADERS, Referer: referer },
      redirect: "follow",
    });
    if (!response.ok) return 0;
    const text = await response.text();
    let height = 0;
    for (const match of text.matchAll(/RESOLUTION=(\d+)x(\d+)/g)) {
      const value = Number(match[2]);
      if (Number.isFinite(value) && value > height) height = value;
    }
    return height;
  } catch {
    return 0;
  }
}

// Resolve one video: bestbondagevideos page -> voe page -> file list.
// Returns {title, referer, variants: [{height, codec, url}]}.
async function resolveVideo(id, entry) {
  let pageResponse;
  try {
    pageResponse = await fetch(entry.p, {
      headers: { ...PAGE_HEADERS, Referer: `${SITE}/` },
      redirect: "follow",
    });
  } catch {
    return null;
  }
  if (!pageResponse.ok) return null;
  const pageHtml = await pageResponse.text();
  const embedUrl = extractEmbedUrl(pageHtml);
  if (!embedUrl) return null;
  const pageTitle = extractPageTitle(pageHtml);

  if (isTapeUrl(embedUrl)) {
    // adblocktape.wiki (Streamtape): one MP4 file, no quality list.
    const embed = await fetchTapeEmbed(embedUrl, entry.p);
    if (!embed) return null;
    let embedUrlNormalized;
    try {
      embedUrlNormalized = normalizeTapeEmbedUrl(embedUrl);
    } catch {
      return null;
    }
    return {
      title: pageTitle || id,
      referer: embed.referer,
      embedUrl: embedUrlNormalized,
      variants: [{ height: 0, codec: "H.264", url: embed.link, kind: "tape" }],
    };
  }

  const voe = await fetchVoePage(embedUrl);
  if (!voe) return null;
  const config = extractVoePayload(voe.html);
  if (!config) return null;

  let referer = `${SITE}/`;
  try {
    referer = new URL(voe.url).origin + "/";
  } catch {
    // keep site referer
  }

  const found = [];
  const direct = typeof config.direct_access_url === "string" ? config.direct_access_url : "";
  if (/^https?:\/\//i.test(direct)) {
    const height = await heightFromMaster(typeof config.source === "string" ? config.source : "", referer);
    found.push({ height, codec: "H.264", url: direct });
  }
  if (Array.isArray(config.fallback)) {
    for (const row of config.fallback) {
      if (!row || typeof row !== "object") continue;
      const file = row.file || row.url || row.src;
      if (typeof file !== "string" || !/^https?:\/\//i.test(file)) continue;
      if (row.type && !/mp4/i.test(String(row.type))) continue;
      const label = parseInt(String(row.label || "").replace(/\D+/g, ""), 10);
      found.push({ height: Number.isFinite(label) && label > 0 ? label : 0, codec: "H.264", url: file });
    }
  }

  const byHeight = new Map();
  for (const variant of found) {
    if (byHeight.has(variant.height)) continue;
    byHeight.set(variant.height, variant);
  }
  const variants = [...byHeight.values()].sort((a, b) => b.height - a.height);
  if (!variants.length) return null;

  const title = (typeof config.title === "string" && config.title.trim()) || pageTitle || id;
  return { title, referer, variants };
}

// Cached resolve for one Worker isolate. Pass fresh=true to skip the cache
// (the voe file addresses depend on the fetching IP).
async function loadVideo(env, id, pageUrl, fresh = false) {
  const now = Date.now();
  const hit = voeCache.get(id);
  if (!fresh && hit && hit.expires > now) return hit;
  const entry = pageUrl ? { p: pageUrl } : await getIndexEntry(env, id);
  if (!entry || !entry.p) return null;
  let video = null;
  try {
    video = await resolveVideo(id, entry);
  } catch {
    video = null;
  }
  if (!video) return null;
  for (const variant of video.variants) {
    if (!variant.kind) variant.kind = "voe";
  }
  const value = { ...video, expires: now + VOE_CACHE_MS };
  if (voeCache.size >= CACHE_MAX) voeCache.delete(voeCache.keys().next().value);
  voeCache.set(id, value);
  return value;
}

// Parse one Range request header. Returns null for headers this Worker does
// not slice (suffix ranges, multiple ranges, bad syntax).
function parseRangeHeader(value) {
  if (!value) return null;
  const match = String(value).trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return null;
  if (match[1] === "" && match[2] === "") return null;
  if (match[1] === "") return { suffix: Number(match[2]) };
  const start = Number(match[1]);
  const end = match[2] === "" ? null : Number(match[2]);
  if (!Number.isFinite(start)) return null;
  if (end !== null && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

function passThroughResponse(upstream, request) {
  const responseHeaders = new Headers({
    ...corsHeaders(),
    "content-type": upstream.headers.get("content-type") || "video/mp4",
    "accept-ranges": upstream.headers.get("accept-ranges") || "bytes",
    "cache-control": "no-store",
  });
  for (const name of ["content-length", "content-range"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (request.method === "HEAD" || !upstream.body) {
    try {
      upstream.body?.cancel();
    } catch {
      // ignore
    }
    return new Response(null, { status: upstream.status, headers: responseHeaders });
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

// Some CDNs ignore Range and answer 200 with the whole file. Seeking then has
// to wait for the bytes before the target position. Skip those bytes here and
// return a normal 206 answer with the requested byte window.
function sliceRangeResponse(upstream, rangeInfo, request) {
  if (!rangeInfo || rangeInfo.suffix !== undefined) return null;
  const total = Number(upstream.headers.get("content-length"));
  if (!Number.isFinite(total) || total <= 0) return null;
  const start = rangeInfo.start;
  if (!Number.isFinite(start) || start < 0) return null;
  if (start >= total) {
    try {
      upstream.body?.cancel();
    } catch {
      // ignore
    }
    return new Response(null, {
      status: 416,
      headers: { ...corsHeaders(), "content-range": `bytes */${total}` },
    });
  }
  const end = rangeInfo.end === null ? total - 1 : Math.min(rangeInfo.end, total - 1);
  const length = end - start + 1;
  const responseHeaders = new Headers({
    ...corsHeaders(),
    "content-type": upstream.headers.get("content-type") || "video/mp4",
    "accept-ranges": "bytes",
    "content-range": `bytes ${start}-${end}/${total}`,
    "content-length": String(length),
    "cache-control": "no-store",
  });
  if (request.method === "HEAD" || !upstream.body) {
    try {
      upstream.body?.cancel();
    } catch {
      // ignore
    }
    return new Response(null, { status: 206, headers: responseHeaders });
  }
  if (start === 0 && length >= total) {
    return new Response(upstream.body, { status: 206, headers: responseHeaders });
  }
  let skip = start;
  let remaining = length;
  const source = upstream.body;
  const transform = new TransformStream({
    transform(chunk, controller) {
      let data = chunk;
      if (skip > 0) {
        if (data.length <= skip) {
          skip -= data.length;
          return;
        }
        data = data.subarray(skip);
        skip = 0;
      }
      if (remaining <= 0) return;
      if (data.length > remaining) data = data.subarray(0, remaining);
      remaining -= data.length;
      if (data.length) controller.enqueue(data);
      if (remaining <= 0) {
        try {
          controller.terminate();
        } catch {
          // ignore
        }
      }
    },
    cancel() {
      try {
        source.cancel();
      } catch {
        // ignore
      }
    },
  });
  source.pipeTo(transform.writable).catch(() => {});
  return new Response(transform.readable, { status: 206, headers: responseHeaders });
}

// Proxy one video request for the player (including Range requests).
//
// voe and adblocktape tie the file link to the IP that loaded the embed page.
// Cloudflare gives each new outbound connection its own IP, so the CDN often
// answers the file fetch with "403 Forbidden" even though the link is right. A
// new page load is a new chance, and a wrong guess fails quickly. Keep
// resolving and fetching until the CDN accepts the file fetch. A media address
// that just worked is tried first, so seeks and follow-up Range requests do
// not need a new resolve.
async function handlePlay(env, id, qualityPart, request) {
  if (!ID_RE.test(id)) return text("bad id", 404);
  const qualityText = String(qualityPart).replace(/\.mp4$/i, "");
  const heightMatch = qualityText.match(/^(\d{3,4})p$/i);
  if (!heightMatch && qualityText.toLowerCase() !== "auto") return text("bad quality", 400);
  const height = heightMatch ? Number(heightMatch[1]) : 0;

  const entry = await getIndexEntry(env, id);
  if (!entry || !entry.p) return text("not found", 404);
  const range = request.headers.get("range");
  const rangeInfo = parseRangeHeader(range);
  const mediaKey = `${id}:${height}`;
  let lastError = "video page not available";

  const answer = (opened) => {
    if (range && opened.upstream.status === 200) {
      const sliced = sliceRangeResponse(opened.upstream, rangeInfo, request);
      if (sliced) return sliced;
    }
    return passThroughResponse(opened.upstream, request);
  };

  // Fast path: reuse the media address that worked for the last request.
  const cached = mediaCache.get(mediaKey);
  if (cached && cached.expires > Date.now()) {
    const opened = await fetchMediaUrl(cached, range);
    if (opened) {
      cached.expires = Date.now() + MEDIA_CACHE_MS;
      return answer(opened);
    }
    mediaCache.delete(mediaKey);
  }

  for (let attempt = 0; attempt < PLAY_TRIES; attempt++) {
    // Resolve fresh: a saved file link belongs to the outbound IP of the
    // request that loaded the page.
    const video = await loadVideo(env, id, entry.p, true);
    if (!video) continue;
    const variant = video.variants.find((v) => v.height === height);
    if (!variant) return text("quality not available", 404);

    let opened = null;
    if (variant.kind === "tape") {
      const embed = await fetchTapeEmbed(video.embedUrl, entry.p);
      if (embed) {
        opened = await resolveTapeMedia(embed.link, embed.referer, range);
      }
    } else {
      opened = await fetchMediaUrl(
        { url: variant.url, referer: video.referer || `${SITE}/`, kind: "voe" },
        range
      );
    }

    if (opened) {
      if (mediaCache.size >= MEDIA_CACHE_MAX) mediaCache.delete(mediaCache.keys().next().value);
      mediaCache.set(mediaKey, {
        expires: Date.now() + MEDIA_CACHE_MS,
        url: opened.url,
        referer: opened.referer,
        kind: opened.kind,
      });
      return answer(opened);
    }
    lastError = "stream unavailable";
  }
  return text(lastError, 502);
}

async function socketFullHttp(target, headers, maxBytes = 400000) {
  const u = new URL(target);
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const socket = connect(
    { hostname, port },
    { secureTransport: u.protocol === "https:" ? "on" : "off" }
  );
  await socket.opened;
  const lines = [
    `GET ${u.pathname}${u.search} HTTP/1.1`,
    `Host: ${u.host}`,
    "Connection: close",
    "Accept-Encoding: identity",
  ];
  for (const [k, v] of Object.entries(headers || {})) lines.push(`${k}: ${v}`);
  const writer = socket.writable.getWriter();
  await writer.write(new TextEncoder().encode(lines.join("\r\n") + "\r\n\r\n"));
  const reader = socket.readable.getReader();
  const chunks = [];
  let total = 0;
  while (total < maxBytes) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  try {
    await reader.cancel();
  } catch {}
  try {
    writer.releaseLock();
  } catch {}
  try {
    socket.close();
  } catch {}
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  let headEnd = -1;
  for (let i = 0; i + 3 < all.length; i++) {
    if (all[i] === 13 && all[i + 1] === 10 && all[i + 2] === 13 && all[i + 3] === 10) {
      headEnd = i;
      break;
    }
  }
  const headText = headEnd === -1 ? "" : new TextDecoder("latin1").decode(all.subarray(0, headEnd));
  let body = headEnd === -1 ? all : all.subarray(headEnd + 4);
  const headLines = headText.split("\r\n");
  const statusLine = headLines.shift() || "";
  const headerMap = {};
  for (const line of headLines) {
    const idx = line.indexOf(":");
    if (idx > 0) headerMap[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  if ((headerMap["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
    const out = [];
    let pos = 0;
    while (pos < body.length) {
      let lineEnd = -1;
      for (let i = pos; i + 1 < body.length; i++) {
        if (body[i] === 13 && body[i + 1] === 10) {
          lineEnd = i;
          break;
        }
      }
      if (lineEnd === -1) break;
      const sizeText = new TextDecoder("latin1").decode(body.subarray(pos, lineEnd)).split(";")[0].trim();
      const size = parseInt(sizeText, 16);
      if (!Number.isFinite(size) || size <= 0) break;
      const start = lineEnd + 2;
      out.push(body.subarray(start, Math.min(start + size, body.length)));
      pos = start + size + 2;
    }
    let len = 0;
    for (const c of out) len += c.length;
    const merged = new Uint8Array(len);
    let p = 0;
    for (const c of out) {
      merged.set(c, p);
      p += c.length;
    }
    body = merged;
  }
  return { statusLine, headers: headerMap, body };
}

async function dbgCmp() {
  const out = {};
  const newLoc = async () => {
    const embed = await fetchTapeEmbed("https://adblocktape.wiki/e/QreV402m4wi8ja", `${SITE}/`);
    const r = await fetch(embed.link, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer }, redirect: "manual" });
    const loc = r.headers.get("location") || "";
    try { await r.body?.cancel(); } catch {}
    return { loc, referer: embed.referer };
  };
  const headers = (referer) => ({ "User-Agent": PAGE_UA, Accept: "*/*", Referer: referer, Range: "bytes=0-1023" });
  try {
    const a = await newLoc();
    const ra = await fetch(a.loc, { headers: headers(a.referer) });
    const ba = await ra.arrayBuffer();
    out.fetch = `${ra.status}: ${new TextDecoder().decode(ba.slice(0, 120))}`;
    const b = await newLoc();
    const rb = await socketFullHttp(b.loc, headers(b.referer), 3000);
    let tb = "";
    for (let j = 0; j < Math.min(rb.body.length, 140); j++) tb += String.fromCharCode(rb.body[j]);
    out.socket = `${rb.statusLine}: ${tb.replace(/\s+/g, " ")}`;
    const c = await newLoc();
    const rc = await fetchTapeEmbed("https://adblocktape.wiki/e/QreV402m4wi8ja", `${SITE}/`);
    const rc2 = await fetch(rc.link, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: rc.referer }, redirect: "manual" });
    const loc2 = rc2.headers.get("location") || "";
    try { await rc2.body?.cancel(); } catch {}
    const rd = await fetch(loc2, { headers: headers(rc.referer) });
    const bd = await rd.arrayBuffer();
    out.fetch2 = `${rd.status}: ${new TextDecoder().decode(bd.slice(0, 120))}`;
  } catch (error) {
    out.error = String((error && error.message) || error);
  }
  return json(out);
}

async function dbgSockLoop() {
  const results = [];
  for (let i = 0; i < 8; i++) {
    try {
      const embed = await fetchTapeEmbed("https://adblocktape.wiki/e/QreV402m4wi8ja", `${SITE}/`);
      if (!embed) { results.push("embed fail"); continue; }
      const r = await fetch(embed.link, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer }, redirect: "manual" });
      const loc = r.headers.get("location") || "";
      try { await r.body?.cancel(); } catch {}
      if (!loc) { results.push("no loc"); continue; }
      const res = await socketFullHttp(loc, { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer, Range: "bytes=0-1023" }, 3000);
      let text = "";
      for (let j = 0; j < Math.min(res.body.length, 140); j++) text += String.fromCharCode(res.body[j]);
      results.push(`${res.statusLine} :: ${text.replace(/\s+/g, " ").slice(0, 110)}`);
    } catch (error) {
      results.push(`error: ${String((error && error.message) || error)}`);
    }
  }
  return json(results);
}

async function dbgNet() {
  const out = {};
  const test = async (name, hostname, port, secure, reqHost) => {
    try {
      const socket = connect({ hostname, port }, { secureTransport: secure ? "on" : "off" });
      await socket.opened;
      if (reqHost) {
        const writer = socket.writable.getWriter();
        await writer.write(new TextEncoder().encode(`GET / HTTP/1.1\r\nHost: ${reqHost}\r\nConnection: close\r\n\r\n`));
        const reader = socket.readable.getReader();
        const first = await reader.read();
        let text = "";
        if (first.value) for (let i = 0; i < Math.min(first.value.length, 80); i++) text += String.fromCharCode(first.value[i]);
        try { await reader.cancel(); } catch {}
        out[name] = `connected: ${text.split("\r\n")[0]}`;
      } else {
        out[name] = "connected";
      }
      try { socket.close(); } catch {}
    } catch (error) {
      out[name] = `error: ${String((error && error.message) || error)}`;
    }
  };
  await test("v6_ovh_plain", "2001:41d0:602:b39::", 443, false, null);
  await test("v6_ovh_tls", "2001:41d0:602:b39::", 443, true, null);
  await test("v6_google", "2001:4860:4860::8888", 443, false, null);
  await test("ipv6google_host", "ipv6.google.com", 443, true, "ipv6.google.com");
  await test("tape_host_tls", "908373049.tapecontent.net", 443, true, "908373049.tapecontent.net");
  return json(out);
}

async function dbgRaw() {
  const out = {};
  const headers = {
    "User-Agent": PAGE_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: `${SITE}/`,
  };
  try {
    const page = await socketFullHttp("https://adblocktape.wiki/e/QreV402m4wi8ja", headers);
    out.embedStatus = page.statusLine;
    const html = new TextDecoder().decode(page.body);
    out.htmlLen = html.length;
    const link = extractStreamtapeLink(html);
    out.link = link.slice(0, 130);
    if (!link) return json(out);
    const gate = await socketFullHttp(link, { "User-Agent": PAGE_UA, Accept: "*/*", Referer: "https://adblocktape.wiki/" }, 2000);
    out.gateStatus = gate.statusLine;
    out.gateHeaders = gate.headers;
    const loc = gate.headers.location || "";
    out.loc = loc.slice(0, 80);
    if (!loc) return json(out);
    const r = await fetch(loc, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: "https://adblocktape.wiki/", Range: "bytes=0-1023" } });
    const b = await r.arrayBuffer();
    out.fetchStatus = r.status;
    out.fetchBody = new TextDecoder().decode(b.slice(0, 160));
  } catch (error) {
    out.error = String((error && error.message) || error);
  }
  return json(out);
}

async function socketHttpGet(target, headers, readLimit = 4096) {
  const u = new URL(target);
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const socket = connect(
    { hostname, port },
    { secureTransport: u.protocol === "https:" ? "on" : "off" }
  );
  await socket.opened;
  const lines = [
    `GET ${u.pathname}${u.search} HTTP/1.1`,
    `Host: ${u.host}`,
    "Connection: close",
    "Accept-Encoding: identity",
  ];
  for (const [k, v] of Object.entries(headers || {})) lines.push(`${k}: ${v}`);
  const writer = socket.writable.getWriter();
  await writer.write(new TextEncoder().encode(lines.join("\r\n") + "\r\n\r\n"));
  const reader = socket.readable.getReader();
  const chunks = [];
  let total = 0;
  let headerText = "";
  let body = new Uint8Array(0);
  let headerEnd = -1;
  while (total < readLimit) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (headerEnd === -1) {
      const joined = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        joined.set(c, off);
        off += c.length;
      }
      let text = "";
      for (let i = 0; i < Math.min(joined.length, 8192); i++) text += String.fromCharCode(joined[i]);
      headerEnd = text.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        headerText = text.slice(0, headerEnd);
        body = joined.subarray(headerEnd + 4);
        break;
      }
    }
  }
  try {
    await reader.cancel();
  } catch {}
  try {
    await writer.close();
  } catch {}
  try {
    socket.close();
  } catch {}
  let bodyText = "";
  for (let i = 0; i < Math.min(body.length, 200); i++) bodyText += String.fromCharCode(body[i]);
  return { statusLine: headerText.split("\r\n")[0] || "", headers: headerText, body: bodyText, bodyLen: body.length };
}

async function dbgSock(mode, encoded) {
  const out = {};
  let loc = "";
  let referer = "https://adblocktape.wiki/";
  if (encoded) {
    try {
      loc = atob(encoded);
    } catch {
      loc = "";
    }
  }
  if (!loc) {
    const embed = await fetchTapeEmbed("https://adblocktape.wiki/e/QreV402m4wi8ja", `${SITE}/`);
    if (!embed) return json({ e: "embed failed" });
    const r = await fetch(embed.link, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer }, redirect: "manual" });
    loc = r.headers.get("location") || "";
    referer = embed.referer;
    try { await r.body?.cancel(); } catch {}
  }
  out.loc = loc.slice(0, 80);
  if (!loc) return json(out);
  const headers = {
    "User-Agent": PAGE_UA,
    Accept: "*/*",
    Referer: referer,
    Range: "bytes=0-1023",
  };
  try {
    if (mode === "v6") {
      const v6 = loc.replace(/^https:\/\/[^/]+/, "https://[2001:41d0:602:b39::]");
      out.try = v6.slice(0, 70);
      out.result = await socketHttpGet(v6, headers);
    } else {
      out.result = await socketHttpGet(loc, headers);
    }
  } catch (error) {
    out.error = String((error && error.message) || error);
  }
  return json(out);
}

async function dbgIp() {
  const out = {};
  const ips = async () => {
    try {
      const r = await fetch("https://api.ipify.org?format=json", { headers: { "User-Agent": PAGE_UA } });
      return await r.text();
    } catch (error) {
      return String(error);
    }
  };
  out.ipSeq = [];
  for (let i = 0; i < 4; i++) out.ipSeq.push(await ips());
  out.ipPar = await Promise.all([ips(), ips(), ips(), ips()]);
  const trace = async (url) => {
    try {
      const r = await fetch(url, { headers: { "User-Agent": PAGE_UA } });
      const t = await r.text();
      const ip = (t.match(/^ip=(.+)$/m) || [])[1] || "?";
      const loc = (t.match(/^loc=(.+)$/m) || [])[1] || "?";
      return `${r.status}:${ip}:${loc}`;
    } catch (error) {
      return String(error);
    }
  };
  out.traceCF = await trace("https://www.cloudflare.com/cdn-cgi/trace");
  out.traceTape = await trace("https://adblocktape.wiki/cdn-cgi/trace");
  out.traceTapeHttp = await trace("http://adblocktape.wiki/cdn-cgi/trace");
  try {
    const r = await fetch("http://adblocktape.wiki/e/QreV402m4wi8ja", { headers: { ...PAGE_HEADERS, Referer: `${SITE}/` }, redirect: "follow" });
    const t = await r.text();
    const ip = (t.match(/ip=([A-Za-z0-9]+)/) || [])[1] || "?";
    out.httpEmb = `${r.status}:${r.url.slice(0, 40)}:${ip}`;
  } catch (error) {
    out.httpEmb = String(error);
  }
  const plain = async (url) => {
    try {
      const r = await fetch(url, { headers: { "User-Agent": PAGE_UA } });
      return `${r.status}:${(await r.text()).trim().slice(0, 60)}`;
    } catch (error) {
      return String(error);
    }
  };
  out.v4 = await plain("https://ipv4.icanhazip.com");
  out.v6 = await plain("https://ipv6.icanhazip.com");
  out.v4b = await plain("https://api.ipify.org");
  const ipOf = async (url) => {
    try {
      const r = await fetch(url, { headers: { ...PAGE_HEADERS, Referer: `${SITE}/` }, redirect: "follow" });
      const html = await r.text();
      const m = html.match(/ip=([A-Za-z0-9]+)/);
      return `${r.status}:${m ? m[1] : "?"}`;
    } catch (error) {
      return String(error);
    }
  };
  const emb = "https://adblocktape.wiki/e/QreV402m4wi8ja";
  out.embSeq = [];
  for (let i = 0; i < 4; i++) out.embSeq.push(await ipOf(emb));
  out.embPar = await Promise.all([ipOf(emb), ipOf(emb), ipOf(emb)]);
  out.embAlt = await Promise.all([
    ipOf("https://www.adblocktape.wiki/e/QreV402m4wi8ja"),
    ipOf("https://adblocktape.wiki/v/QreV402m4wi8ja"),
    ipOf("https://adblocktape.wiki/e/QreV402m4wi8ja?x=1"),
  ]);
  const embed = await fetchTapeEmbed(emb, `${SITE}/`);
  if (embed) {
    out.link = embed.link;
    let loc = "";
    try {
      const r = await fetch(embed.link, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer }, redirect: "manual" });
      loc = r.headers.get("location") || "";
      out.manualStatus = r.status;
      try { await r.body?.cancel(); } catch {}
    } catch (error) {
      out.manualError = String(error);
    }
    out.loc = loc.slice(0, 80);
    if (loc) {
      const tryOne = async () => {
        try {
          const r = await fetch(loc, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer, Range: "bytes=0-1023" } });
          const b = await r.arrayBuffer();
          return `${r.status}:${b.byteLength}:${new TextDecoder().decode(new Uint8Array(b).slice(60, 110))}`;
        } catch (error) {
          return String(error);
        }
      };
      out.cdnSeq = [];
      for (let i = 0; i < 3; i++) out.cdnSeq.push(await tryOne());
      out.cdnPar = await Promise.all([tryOne(), tryOne(), tryOne(), tryOne(), tryOne(), tryOne()]);
    }
  }
  return json(out);
}

async function dbgTape(env, id) {
  const out = {};
  const entry = await getIndexEntry(env, id);
  if (!entry) return json({ e: "no entry" });
  out.page = entry.p;
  let pageResponse;
  try {
    pageResponse = await fetch(entry.p, { headers: { ...PAGE_HEADERS, Referer: `${SITE}/` }, redirect: "follow" });
    const pageHtml = await pageResponse.text();
    const embedUrl = extractEmbedUrl(pageHtml);
    out.embedUrl = embedUrl;
    let embed;
    for (let i = 0; i < 3 && !embed; i++) embed = await fetchTapeEmbed(embedUrl, entry.p);
    if (!embed) return json({ ...out, e: "embed failed" });
    out.link = embed.link;
    out.embedReferer = embed.referer;
    const headers = { "User-Agent": PAGE_UA, Accept: "*/*", Referer: embed.referer, Range: "bytes=0-1023" };
    const steps = [];
    for (let i = 0; i < 4; i++) {
      const e = await fetchTapeEmbed(embedUrl, entry.p);
      if (!e) { steps.push({ e: "embed fail" }); continue; }
      const h2 = { ...headers, Referer: e.referer };
      const r1 = await fetch(e.link, { headers: h2, redirect: "manual" });
      const s1 = { status: r1.status, type: r1.type, loc: (r1.headers.get("location") || "").slice(0, 80) };
      try { await r1.body?.cancel(); } catch {}
      let loc = r1.headers.get("location") || "";
      let s2 = null;
      if (loc) {
        let abs = loc;
        try { abs = new URL(loc, e.link).href; } catch {}
        const r2 = await fetch(abs, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: e.referer, Range: "bytes=0-1023" }, redirect: "follow" });
        const b2 = await r2.arrayBuffer().catch(() => new ArrayBuffer(0));
        s2 = { status: r2.status, url: r2.url.slice(0, 70), len: b2.byteLength, ct: r2.headers.get("content-type"), cr: r2.headers.get("content-range"), body: new TextDecoder().decode(b2.slice(0, 120)) };
      }
      const r3 = await fetch(e.link, { headers: h2, redirect: "follow" });
      const b3 = await r3.arrayBuffer().catch(() => new ArrayBuffer(0));
      steps.push({ link: e.link.slice(0, 120), manual: s1, followed: s2, direct: { status: r3.status, url: r3.url.slice(0, 70), len: b3.byteLength, cr: r3.headers.get("content-range"), body: new TextDecoder().decode(b3.slice(0, 120)) } });
    }
    out.steps = steps;
    return json(out);
  } catch (error) {
    return json({ ...out, e: String((error && error.message) || error) });
  }
}

// ------------------------------------------------------------- data access

function dataBase(env) {
  if (env.DATA_BASE) return env.DATA_BASE.replace(/\/+$/, "");
  return `https://raw.githubusercontent.com/${env.GH_REPO}/${env.GH_BRANCH || "main"}/data`;
}

async function fetchData(env, path) {
  const url = `${dataBase(env)}/${path}`;
  const now = Date.now();
  const hit = dataCache.get(url);
  if (hit && hit.expires > now) return hit.data;

  const response = await fetch(url, { headers: { "User-Agent": "bestbondage-nuvio-addon" } });
  if (!response.ok) throw new Error(`data fetch failed: ${response.status} ${path}`);
  const data = await response.json();

  if (dataCache.size > 100) {
    for (const [key, value] of dataCache) {
      if (value.expires <= now) dataCache.delete(key);
    }
  }
  dataCache.set(url, { data, expires: now + DATA_CACHE_MS });
  return data;
}

async function getCatalogs(env) {
  try {
    const catalogs = await fetchData(env, "catalogs.json");
    if (Array.isArray(catalogs) && catalogs.length) return catalogs;
  } catch {
    // fall through to the built-in list
  }
  return FALLBACK_CATALOGS.map(([id, name]) => ({ id, name }));
}

async function getCatalog(env, catalogId) {
  try {
    return await fetchData(env, `catalog/${catalogId}.json`);
  } catch {
    return null;
  }
}

async function getSearchData(env, site, key) {
  try {
    return await fetchData(env, `search/${site}/${key}.json`);
  } catch {
    return null;
  }
}

async function getIndexEntry(env, id) {
  const parts = id.match(ID_PARTS_RE);
  if (!parts) return null;
  const digits = parts[2];
  if (digits.length < 2) return null;
  const bucket = digits.slice(-2);
  try {
    const shard = await fetchData(env, `meta/${parts[1]}/${bucket}.json`);
    return (shard && shard.items && shard.items[id]) || null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ helpers

// Catalog rows use short keys: i = id, t = title, o = poster, d = created.
function toMeta(item) {
  if (!item) return null;
  return {
    id: item.i || item.id,
    type: "movie",
    name: item.t || item.title,
    poster: item.o || item.poster || undefined,
    posterShape: "landscape",
    background: item.o || item.background || undefined,
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenize(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function parseExtras(extra) {
  let skip = 0;
  let search = "";
  let genre = "";
  if (extra) {
    for (const part of extra.split("&")) {
      const eq = part.indexOf("=");
      const rawKey = eq === -1 ? part : part.slice(0, eq);
      const rawValue = eq === -1 ? "" : part.slice(eq + 1);
      if (safeDecode(rawKey) === "skip") {
        const parsed = parseInt(safeDecode(rawValue), 10);
        if (Number.isFinite(parsed) && parsed > 0) skip = parsed;
      } else if (safeDecode(rawKey) === "search") {
        search = safeDecode(rawValue.replace(/\+/g, " "));
      } else if (safeDecode(rawKey) === "genre") {
        genre = safeDecode(rawValue.replace(/\+/g, " ")).trim();
      }
    }
  }
  return { skip, search, genre };
}

function safeFileName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "video";
}

function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripJson(segment) {
  return segment.endsWith(".json") ? segment.slice(0, -5) : segment;
}

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "*",
  };
}

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge > 0 ? `public, max-age=${maxAge}` : "no-store",
    },
  });
}

function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: { ...corsHeaders(), "content-type": "text/plain; charset=utf-8" },
  });
}
