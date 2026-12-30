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
// voe also writes the ASN of the calling IP into the file link; its database
// lists some Cloudflare outbound IPs as ASN 1, and the CDN then refuses the
// file. handlePlay checks the link, resolves fresh and in parallel, waits for
// the first byte and retries the media fetch, and redirects the player to a
// new request when the outbound IP is not usable.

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
// Resolve -> open rounds per playback request before a redirect to a new
// request. All fetches of one request leave through the same outbound
// connection, so a second round in the same request adds nothing.
const PLAY_ROUNDS = 1;
// Max redirects for one player request. Each redirect is a new client request
// with a new outbound connection, and voe's CDN accepts only some of them.
const PLAY_MAX_REDIRECTS = 12;
// A media address that just worked stays valid for a short time. Trying it
// first makes seeks and repeat Range requests fast: a seek needs no page load
// and no resolve, only a new media fetch.
const MEDIA_CACHE_MS = 10 * 60 * 1000;
const MEDIA_CACHE_MAX = 40;
// Direct stream list (HLS/MP4 addresses for Nuvio's own player) per video id.
// The player then fetches the media from its own IP and seeks natively. The
// address is tied to the ASN of the Worker's outbound IP, so the proxy entries
// stay in the stream list as a fallback.
const DIRECT_CACHE_MS = 20 * 60 * 1000;
// Shorter cache when the only links found carry ASN 1 (unknown): the next
// click can try again for a better link.
const DIRECT_BAD_CACHE_MS = 2 * 60 * 1000;
const DIRECT_CACHE_MAX = 40;
// First hops that try the saved media address before a fresh resolve replaces
// it. The address may be stale, or the outbound connection may be refused.
const PLAY_MEDIA_HOPS = 8;
// A CDN connection sometimes sends response headers, then stops sending
// bytes. Reconnect for the rest of the byte window after this idle time.
const PLAY_STALL_MS = 4000;
// Max reconnects for one playback response.
const PLAY_RECONNECTS = 6;
// A media fetch must send its first byte within this time. A CDN answer
// tied to another outbound IP sends headers, then no bytes.
const PLAY_GATE_MS = 1300;
// Cloudflare's ASN. voe puts the ASN of the calling IP in its file links, and
// its database maps some Cloudflare IPs to ASN 1 (unknown). Those links get
// headers but no bytes from the CDN.
const CLOUDFLARE_ASN = "13335";
// Fresh resolves started in parallel to get a usable file link. One is enough:
// every fetch of a request leaves through the same outbound connection, so
// parallel resolves all see the same ASN.
const RESOLVE_RACES = 1;
// Gated tries for one media address. One is enough: a refused link answers
// "403" at once, and a retry on the same connection gets the same answer.
const PLAY_OPEN_TRIES = 1;
// In-flight fresh resolves, so parallel Range requests share one resolve.
const resolveLocks = new Map();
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
const directCache = new Map(); // video id -> {expires, title, referer, sources}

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
        return handlePlay(env, stripJson(segments[1]), segments[2] || "", request, ctx);
      }
      if (segments[0] === "dbgv" && segments[1]) {
        return handleDbgV(env, stripJson(segments[1]));
      }
      if (segments[0] === "dbgp" && segments[1]) {
        return handleDbgP(env, stripJson(segments[1]), segments[2] || "720p");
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
  let variants = variantsFromCache(cached, now);
  let pageTitle = (cached && cached.t) || "";
  let embedUrl = cached && typeof cached.e === "string" ? cached.e : "";

  if (!variants.length) {
    const entry = await getIndexEntry(env, id);
    if (!entry || !entry.p) return json({ streams: [] }, 200, 0);

    const video = await loadVideo(env, id, entry.p);
    if (!video || !video.variants.length) return json({ streams: [] }, 200, 0);

    variants = video.variants.map((variant) => ({ height: variant.height, codec: variant.codec }));
    pageTitle = video.title || pageTitle || id;
    if (video.embedUrl) embedUrl = video.embedUrl;

    // Save the quality list and the embed URL to the GitHub cache for the next
    // click. The embed URL lets playback skip the bestbondagevideos page fetch.
    const entryToSave = {
      t: pageTitle,
      x: now + STREAM_CACHE_TTL_S,
      v: variants.map((variant) => [variant.height, variant.codec]),
    };
    if (embedUrl) entryToSave.e = embedUrl;
    if (entry.p) entryToSave.p = entry.p;
    const task = saveStreamCache(env, id, entryToSave);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
    else await task;
  }

  // Direct HLS/MP4 entries for voe titles: Nuvio's own player fetches the
  // media, so seeks need no Worker round trip. The proxy entries (which go
  // through /play) stay in the list as a fallback.
  const direct = embedUrl && isVoeUrl(embedUrl)
    ? await getDirectSources(env, id, embedUrl, pageTitle || id, ctx)
    : null;
  const title = pageTitle || id;
  const streams = [];
  if (direct) streams.push(...directStreams(direct, title));
  streams.push(...streamsFromVariants(variants, title, id, origin));
  return json({ streams }, 200, 0);
}

