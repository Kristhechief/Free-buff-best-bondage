// BestBondageVideos addon for Nuvio (Stremio addon protocol).
// Catalog + meta data comes from the JSON files the GitHub Actions scraper
// commits under data/. Streams are resolved live, for the clicked title only.
//
// bestbondagevideos.com is WordPress (WP-Script theme). A video page embeds
// the player of voe.sx (https://voe.sx/e/<code>). voe.sx answers with a small
// JS redirect page to a rotating domain; the final page holds an encoded JSON
// payload (<script type="application/json">["..."]</script>). This Worker
// decodes that payload (no JS execution), reads the direct MP4 address and
// proxies the bytes for the player through `/play/...`.
//
// The voe file address is tied to the IP address that loaded the page, so the
// Worker resolves the page itself for every playback (cached for a few minutes
// inside one isolate, and fetched fresh again when the CDN refuses it).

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
const VOE_CACHE_MS = 8 * 60 * 1000; // video id -> voe file list (IP-bound URLs)
const CACHE_MAX = 60;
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
      if (segments[0] === "dbg") {
        const target = url.searchParams.get("u");
        const voeCode = url.searchParams.get("voe");
        if (voeCode) {
          const media = Number(url.searchParams.get("media") || 0);
          const gap = Number(url.searchParams.get("gap") || 0);
          if (media) {
            const page = await fetchVoePage(`https://voe.sx/e/${voeCode}`);
            const cfg = page && extractVoePayload(page.html);
            const d = cfg && cfg.direct_access_url;
            if (!d) return json({ error: "no cfg" });
            const tok = (d.match(/[?&]i=([^&]+)/) || [])[1];
            const log = [];
            const t0 = Date.now();
            if (url.searchParams.has("par")) {
              const rs = await Promise.all(
                Array.from({ length: media }, async () => {
                  try {
                    const r = await fetch(d, { headers: { "User-Agent": PAGE_UA, Referer: "https://brittanytotalunder.com/", Accept: "*/*", Range: "bytes=0-1500" } });
                    await r.body?.cancel();
                    return r.status;
                  } catch {
                    return "err";
                  }
                })
              );
              return json({ tok, par: rs });
            }
            const extra = {};
            if (url.searchParams.get("hdr") === "close") { extra.Connection = "close"; extra["Keep-Alive"] = "timeout=0"; }
            for (let i = 0; i < media; i++) {
              let st = "err";
              try {
                const r = await fetch(d, { headers: { "User-Agent": PAGE_UA, Referer: "https://brittanytotalunder.com/", Accept: "*/*", Range: "bytes=0-1500", ...extra } });
                st = r.status;
                await r.body?.cancel();
              } catch {}
              log.push(`${st}@${Date.now() - t0}`);
              if (st === 200 || st === 206) break;
              if (gap) await new Promise((res) => setTimeout(res, gap));
            }
            return json({ tok, log });
          }
          const tries = Number(url.searchParams.get("try") || 1);
          const log = [];
          const t0 = Date.now();
          for (let i = 0; i < tries; i++) {
            const page = await fetchVoePage(`https://voe.sx/e/${voeCode}`);
            if (!page) { log.push("no-page"); continue; }
            const cfg = extractVoePayload(page.html);
            const d = cfg && cfg.direct_access_url;
            if (!d) { log.push("no-cfg"); continue; }
            const tok = (d.match(/[?&]i=([^&]+)/) || [])[1];
            let st = "err";
            try {
              const r = await fetch(d, { headers: { "User-Agent": PAGE_UA, Referer: "https://brittanytotalunder.com/", Accept: "*/*", Range: "bytes=0-1500" } });
              st = r.status;
              await r.body?.cancel();
            } catch {}
            log.push(`${tok}:${st}@${Date.now() - t0}ms`);
            if (st === 200 || st === 206) return json({ ok: true, tries: i + 1, log, direct: d });
            if (i === tries - 1) return json({ ok: false, tries, log, direct: d });
          }
          return json({ ok: false, tries, log });
        }
        if (!target) return text("no u");
        const times = Number(url.searchParams.get("n") || 1);
        const out = [];
        for (let i = 0; i < times; i++) {
          try {
            const r = await fetch(target, {
              headers: { "User-Agent": PAGE_UA, Referer: "https://brittanytotalunder.com/", Accept: "*/*", Range: "bytes=0-1500" },
              redirect: "follow",
            });
            const buf = new Uint8Array(await r.arrayBuffer());
            out.push({ status: r.status, ct: r.headers.get("content-type"), len: buf.length, first: String.fromCharCode(...buf.slice(0, 8)), text: new TextDecoder().decode(buf.slice(0, 200)) });
          } catch (error) {
            out.push({ error: String(error) });
          }
        }
        return json(out);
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
  if (genre) {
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

// Read the video page and find the embed URL of the player (iframe).
function extractEmbedUrl(html) {
  const iframes = [...html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map((m) => decodeEntities(m[1]));
  for (const src of iframes) {
    if (/\/e\//i.test(src) || /voe\.sx/i.test(src)) return src;
  }
  // Some pages keep the embed in an anchor or data attribute.
  const direct = html.match(/https?:\/\/voe\.sx\/e\/[A-Za-z0-9_-]+/i);
  return direct ? direct[0] : "";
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
async function fetchVoePage(embedUrl) {
  let current;
  try {
    current = new URL(embedUrl, SITE).href;
  } catch {
    return null;
  }
  let referer = `${SITE}/`;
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
  const value = { ...video, expires: now + VOE_CACHE_MS };
  if (voeCache.size >= CACHE_MAX) voeCache.delete(voeCache.keys().next().value);
  voeCache.set(id, value);
  return value;
}

// Proxy one video request for the player. Resolves the video page, gets the
// voe file address, and streams the answer (including Range requests) back.
async function handlePlay(env, id, qualityPart, request) {
  if (!ID_RE.test(id)) return text("bad id", 404);
  const qualityText = String(qualityPart).replace(/\.mp4$/i, "");
  const heightMatch = qualityText.match(/^(\d{3,4})p$/i);
  if (!heightMatch && qualityText.toLowerCase() !== "auto") return text("bad quality", 400);
  const height = heightMatch ? Number(heightMatch[1]) : 0;

  const entry = await getIndexEntry(env, id);
  if (!entry || !entry.p) return text("not found", 404);
  let video = await loadVideo(env, id, entry.p);
  if (!video) return text("video page not available", 502);

  const range = request.headers.get("range");
  let lastError = "stream unavailable";
  for (let attempt = 0; attempt < 3; attempt++) {
    // A cached resolve holds voe links tied to the IP that loaded the page. If
    // that link stops working, resolve again in this same request.
    if (attempt > 0) {
      voeCache.delete(id);
      video = await loadVideo(env, id, entry.p, true);
      if (!video) {
        lastError = "video page not available";
        continue;
      }
    }
    const variant = video.variants.find((v) => v.height === height);
    if (!variant) return text("quality not available", 404);

    const headers = {
      "User-Agent": PAGE_UA,
      Accept: "*/*",
      Referer: video.referer || `${SITE}/`,
    };
    if (range) headers.Range = range;
    let upstream;
    try {
      upstream = await fetch(variant.url, { headers, redirect: "follow" });
    } catch {
      upstream = null;
    }
    if (upstream && (upstream.ok || upstream.status === 206)) {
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
      const body = request.method === "HEAD" ? null : upstream.body;
      return new Response(body, { status: upstream.status, headers: responseHeaders });
    }
    // The resolved address may have expired or be tied to another IP: drop it
    // and resolve again.
    voeCache.delete(id);
    lastError = "stream unavailable";
    if (new URL(request.url).searchParams.has("dbg")) {
      let bodyText = "";
      let status = "none";
      let where = "";
      if (upstream) {
        status = String(upstream.status);
        where = upstream.url;
        try {
          bodyText = (await upstream.text()).slice(0, 400);
        } catch {
          // ignore
        }
      }
      lastError = `attempt${attempt} upstream=${status} where=${where} body=${JSON.stringify(bodyText)} referer=${video.referer}`;
      return text(lastError, 502);
    }
    if (upstream) {
      try {
        await upstream.body?.cancel();
      } catch {
        // ignore
      }
    }
  }
  return text(lastError, 502);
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
