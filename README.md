# BestBondageVideos addon for Nuvio (Stremio protocol)

A free addon for [bestbondagevideos.com](https://bestbondagevideos.com) that
runs on Cloudflare Workers (free plan). Catalog data lives in this GitHub
repository under `data/` and is refreshed every 15 minutes by GitHub Actions.

- Discover: one catalog named **BestBondageVideos**. The genre dropdown lists
  only the tags shown on the site's Tags page
  (https://bestbondagevideos.com/tags/: `Bondage`, `Rope`, `Hogtie`, ...), not
  performer names. The tags are in alphabetical order. "All Genres" shows
  the newest videos.
- Search: `BestBondageVideos Search` reads the stored title index in GitHub.
  It never searches the live site.
- Streams: resolved live, only for the title the user clicks.

## How it works

### Data (`scraper/scrape.py`)

The site is WordPress and its public REST API returns the whole library:

- `GET /wp-json/wp/v2/posts?per_page=100&page=N&_embed=wp:featuredmedia`
  gives every video: title, link, date, tags, thumbnail. All pages are read
  (no page limit, no item limit).
- `GET /wp-json/wp/v2/tags?per_page=100&page=N` gives every WP tag. This list
  also holds thousands of actress/performer names.
- `GET /tags/` (the site's Tags page) gives the genre tags. Only its tag slugs
  become catalogs; performer names are dropped from the genre list.

Catalogs:

- `bv-home`: every video on the site, newest first, no limit.
- `bv-tag-<slug>`: every tag from the Tags page that has videos (all of them,
  no limit), sorted by name.

A video is listed at most once in the same catalog. A video with more than one
tag appears once in each of its tag catalogs and once in Home (the same video
under several tags is expected).

Files written (committed by the workflow):

```
data/catalogs.json              [{id, name, url, count}, ...]
data/catalog/<id>.json          {id, name, url, items: [{i, t, o, d}]}
data/meta/bv/<bucket>.json      {items: {"bv-video-<n>": {p, c, t, o, d}}}
data/search/bv/<key>.json       {items: [[video number, title, poster], ...]}
data/streams/bv/<bucket>.json   {items: {"bv-video-<n>": {t, x, v}}}  (stream cache)
```

- Meta shards are keyed by the last two digits of the video number.
- Search shards are keyed by the first two letters of every title word.
- Stream cache shards are written by the Worker (`x` = expiry, `v` = quality
  list). They are kept for 12 hours.

### Worker (`worker/src/index.js`)

- `/manifest.json` lists the `BestBondageVideos` catalog with the tag names as
  genre options, plus `BestBondageVideos Search`.
- `/catalog/movie/<id>.json` serves a catalog (with `skip`, and `genre=<tag>`
  to serve a tag catalog).
- `/meta/movie/<id>.json` returns title, poster, tags and the site link.
- `/stream/movie/<id>.json` resolves the stream for one video (voe or
  adblocktape.wiki) and saves the quality list to `data/streams/bv/`. For voe
  titles it also returns direct HLS and MP4 entries for Nuvio's own player.
- `/play/<id>/<height>p.mp4` (or `auto.mp4`) streams the video bytes.

### Streams: voe.sx

Each video page embeds `https://voe.sx/e/<code>`. voe answers with a tiny JS
redirect page to a rotating domain. The final page holds an encoded JSON
payload in `<script type="application/json">["..."]</script>`; the Worker
decodes it (no JS execution):

1. ROT13
2. remove the delimiters `@$ ^^ ~@ %? *~ !! #&`
3. base64 decode
4. shift each character code by -3
5. reverse the string
6. base64 decode to JSON

The JSON has `direct_access_url` (MP4), `source` (HLS master) and `fallback`
(extra MP4 files when present).

Direct entries: for a voe title, `/stream` returns the HLS master address and
the MP4 address (plus `fallback` MP4 files) at the top of the stream list, so
Nuvio's player fetches the media from the user's own IP and seeks natively.
The list is cached for 20 minutes in Worker memory and in the colo Cache API.
Each direct entry carries the `User-Agent` and `Referer` headers (also in
`behaviorHints.proxyHeaders`). The Worker proxy entries through `/play` stay
below them as a fallback: the direct address carries the ASN of the resolver
IP, and voe's CDN can refuse a fetch from a different network.

Google Translate workaround: for the direct entries (only), when the direct
voe fetch fails, or its links carry ASN 1 (unknown, refused by voe's CDN), the
Worker fetches the voe page through Google Translate (`<voe-host>.translate.goog`,
following the same JS redirects and reading the real address from `<base
href>`). Google fetches the page from its own IPs, so the links carry Google's
ASN (`asn=15169`) instead of ASN 1. Google answers 429 (rate limit) to many
Cloudflare requests, so the Worker tries up to 3 times. When all tries fail,
the ASN 1 links are kept but cached for only 2 minutes, so the next click can
try again; good links stay cached for 20 minutes. The Media CDN host name is
longer than 63 characters with the translate host transform, so Google
Translate cannot fetch the media itself; the media fetch is still done by the
player (direct entries) or by the Worker (proxy entries).

The file address is tied to the IP address that loaded the page. voe also
writes the ASN of that IP into the link, and the CDN checks it. voe's database
lists some Cloudflare outbound IPs as ASN 1 (unknown), and the CDN then refuses
the file (403, or headers with no bytes). All fetches of one Worker request
leave through the same outbound IP (checked: parallel fetches get the same
answer), so more tries inside one request do not help. The Worker resolves the
page itself, checks the link's ASN and waits for the first byte. When the
outbound IP is not usable, `/play` redirects (307) to a new request (up to 12
times) so the player gets a new outbound IP, then returns 502.

### Streams: adblocktape.wiki (Streamtape)

Some video pages embed `https://adblocktape.wiki/e/<code>` instead of voe.
This is a Streamtape clone with one MP4 file per video. The embed page sets its
`get_video` link with a small string expression on the hidden `#botlink`
element; the Worker reads that link (no JS execution), follows the 302 to the
tapecontent CDN file and proxies the bytes through `/play/<id>/auto.mp4`. The
stream list shows one entry: `Auto · H.264`.

Streamtape locks the CDN file to the IP address that loaded the embed page.
The Cloudflare Worker loads `adblocktape.wiki` (a Cloudflare zone) over its
IPv6 address (Cloudflare AS132892), but reaches the tapecontent CDN (outside
Cloudflare) over IPv4 (Cloudflare AS13335). The CDN answers those fetches with
403 (`This download link is not for you (132892,13335)`), and retries do not
change this.

Playback through the relay (`relay/server.mjs`): run the relay on a server
outside Cloudflare with one fixed IP, for example a small VPS in Canada. The
relay loads the embed, the `get_video` gate and the CDN file from that one IP,
so the CDN accepts the file. It caches the file address for 10 minutes, so
Range requests (seeks) are fast. The Worker calls the relay for adblocktape
playback when the secrets `RELAY_URL` and `RELAY_SECRET` are set. Without them
the stream entry still appears, but `/play` returns 502 for adblocktape
titles.

Run the relay with Docker:

```bash
docker build -t bb-relay relay/
docker run -d --name bb-relay --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -e RELAY_SECRET=<long-random-key> bb-relay
```

Put an HTTPS reverse proxy (for example Caddy) in front of `127.0.0.1:8080`.
The relay accepts only adblocktape/Streamtape hosts and needs the
`x-relay-key` header (`/tape?embed=<url>` with an optional `Range` header).
`/health` answers without a key.

### Seeking

Direct entries: the player fetches the HLS playlist, segments or MP4 ranges
itself, so a seek is a normal player Range request to the CDN with no Worker
round trip (sub-second when the network is accepted).

Proxy entries (`/play`): the media address that worked for a request is kept for 10 minutes: in Worker
memory, then in the colo Cache API (shared by all isolates of one Cloudflare
location). The next Range request (a seek) tries that address first, so it
needs only one media fetch on a new connection: no video page load, no voe
page load and no resolve. A fresh resolve runs only when there is no saved
address, or after 8 hops with it failed (a stale link, for example). Each
media fetch must send its first byte within 1.3 seconds; a fetch that only
sends headers is cancelled and the request redirects at once. A refused link
answers 403 in about 0.2 seconds, so one bad hop is cheap.
When a stream stops sending bytes, the Worker reconnects for the missing byte
window, so the player keeps one normal 206 response. If a CDN ignores the
Range header and answers 200 with the whole file, the Worker skips the bytes
before the requested position and returns a normal 206 window (`Content-Range`,
`Content-Length`).

### What the Worker cannot fix

voe's ASN check and Streamtape's IP lock both fail for some Cloudflare outbound
IPs, and a Worker cannot choose its outbound IP. Measured for voe: about 1 in 5
outbound connections is accepted for the media file. A seek therefore usually
needs a few redirects (each one a new connection): expected about 3 to 5
seconds, and up to 12 hops (about 10 seconds) before 502. Without the relay
secrets, adblocktape titles return 502. A relay on one fixed IP outside
Cloudflare fixes both.

## Secrets (repository settings)

| Secret | Used by | What it is |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | deploy workflow | Cloudflare API token (Workers Scripts: Edit) |
| `CLOUDFLARE_ACCOUNT_ID` | deploy workflow | Cloudflare account ID |
| `GH_DISPATCH_TOKEN` | deploy workflow -> Worker secret | Fine-grained GitHub token for this repo: Actions write, Contents read and write |
| `RELAY_URL` | deploy workflow -> Worker secret | Optional. Public HTTPS base URL of the relay (for example `https://<ip>.sslip.io`) |
| `RELAY_SECRET` | deploy workflow -> Worker secret | Optional. Key shared with the relay (`RELAY_SECRET`) |

`GH_DISPATCH_TOKEN` lets the Worker cron start the scrape workflow and lets the
Worker write the stream cache to `data/streams/bv/`. Without it the addon
still works; the stream cache is just not saved.

`RELAY_URL` and `RELAY_SECRET` turn on adblocktape playback through the relay.
Without them the addon still works; adblocktape titles show a stream entry but
return 502 on play.

## Local checks

```bash
python3 scraper/scrape.py --limit-pages 3   # quick test into data/
node --input-type=module --check < worker/src/index.js
```

Deploy is done by `.github/workflows/deploy-worker.yml` on every push that
touches `worker/`. The Worker URL is
`https://bestbondage-nuvio.<your-workers-subdomain>.workers.dev`.