// Direct stream list for a voe title: the player gets the signed HLS and MP4
// addresses and fetches them itself. Cached in isolate memory for a short time.
async function getDirectSources(env, id, embedUrl, pageTitle, ctx) {
  const now = Date.now();
  const hit = directCache.get(id);
  if (hit && hit.expires > now) return hit;
  const colo = await getColoDirect(id);
  if (colo) {
    rememberDirect(id, colo);
    return colo;
  }
  let resolved = null;
  try {
    resolved = await resolveDirect(embedUrl, pageTitle);
  } catch {
    resolved = null;
  }
  if (!resolved || !resolved.sources.length) return null;
  const badAsn = resolved.sources.some((source) => {
    try {
      return new URL(source.url).searchParams.get("asn") === "1";
    } catch {
      return false;
    }
  });
  const value = { ...resolved, expires: now + (badAsn ? DIRECT_BAD_CACHE_MS : DIRECT_CACHE_MS) };
  rememberDirect(id, value);
  saveColoDirect(ctx, id, value);
  return value;
}

// True when a voe payload has at least one media link that is not tied to
// ASN 1 (unknown): those links are refused by voe's CDN.
function directLinksUsable(config) {
  const urls = [config.direct_access_url, config.source];
  if (Array.isArray(config.fallback)) {
    for (const row of config.fallback) {
      if (row && typeof row === "object") urls.push(row.file || row.url || row.src);
    }
  }
  let seen = false;
  for (const url of urls) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
    seen = true;
    if (linkAsnOk(url)) return true;
  }
  return !seen;
}

// True when a voe payload has a media link with a real ASN (not ASN 1).
function payloadHasRealAsn(config) {
  const urls = [config.direct_access_url, config.source];
  if (Array.isArray(config.fallback)) {
    for (const row of config.fallback) {
      if (row && typeof row === "object") urls.push(row.file || row.url || row.src);
    }
  }
  for (const url of urls) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
    try {
      const asn = new URL(url).searchParams.get("asn");
      if (!asn || asn !== "1") return true;
    } catch {
      // ignore bad URLs
    }
  }
  return false;
}

// Load the voe page and read the direct media addresses from its payload.
async function resolveDirect(embedUrl, pageTitle) {
  let payload = null;
  try {
    payload = await fetchVoePage(embedUrl);
  } catch {
    payload = null;
  }
  const readConfig = (page) => {
    if (!page) return null;
    try {
      return extractVoePayload(page.html);
    } catch {
      return null;
    }
  };
  let config = readConfig(payload);
  let pageUrl = payload ? payload.url : "";

  // Direct resolve failed, or its links carry ASN 1: fetch the page through
  // Google Translate and use the links it gives (Google's ASN). Google answers
  // 429 (rate limit) to many Cloudflare requests, so try a few times.
  if (!config || !directLinksUsable(config)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const viaTranslate = await followVoeViaTranslate(embedUrl);
      const altConfig = readConfig(viaTranslate);
      if (!altConfig) continue;
      if (payloadHasRealAsn(altConfig)) {
        config = altConfig;
        pageUrl = viaTranslate.url;
        break;
      }
      if (!config) {
        config = altConfig;
        pageUrl = viaTranslate.url;
      }
    }
  }
  if (!config) return null;

  let referer = `${SITE}/`;
  try {
    referer = new URL(pageUrl).origin + "/";
  } catch {
    // keep the site referer
  }

  const hls = typeof config.source === "string" ? config.source : "";
  const direct = typeof config.direct_access_url === "string" ? config.direct_access_url : "";
  const sources = [];
  const seenUrls = new Set();
  const add = (source) => {
    if (!source.url || seenUrls.has(source.url)) return;
    seenUrls.add(source.url);
    sources.push(source);
  };

  if (/^https?:\/\//i.test(hls) && /\.m3u8/i.test(hls)) {
    add({ url: hls, type: "hls", quality: "auto", label: "Auto · HLS" });
  }
  const directHeight = await heightFromMaster(hls, referer);
  if (/^https?:\/\//i.test(direct)) {
    add({
      url: direct,
      type: "mp4",
      quality: qualityKey(directHeight),
      label: `${qualityLabel(directHeight)} · MP4`,
    });
  }
  if (Array.isArray(config.fallback)) {
    for (const row of config.fallback) {
      if (!row || typeof row !== "object") continue;
      const file = row.file || row.url || row.src;
      if (typeof file !== "string" || !/^https?:\/\//i.test(file)) continue;
      if (row.type && !/mp4/i.test(String(row.type))) continue;
      const label = parseInt(String(row.label || "").replace(/\D+/g, ""), 10);
      const height = Number.isFinite(label) && label > 0 ? label : 0;
      add({
        url: file,
        type: "mp4",
        quality: qualityKey(height),
        label: `${qualityLabel(height)} · MP4`,
      });
    }
  }
  if (!sources.length) return null;
  const title = (typeof config.title === "string" && config.title.trim()) || pageTitle || "";
  return { title, referer, sources };
}

// Stream entries for the direct addresses. Nuvio's player sends the headers
// (User-Agent, Referer) with every playlist, segment and Range request.
function directStreams(direct, title) {
  const headers = { ...PAGE_HEADERS, Referer: direct.referer || `${SITE}/` };
  return direct.sources.map((source) => ({
    name: SITE_NAME,
    title: `${source.label} · direct`,
    url: source.url,
    quality: source.quality,
    type: source.type,
    headers,
    behaviorHints: {
      bingeGroup: `bestbondage-direct-${source.type}-${source.quality}`,
      proxyHeaders: { request: headers },
    },
  }));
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
    title: `${qualityLabel(variant.height)} · ${variant.codec} · via Worker`,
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

// Google Translate fetches a page from Google's own IP addresses. voe's
// DDoS-Guard firewall and its ASN lookup treat those addresses differently
// from Cloudflare's, so the voe page is also fetched through it: as a fallback
// when the direct fetch fails, and to get links with a different ASN when the
// direct links carry ASN 1 (unknown), which voe's CDN refuses.
function toTranslateUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  const host = url.hostname.replace(/-/g, "--").replace(/\./g, "-");
  // translate.goog needs the whole host in one DNS label (63 characters max).
  if (!host || host.length > 63) return "";
  url.searchParams.set("_x_tr_sl", "auto");
  url.searchParams.set("_x_tr_tl", "en");
  url.searchParams.set("_x_tr_hl", "en");
  return `https://${host}.translate.goog${url.pathname}${url.search}`;
}

// Follow the voe redirect pages through translate.goog until the player page
// is reached. The page gives the real address in <base href>.
async function followVoeViaTranslate(startUrl) {
  let current = startUrl;
  for (let attempt = 0; attempt < 8; attempt++) {
    const translateUrl = toTranslateUrl(current);
    if (!translateUrl) return null;
    let response;
    try {
      response = await fetch(translateUrl, {
        headers: PAGE_HEADERS,
        redirect: "follow",
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    const html = await response.text();
    let realUrl = current;
    const base = html.match(/<base\s+href=["']([^"']+)["']/i);
    if (base) {
      try {
        realUrl = new URL(decodeEntities(base[1]), current).href;
      } catch {
        // keep the URL we asked for
      }
    }
    const redirect = html.match(/window\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/);
    if (redirect && redirect[1] && !redirect[1].includes("toString()")) {
      try {
        const next = new URL(redirect[1].replace(/&amp;/g, "&"), realUrl).href;
        if (next !== current) {
          current = next;
          continue;
        }
      } catch {
        // use this page
      }
    }
    return { html, url: realUrl };
  }
  return null;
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

// Optional outside relay (relay/server.mjs) for adblocktape titles. The relay
// runs on one fixed IP, so the embed page, the get_video gate and the CDN file
// all come from the same address. Set the Worker secrets RELAY_URL and
// RELAY_SECRET to use it.
function relayConfig(env) {
  const url = String(env.RELAY_URL || "").trim().replace(/\/+$/, "");
  if (!url) return null;
  return { url, key: String(env.RELAY_SECRET || "") };
}

async function fetchRelayTape(relay, embedUrl, range) {
  const headers = { Accept: "*/*" };
  if (relay.key) headers["x-relay-key"] = relay.key;
  if (range) headers.Range = range;
  let upstream;
  try {
    upstream = await fetch(`${relay.url}/tape?embed=${encodeURIComponent(embedUrl)}`, {
      headers,
      redirect: "follow",
    });
  } catch {
    return null;
  }
  if (upstream.ok || upstream.status === 206) return { upstream, kind: "relay" };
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
// Returns {title, referer, embedUrl, variants: [{height, codec, url}]}.
// opts.embedUrl skips the bestbondagevideos page fetch (playback uses the
// saved embed URL). opts.wantHeight skips the HLS master playlist fetch.
async function resolveVideo(id, entry, opts = {}) {
  const wantHeight = Number.isFinite(opts.wantHeight) ? opts.wantHeight : null;
  let embedUrl = typeof opts.embedUrl === "string" ? opts.embedUrl : "";
  let pageTitle = "";
  if (!embedUrl) {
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
    embedUrl = extractEmbedUrl(pageHtml);
    if (!embedUrl) return null;
    pageTitle = extractPageTitle(pageHtml);
  }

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
    const height =
      wantHeight !== null
        ? wantHeight
        : await heightFromMaster(typeof config.source === "string" ? config.source : "", referer);
    found.push({ height, codec: "H.264", url: direct, asnOk: linkAsnOk(direct) });
  }
  if (Array.isArray(config.fallback)) {
    for (const row of config.fallback) {
      if (!row || typeof row !== "object") continue;
      const file = row.file || row.url || row.src;
      if (typeof file !== "string" || !/^https?:\/\//i.test(file)) continue;
      if (row.type && !/mp4/i.test(String(row.type))) continue;
      const label = parseInt(String(row.label || "").replace(/\D+/g, ""), 10);
      found.push({
        height: Number.isFinite(label) && label > 0 ? label : 0,
        codec: "H.264",
        url: file,
        asnOk: linkAsnOk(file),
      });
    }
  }

  const byHeight = new Map();
  for (const variant of found) {
    const prev = byHeight.get(variant.height);
    // Keep the first entry, unless a later one has a usable ASN.
    if (prev && !(variant.asnOk && prev.asnOk === false)) continue;
    byHeight.set(variant.height, variant);
  }
  const variants = [...byHeight.values()].sort((a, b) => b.height - a.height);
  if (!variants.length) return null;

  const title = (typeof config.title === "string" && config.title.trim()) || pageTitle || id;
  return { title, referer, embedUrl, variants };
}

// Cached resolve for one Worker isolate. Pass fresh=true to skip the cache
// (the voe file addresses depend on the fetching IP).
async function loadVideo(env, id, pageUrl, fresh = false, opts = null) {
  const now = Date.now();
  const hit = voeCache.get(id);
  if (!fresh && hit && hit.expires > now) return hit;
  const hasEmbed = !!(opts && typeof opts.embedUrl === "string" && opts.embedUrl);
  let entry = pageUrl ? { p: pageUrl } : null;
  if (!entry && !hasEmbed) {
    entry = await getIndexEntry(env, id);
    if (!entry || !entry.p) return null;
  }
  if (!entry) entry = { p: `${SITE}/` };
  let video = null;
  try {
    video = await resolveVideo(id, entry, opts || {});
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

// voe puts the ASN of the calling IP in its file links. Its lookup marks some
// Cloudflare addresses as ASN 1 (unknown); the CDN then refuses the file. A
// link is usable when it has no asn or Cloudflare's ASN.
function linkAsnOk(url) {
  try {
    const asn = new URL(url).searchParams.get("asn");
    return !asn || asn === CLOUDFLARE_ASN;
  } catch {
    return false;
  }
}

// Resolve the video with several fresh resolves in parallel and return the
// first video whose link for `height` is usable. Parallel Range requests of
// the same video share the same race.
function resolveForPlay(env, id, pageUrl, embedUrl, height) {
  const key = `${id}:${height}:${embedUrl ? "e" : "p"}`;
  const active = resolveLocks.get(key);
  if (active) return active;
  const usable = (video) => {
    const variant = video && video.variants && video.variants.find((v) => v.height === height);
    if (!variant) return false;
    return variant.kind === "tape" || variant.asnOk !== false;
  };
  const task = new Promise((resolve) => {
    let left = RESOLVE_RACES;
    let fallback = null;
    const done = (video) => {
      left--;
      if (video) fallback = video;
      if (video && usable(video)) resolve(video);
      else if (left <= 0) resolve(fallback);
    };
    for (let i = 0; i < RESOLVE_RACES; i++) {
      loadVideo(env, id, pageUrl, true, { embedUrl, wantHeight: height }).then(done, () => done(null));
    }
  }).finally(() => {
    if (resolveLocks.get(key) === task) resolveLocks.delete(key);
  });
  resolveLocks.set(key, task);
  return task;
}

// The byte window covered by an upstream media response.
function windowFromResponse(upstream) {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(upstream.headers.get("content-range") || "");
  if (match) return { start: Number(match[1]), end: Number(match[2]) };
  if (upstream.status === 200) {
    const total = Number(upstream.headers.get("content-length"));
    if (Number.isFinite(total) && total > 0) return { start: 0, end: total - 1 };
  }
  return null;
}

const READ_TIMEOUT = Symbol("read timeout");

// Read one chunk from a stream reader. Resolves READ_TIMEOUT when no chunk
// arrives within the time limit.
function readChunk(reader, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(READ_TIMEOUT), ms);
  });
  return Promise.race([
    reader.read().then((result) => (result.done ? null : result.value)),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

// Wrap the first chunk and the reader for the rest in one stream body.
function bodyFromFirst(first, reader) {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        if (first && first.length) controller.enqueue(first);
        return;
      }
      return reader.read().then(
        (result) => {
          if (result.done) controller.close();
          else controller.enqueue(result.value);
        },
        (error) => controller.error(error)
      );
    },
    cancel() {
      try {
        reader.cancel();
      } catch {
        // ignore
      }
    },
  });
}

// Wait for the first byte of a media response. A CDN answer tied to another
// outbound IP sends headers, then no bytes; treat that as a failed try.
// Returns opened with {win, reader, first}, opened as-is when there is nothing
// to gate (no body, or a 200 answer to a Range request), or null.
async function openGated(opened, range, gateMs = PLAY_GATE_MS) {
  if (!opened) return null;
  const upstream = opened.upstream;
  const body = upstream.body;
  if (!body) return opened;
  if (range && upstream.status === 200) return opened;
  const win = windowFromResponse(upstream);
  if (!win) return opened;
  const reader = body.getReader();
  let first = null;
  try {
    first = await readChunk(reader, gateMs);
  } catch {
    first = null;
  }
  if (first === READ_TIMEOUT || first === null) {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    return null;
  }
  return { ...opened, win, reader, first };
}

// Open one media URL with several gated tries. Each fetch is a new outbound
// connection, so a link tied to another IP can still work on the next try.
async function openMediaTries(media, range) {
  const started = Date.now();
  for (let t = 0; t < PLAY_OPEN_TRIES; t++) {
    let opened = null;
    try {
      opened = await fetchMediaUrl(media, range);
    } catch {
      opened = null;
    }
    const gated = await openGated(opened, range);
    if (gated) {
      gated.openMs = Date.now() - started;
      gated.opens = t + 1;
      return gated;
    }
  }
  return null;
}

// Fetch the byte window [from, to] again after an upstream connection fails or
// stalls. Returns a stream of the remaining bytes, or null.
function makeReopen(media, relay, embedUrl) {
  return async (from, to) => {
    const range = `bytes=${from}-${to}`;
    for (let t = 0; t < PLAY_OPEN_TRIES; t++) {
      let opened = null;
      try {
        opened = relay ? await fetchRelayTape(relay, embedUrl, range) : await fetchMediaUrl(media, range);
      } catch {
        opened = null;
      }
      if (!opened) continue;
      // A full-file answer cannot fill a later window without skipping bytes.
      if (opened.upstream.status === 200) {
        try {
          await opened.upstream.body?.cancel();
        } catch {
          // ignore
        }
        continue;
      }
      const gated = await openGated(opened, range);
      if (!gated || !gated.reader) continue;
      return bodyFromFirst(gated.first, gated.reader);
    }
    return null;
  };
}

// Relay a media body to the player. When the stream sends nothing for
// PLAY_STALL_MS, open a new fetch for the bytes that are still missing and
// continue. The player sees one normal response.
function retryStreamResponse(status, responseHeaders, firstBody, win, reopen) {
  const state = { canceled: false, reader: null };
  const body = new ReadableStream({
    start(controller) {
      pumpWithRetry(controller, firstBody, win, reopen, state).catch(() => {
        try {
          controller.error(new Error("stream interrupted"));
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      state.canceled = true;
      try {
        state.reader?.cancel();
      } catch {
        // ignore
      }
    },
  });
  return new Response(body, { status, headers: responseHeaders });
}

async function pumpWithRetry(controller, firstBody, win, reopen, state) {
  let next = win.start;
  let currentBody = firstBody;
  let reconnects = 0;
  while (next <= win.end) {
    if (state.canceled) return;
    const reader = currentBody.getReader();
    state.reader = reader;
    try {
      while (next <= win.end) {
        const chunk = await readChunk(reader, PLAY_STALL_MS);
        if (chunk === READ_TIMEOUT || state.canceled) break;
        if (chunk === null) break;
        const left = win.end - next + 1;
        const data = chunk.length > left ? chunk.subarray(0, left) : chunk;
        if (data.length) {
          controller.enqueue(data);
          next += data.length;
        }
      }
    } catch {
      // Connection error: reconnect below.
    } finally {
      state.reader = null;
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
    if (next > win.end || state.canceled) break;
    reconnects++;
    if (reconnects > PLAY_RECONNECTS) {
      try {
        controller.error(new Error("upstream media stalled"));
      } catch {
        // ignore
      }
      return;
    }
    let reopened = null;
    try {
      reopened = await reopen(next, win.end);
    } catch {
      reopened = null;
    }
    if (reopened) {
      currentBody = reopened;
    } else {
      // Short pause, then try the reconnect again.
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!state.canceled) {
    try {
      controller.close();
    } catch {
      // ignore
    }
  }
}

// Answer one upstream media response in the right form for the player.
function answerMedia(opened, reopen, request, range, rangeInfo) {
  const upstream = opened.upstream;
  if (range && upstream.status === 200) {
    const sliced = sliceRangeResponse(upstream, rangeInfo, request);
    if (sliced) return sliced;
  }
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
  const body = opened.reader ? bodyFromFirst(opened.first, opened.reader) : upstream.body;
  if (request.method === "HEAD" || !body) {
    try {
      body?.cancel();
    } catch {
      // ignore
    }
    return new Response(null, { status: upstream.status, headers: responseHeaders });
  }
  const win = opened.win || windowFromResponse(upstream);
  if (win && reopen) {
    return retryStreamResponse(upstream.status, responseHeaders, body, win, reopen);
  }
  return new Response(body, { status: upstream.status, headers: responseHeaders });
}

// Media address cache shared by all isolates in one Cloudflare location (the
// Cache API). A seek can then skip the page load and the resolve. Without the
// Cache API every helper here is a no-op and the isolate memory alone is used.
function coloMediaKey(id, height) {
  return new Request(`https://bb-media-cache.internal/${encodeURIComponent(id)}/${height}`);
}

async function getColoMedia(id, height) {
  try {
    if (typeof caches === "undefined" || !caches.default) return null;
    const hit = await caches.default.match(coloMediaKey(id, height));
    if (!hit) return null;
    const data = await hit.json();
    if (!data || typeof data.url !== "string") return null;
    const expires = Number(data.expires);
    if (!(expires > Date.now())) return null;
    return {
      url: data.url,
      referer: data.referer || `${SITE}/`,
      kind: data.kind || "voe",
      expires,
      embedUrl: data.embedUrl || "",
    };
  } catch {
    return null;
  }
}

function rememberMedia(mediaKey, media) {
  if (mediaCache.size >= MEDIA_CACHE_MAX) mediaCache.delete(mediaCache.keys().next().value);
  mediaCache.set(mediaKey, media);
}

function saveColoMedia(ctx, id, height, media) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  if (typeof caches === "undefined" || !caches.default) return;
  const copy = {
    url: media.url,
    referer: media.referer,
    kind: media.kind,
    expires: Math.min(media.expires, Date.now() + MEDIA_CACHE_MS),
    embedUrl: media.embedUrl || "",
  };
  const ttl = Math.max(60, Math.floor((copy.expires - Date.now()) / 1000));
  const stored = new Response(JSON.stringify(copy), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` },
  });
  ctx.waitUntil(caches.default.put(coloMediaKey(id, height), stored).catch(() => {}));
}

function dropColoMedia(ctx, id, height) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  if (typeof caches === "undefined" || !caches.default) return;
  ctx.waitUntil(caches.default.delete(coloMediaKey(id, height)).catch(() => {}));
}

// Direct stream list cache shared by all isolates of one Cloudflare location.
function coloDirectKey(id) {
  return new Request(`https://bb-direct-cache.internal/v3/${encodeURIComponent(id)}`);
}

async function getColoDirect(id) {
  try {
    if (typeof caches === "undefined" || !caches.default) return null;
    const hit = await caches.default.match(coloDirectKey(id));
    if (!hit) return null;
    const data = await hit.json();
    const expires = Number(data && data.expires);
    if (!(expires > Date.now())) return null;
    if (!data || !Array.isArray(data.sources) || !data.sources.length) return null;
    return data;
  } catch {
    return null;
  }
}

function rememberDirect(id, value) {
  if (directCache.size >= DIRECT_CACHE_MAX) directCache.delete(directCache.keys().next().value);
  directCache.set(id, value);
}

function saveColoDirect(ctx, id, value) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  if (typeof caches === "undefined" || !caches.default) return;
  const copy = {
    title: value.title || "",
    referer: value.referer || `${SITE}/`,
    sources: value.sources,
    expires: Math.min(value.expires, Date.now() + DIRECT_CACHE_MS),
  };
  const ttl = Math.max(60, Math.floor((copy.expires - Date.now()) / 1000));
  const stored = new Response(JSON.stringify(copy), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` },
  });
  ctx.waitUntil(caches.default.put(coloDirectKey(id), stored).catch(() => {}));
}

// Temporary debug: copy of the handlePlay fresh resolve, with details.
async function handleDbgP(env, id, qualityPart) {
  const height = parseInt(String(qualityPart).replace(/\D+/g, ""), 10) || 720;
  const out = { attempts: [] };
  try {
    const t = await fetch("https://www.cloudflare.com/cdn-cgi/trace");
    const tt = await t.text();
    out.trace = (tt.match(/ip=([^\n]+)/) || [])[1] || "";
  } catch {}
  const entry = await getIndexEntry(env, id);
  const saved = await getStreamCache(env, id);
  const pageUrl = (saved && saved.p) || (entry && entry.p) || "";
  const savedEmbed = (saved && saved.e) || "";
  for (let a = 0; a < 5; a++) {
    const row = { a };
    try {
      const video = await loadVideo(env, id, pageUrl, true, { embedUrl: savedEmbed, wantHeight: height });
      if (!video) {
        row.video = "null";
        out.attempts.push(row);
        continue;
      }
      const v = video.variants.find((x) => x.height === height) || video.variants[0];
      row.variants = video.variants.map((x) => x.height + ":" + x.kind);
      if (!v) {
        row.variant = "none";
        out.attempts.push(row);
        continue;
      }
      try {
        const u = new URL(v.url);
        row.p = { i: u.searchParams.get("i"), asn: u.searchParams.get("asn"), sp: u.searchParams.get("sp") };
      } catch {}
      row.asnOk = v.asnOk;
      row.kind = v.kind;
      const opened = await fetchMediaUrl({ url: v.url, referer: video.referer || `${SITE}/`, kind: v.kind || "voe" }, "bytes=0-1023");
      if (opened) {
        const gated = await openGated(opened, "bytes=0-1023");
        row.media = gated ? "ok" : "gated-null";
        if (gated) {
          try {
            await gated.upstream.body?.cancel();
          } catch {}
        }
      } else {
        row.media = "null";
      }
    } catch (e) {
      row.err = String((e && e.message) || e);
    }
    out.attempts.push(row);
  }
  return json(out, 200, 0);
}

// Temporary debug: resolve the voe page from Cloudflare and try the media.
async function handleDbgV(env, id) {
  const out = {};
  const entry = await getIndexEntry(env, id);
  if (!entry) return json({ err: "no entry" });
  const saved = await getStreamCache(env, id);
  let embed = (saved && saved.e) || "";
  if (!embed) {
    const video = await loadVideo(env, id, entry.p);
    embed = (video && video.embedUrl) || "";
  }
  out.embed = embed;
  const pick = (u) => {
    try {
      const s = new URL(u).searchParams;
      return { i: s.get("i"), asn: s.get("asn"), sp: s.get("sp") };
    } catch {
      return null;
    }
  };
  const test = async (label, url, referer) => {
    if (!url) return { label, err: "no url" };
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: referer, Range: "bytes=0-1023" },
        redirect: "follow",
      });
      const b = await r.arrayBuffer();
      return {
        label,
        status: r.status,
        ct: r.headers.get("content-type"),
        cr: r.headers.get("content-range"),
        len: b.byteLength,
        head: new TextDecoder().decode(b.slice(0, 12)),
      };
    } catch (e) {
      return { label, err: String(e && e.message) };
    }
  };
  const voe = await fetchVoePage(embed);
  if (!voe) {
    out.voe = "fail";
    return json(out);
  }
  out.pageUrl = voe.url;
  const cfg = extractVoePayload(voe.html);
  if (!cfg) {
    out.cfg = "fail";
    return json(out);
  }
  let referer = `${SITE}/`;
  try {
    referer = new URL(voe.url).origin + "/";
  } catch {}
  out.directP = pick(cfg.direct_access_url || "");
  out.sourceP = pick(cfg.source || "");
  out.fbP = (cfg.fallback || []).map((f) => pick((f && (f.file || f.url)) || ""));
  out.directTest = await test("direct", cfg.direct_access_url || "", referer);
  out.sourceTest = await test("source", cfg.source || "", referer);
  try {
    const mres = await fetch(cfg.source, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: referer } });
    const mtext = await mres.text();
    out.master = mtext.slice(0, 1200);
    const vline = mtext.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    if (vline) {
      const vurl = new URL(vline, cfg.source).href;
      const vres = await fetch(vurl, { headers: { "User-Agent": PAGE_UA, Accept: "*/*", Referer: referer } });
      const vtext = await vres.text();
      out.variantStatus = vres.status;
      out.variantHead = vtext.slice(0, 400);
      const sline = vtext.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
      if (sline) {
        const surl = new URL(sline, vurl).href;
        out.segURL = surl.slice(0, 200);
        out.segTest = await test("segment", surl, referer);
      }
    }
  } catch (e) {
    out.hlsErr = String((e && e.message) || e);
  }
  if (cfg.fallback && cfg.fallback[0]) {
    out.fbTest = await test("fb", cfg.fallback[0].file || cfg.fallback[0].url || "", referer);
  }
  try {
    const via = await followVoeViaTranslate(embed);
    if (via) {
      const c2 = extractVoePayload(via.html);
      if (c2) {
        let r2 = `${SITE}/`;
        try {
          r2 = new URL(via.url).origin + "/";
        } catch {}
        out.trSourceP = pick(c2.source || "");
        out.trSourceTest = await test("trsource", c2.source || "", r2);
        out.trDirectTest = await test("trdirect", c2.direct_access_url || "", r2);
      }
    }
  } catch (e) {
    out.trErr = String((e && e.message) || e);
  }
  return json(out, 200, 0);
}

function playRedirect(request, nextHop) {
  const target = new URL(request.url);
  target.searchParams.set("r", String(nextHop));
  return new Response(null, {
    status: 307,
    headers: { ...corsHeaders(), location: target.toString(), "cache-control": "no-store" },
  });
}

// Proxy one video request for the player (including Range requests).
//
// voe and adblocktape tie the file link to the IP that loaded the embed page.
// Cloudflare gives each request its own outbound connection, and voe's ASN
// lookup marks some Cloudflare addresses as ASN 1 (unknown); the CDN then
// refuses the file with "403". All fetches of one request use the same
// connection, so more tries inside one request do not help: a 307 redirect
// makes the player send a new request with a new outbound connection.
//
// For a seek the Worker keeps the media address that worked before (isolate
// memory, then the colo Cache API). A seek then only waits for one media fetch
// on a new connection. A fresh resolve runs only when there is no saved
// address, or after several hops with it failed.
async function handlePlay(env, id, qualityPart, request, ctx) {
  if (!ID_RE.test(id)) return text("bad id", 404);
  const qualityText = String(qualityPart).replace(/\.mp4$/i, "");
  const heightMatch = qualityText.match(/^(\d{3,4})p$/i);
  if (!heightMatch && qualityText.toLowerCase() !== "auto") return text("bad quality", 400);
  const height = heightMatch ? Number(heightMatch[1]) : 0;

  const range = request.headers.get("range");
  const rangeInfo = parseRangeHeader(range);
  const mediaKey = `${id}:${height}`;
  const relay = relayConfig(env);
  let lastError = "video page not available";
  let tapeAttempts = 0;
  const hop = Math.max(0, parseInt(new URL(request.url).searchParams.get("r") || "0", 10) || 0);

  // Saved media address: isolate memory first, then the colo cache.
  let media = null;
  const hit = mediaCache.get(mediaKey);
  if (hit && hit.expires > Date.now()) media = hit;
  if (!media) {
    const colo = await getColoMedia(id, height);
    if (colo) {
      media = colo;
      rememberMedia(mediaKey, media);
    }
  }

  // Fast path for seeks and follow-up requests: one media fetch, no page load.
  if (media && hop < PLAY_MEDIA_HOPS) {
    const opened = await openMediaTries(media, range);
    if (opened) {
      media.expires = Date.now() + MEDIA_CACHE_MS;
      rememberMedia(mediaKey, media);
      saveColoMedia(ctx, id, height, media);
      return answerMedia(opened, makeReopen(media, null, ""), request, range, rangeInfo);
    }
    if (hop + 1 >= PLAY_MAX_REDIRECTS) return text("stream unavailable", 502);
    return playRedirect(request, hop + 1);
  }
  if (media) {
    // The saved address failed on several outbound connections in a row, so it
    // is probably stale. Drop it and resolve a new one.
    mediaCache.delete(mediaKey);
    dropColoMedia(ctx, id, height);
    media = null;
  }

  // The saved stream entry holds the embed URL and the page URL, so a resolve
  // skips the bestbondagevideos page fetch and the meta shard fetch.
  const saved = await getStreamCache(env, id);
  const savedEmbed = saved && typeof saved.e === "string" ? saved.e : "";
  let pageUrl = (saved && typeof saved.p === "string" && saved.p) || "";
  if (!savedEmbed && !pageUrl) {
    const entry = await getIndexEntry(env, id);
    if (!entry || !entry.p) return text("not found", 404);
    pageUrl = entry.p;
  }

  for (let attempt = 0; attempt < PLAY_ROUNDS; attempt++) {
    // Resolve fresh: a saved file link belongs to the outbound connection of
    // the request that loaded the page.
    const video = await resolveForPlay(env, id, pageUrl, savedEmbed, height);
    if (!video) {
      lastError = "stream unavailable";
      continue;
    }
    const variant = video.variants.find((v) => v.height === height);
    if (!variant) return text("quality not available", 404);
    if (variant.kind !== "tape" && variant.asnOk === false) {
      lastError = "stream unavailable";
      continue;
    }

    // Older cache entries have no embed URL. Save it for the next playback.
    if (ctx && typeof ctx.waitUntil === "function" && saved && !savedEmbed && video.embedUrl) {
      const updated = {
        ...saved,
        e: video.embedUrl,
        x: Math.max(Number(saved.x) || 0, Math.floor(Date.now() / 1000) + STREAM_CACHE_TTL_S),
      };
      if (pageUrl) updated.p = pageUrl;
      ctx.waitUntil(saveStreamCache(env, id, updated));
    }

    let opened = null;
    if (variant.kind === "tape") {
      // Stop after two tries and keep the start delay short.
      if (tapeAttempts >= 2) {
        lastError = relay
          ? "adblocktape relay unavailable"
          : "adblocktape stream is locked to another IP";
        return text(lastError, 502);
      }
      tapeAttempts++;
      if (relay) {
        // The relay loads the embed and the file from one fixed IP, which
        // Streamtape requires. It caches the file address for fast seeks, so
        // do not put its answer in the Worker media cache.
        opened = await openGated(await fetchRelayTape(relay, video.embedUrl, range), range);
        if (opened) return answerMedia(opened, makeReopen(null, relay, video.embedUrl), request, range, rangeInfo);
        lastError = "adblocktape relay unavailable";
        continue;
      }
      // Streamtape locks the CDN file to the IP/network that loaded the embed.
      // Cloudflare loads adblocktape.wiki over IPv6 (AS132892) and reaches the
      // tapecontent CDN over IPv4 (AS13335), so the CDN refuses the file fetch.
      const embed = await fetchTapeEmbed(video.embedUrl, pageUrl || `${SITE}/`);
      if (embed) {
        opened = await openGated(await resolveTapeMedia(embed.link, embed.referer, range), range);
      }
    } else {
      // Remember the fresh link even when the media fetch is refused: the next
      // hop (a new outbound connection) then needs only a media fetch.
      const resolvedMedia = {
        expires: Date.now() + MEDIA_CACHE_MS,
        url: variant.url,
        referer: video.referer || `${SITE}/`,
        kind: "voe",
        embedUrl: video.embedUrl || savedEmbed || "",
      };
      rememberMedia(mediaKey, resolvedMedia);
      saveColoMedia(ctx, id, height, resolvedMedia);
      opened = await openMediaTries(resolvedMedia, range);
    }
    if (opened) {
      const used = {
        expires: Date.now() + MEDIA_CACHE_MS,
        url: opened.url,
        referer: opened.referer,
        kind: opened.kind,
        embedUrl: video.embedUrl || savedEmbed || "",
      };
      rememberMedia(mediaKey, used);
      saveColoMedia(ctx, id, height, used);
      return answerMedia(opened, makeReopen(used, null, ""), request, range, rangeInfo);
    }
    lastError = "stream unavailable";
  }

  if (hop + 1 >= PLAY_MAX_REDIRECTS) return text(lastError, 502);
  return playRedirect(request, hop + 1);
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
