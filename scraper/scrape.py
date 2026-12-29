#!/usr/bin/env python3
"""Scrape bestbondagevideos.com catalogs into static JSON files under data/.

The site is WordPress (WP-Script theme) and its public REST API returns the
whole library in pages of 100:
  /wp-json/wp/v2/posts   every video: title, slug, link, date, tags, thumbnail
  /wp-json/wp/v2/tags    every tag: id, name, slug

Catalogs:
  bv-home                every video, newest first (no duplicates)
  bv-tag-<slug>          every tag listed on https://bestbondagevideos.com/tags/
                         that has at least one video (all videos, no limit,
                         alphabetical)
A video that has more than one tag is listed once in each of its tag catalogs
and once in Home. It is never listed twice in the same catalog.

The WP tag list also holds thousands of actress/performer names. Those are NOT
genres: the tag page (/tags/) is the source of truth for which tags are genres,
so only its slugs become tag catalogs.

Data layout (committed by the GitHub Actions workflow):
  data/catalogs.json              list of catalogs: id, name, url, count
  data/catalog/<id>.json          {id, name, url, items: [{i, t, o, d}]}
  data/meta/bv/<bucket>.json      shard of: item id -> {p: pageURL, c: [catalog ids], t, o, d}
  data/search/bv/<key>.json       shard of unique videos for title search

The meta shards are keyed by the last two digits of the video number. The
search shards are keyed by the first two letters of each title word (common
stop words are skipped). Each search row is [video number, title, poster].
So one search or play request reads only a small file.

Video pages are NOT fetched here. Streams are resolved later, only for the
title the user clicks.
"""

from __future__ import annotations

import html as html_lib
import json
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

SITE = "https://bestbondagevideos.com"
API = f"{SITE}/wp-json/wp/v2"
HOME_URL = f"{SITE}/"
TAGS_URL = f"{SITE}/tags/"
POST_FIELDS = "id,slug,link,title,tags,date,featured_media,_links,_embedded"
TAG_FIELDS = "id,name,slug,count"
PER_PAGE = 100
MAX_WORKERS = 6
TIMEOUT = 60
RETRIES = 4

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
CATALOG_DIR = DATA / "catalog"
META_DIR = DATA / "meta"
SEARCH_DIR = DATA / "search"
SITE_PREFIX = "bv"
SEARCH_KEY_LEN = 2
# Must stay the same as STOP_WORDS in worker/src/index.js.
STOP_WORDS = frozenset(
    "the a an and or of in on at to for with from by as is are was were be been "
    "being it its this that these those he she his her him they them their we our "
    "you your i me my not no but so if then than too very just can will do does "
    "did have has had what when where who how all any out up down off over under into".split()
)

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": UA,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
}


def log(message: str) -> None:
    print(message, flush=True)


def fetch_json(url: str, retries: int = RETRIES):
    """GET a JSON document. Returns (data, headers). Retries on transient errors."""
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            request = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                body = response.read()
                return json.loads(body), response.headers
        except urllib.error.HTTPError as error:
            last_error = error
            # 4xx other than 429 will not get better by retrying.
            if 400 <= error.code < 500 and error.code != 429:
                break
        except Exception as error:  # noqa: BLE001
            last_error = error
        if attempt < retries:
            time.sleep(2 * attempt)
    raise RuntimeError(f"fetch failed: {url}: {last_error}")


def total_pages(headers) -> int:
    try:
        return max(1, int(headers.get("X-WP-TotalPages") or 1))
    except (TypeError, ValueError):
        return 1


def clean_text(value: str) -> str:
    text = html_lib.unescape(re.sub(r"<[^>]+>", " ", value or ""))
    return re.sub(r"\s+", " ", text).strip()


def parse_created(date_text: str) -> int:
    try:
        stamp = datetime.strptime((date_text or "")[:19], "%Y-%m-%dT%H:%M:%S")
        return int(stamp.replace(tzinfo=timezone.utc).timestamp())
    except ValueError:
        return 0


# ------------------------------------------------------------------- tags

def fetch_all_tags() -> list[dict]:
    """Every WP tag (all pages, no limit)."""
    first, headers = fetch_json(f"{API}/tags?per_page={PER_PAGE}&page=1&_fields={TAG_FIELDS}")
    pages = total_pages(headers)
    pages_data: dict[int, list] = {1: first}

    def load(page: int):
        if page in pages_data:
            return page, pages_data[page]
        rows, _ = fetch_json(f"{API}/tags?per_page={PER_PAGE}&page={page}&_fields={TAG_FIELDS}")
        return page, rows

    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        for page, rows in pool.map(load, range(1, pages + 1)):
            pages_data[page] = rows

    tags: list[dict] = []
    seen: set[int] = set()
    for page in range(1, pages + 1):
        for row in pages_data.get(page) or []:
            tag_id = row.get("id")
            if not isinstance(tag_id, int) or tag_id in seen:
                continue
            seen.add(tag_id)
            slug = str(row.get("slug") or "").strip().lower()
            name = clean_text(str(row.get("name") or ""))
            if not slug or not name:
                continue
            tags.append(
                {
                    "id": tag_id,
                    "slug": slug,
                    "name": name,
                    "count": int(row.get("count") or 0),
                    "url": f"{SITE}/tag/{slug}/",
                }
            )
    return tags


def fetch_site_tag_slugs() -> list[str]:
    """Tag slugs shown on the site's Tags page (https://bestbondagevideos.com/tags/).

    The page is one HTML page with a link to /tag/<slug>/ for every genre tag.
    Only these tags are genres; the WP tag list also has actress names.
    """
    last_error: Exception | None = None
    for attempt in range(1, RETRIES + 1):
        try:
            request = urllib.request.Request(TAGS_URL, headers=HEADERS)
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                page = response.read().decode("utf-8", "replace")
            slugs: list[str] = []
            for match in re.finditer(r'href="[^"]*/tag/([a-z0-9-]+)/"', page, re.I):
                slug = match.group(1).lower()
                if slug not in slugs:
                    slugs.append(slug)
            return slugs
        except Exception as error:  # noqa: BLE001
            last_error = error
        if attempt < RETRIES:
            time.sleep(2 * attempt)
    raise RuntimeError(f"fetch failed: {TAGS_URL}: {last_error}")


# ------------------------------------------------------------------ posts

def poster_from_post(post: dict) -> str:
    media = (post.get("_embedded") or {}).get("wp:featuredmedia") or []
    if not isinstance(media, list) or not media:
        return ""
    item = media[0] if isinstance(media[0], dict) else {}
    if item.get("code"):
        return ""
    sizes = ((item.get("media_details") or {}).get("sizes") or {})
    for key in ("medium_large", "large", "1536x1536", "medium", "thumbnail"):
        entry = sizes.get(key)
        if isinstance(entry, dict) and entry.get("source_url"):
            return str(entry["source_url"])
    source = item.get("source_url")
    return str(source) if source else ""


def post_to_item(post: dict) -> dict | None:
    post_id = post.get("id")
    if not isinstance(post_id, int):
        return None
    title_field = post.get("title")
    title = clean_text(str(title_field.get("rendered") if isinstance(title_field, dict) else title_field or ""))
    link = str(post.get("link") or "")
    if not title or not link:
        return None
    tag_ids: list[int] = []
    for value in post.get("tags") or []:
        if isinstance(value, int) and value not in tag_ids:
            tag_ids.append(value)
    return {
        "id": f"{SITE_PREFIX}-video-{post_id}",
        "number": post_id,
        "title": title,
        "poster": poster_from_post(post),
        "created": parse_created(str(post.get("date") or "")),
        "pageURL": link,
        "tag_ids": tag_ids,
    }


def fetch_all_posts(limit_pages: int | None = None) -> tuple[list[dict], int]:
    """Every video post (all pages, no limit). Returns (items, failed_pages)."""
    first, headers = fetch_json(f"{API}/posts?per_page={PER_PAGE}&page=1&_embed=wp:featuredmedia&_fields={POST_FIELDS}")
    pages = total_pages(headers)
    if limit_pages:
        pages = min(pages, limit_pages)
    pages_data: dict[int, list] = {1: first}
    failed = 0

    def load(page: int):
        if page in pages_data:
            return page, pages_data[page], None
        try:
            rows, _ = fetch_json(f"{API}/posts?per_page={PER_PAGE}&page={page}&_embed=wp:featuredmedia&_fields={POST_FIELDS}")
            return page, rows, None
        except Exception as error:  # noqa: BLE001
            return page, [], error

    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        for page, rows, error in pool.map(load, range(1, pages + 1)):
            if error is not None:
                failed += 1
                log(f"WARN posts page {page} failed: {error}")
                continue
            pages_data[page] = rows

    items: list[dict] = []
    seen: set[str] = set()
    for page in range(1, pages + 1):
        for post in pages_data.get(page) or []:
            item = post_to_item(post)
            if not item or item["id"] in seen:
                continue
            seen.add(item["id"])
            items.append(item)
    items.sort(key=lambda item: (-item["created"], -item["number"]))
    return items, failed


# --------------------------------------------------------------- sharding

def write_if_changed(path: Path, obj) -> bool:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n"
    if path.exists() and path.read_text(encoding="utf-8") == text:
        return False
    path.write_text(text, encoding="utf-8")
    return True


def write_shards(directory: Path, shards: dict, wrap) -> int:
    """Write one JSON file per shard and delete shard files no longer used."""
    directory.mkdir(parents=True, exist_ok=True)
    names = set()
    written = 0
    for key, value in shards.items():
        name = f"{key}.json"
        names.add(name)
        if write_if_changed(directory / name, wrap(value)):
            written += 1
    for stale in directory.glob("*.json"):
        if stale.name not in names:
            stale.unlink()
            log(f"removed stale shard {stale.parent.name}/{stale.name}")
    return written


def meta_bucket(item_id: str) -> str:
    """Bucket for the meta shard: the last two digits of the video number."""
    match = re.search(r"(\d{2})$", item_id)
    return match.group(1) if match else "xx"


def search_keys(title: str) -> set[str]:
    """Search shard keys for a title: first two letters of each content word."""
    words = re.split(r"[^a-z0-9]+", (title or "").lower())
    return {
        word[:SEARCH_KEY_LEN]
        for word in words
        if len(word) >= SEARCH_KEY_LEN and word not in STOP_WORDS
    }


def catalog_item(item: dict) -> dict:
    """Compact catalog row: i = id, t = title, o = poster, d = created."""
    return {"i": item["id"], "t": item["title"], "o": item["poster"], "d": item["created"]}


def main() -> int:
    limit_pages = None
    if len(sys.argv) > 2 and sys.argv[1] == "--limit-pages":
        limit_pages = int(sys.argv[2])

    site_tag_slugs = set(fetch_site_tag_slugs())
    if not site_tag_slugs:
        raise RuntimeError(f"no tags found on {TAGS_URL}; not writing partial data")
    all_tags = fetch_all_tags()
    # Only tags listed on the site's Tags page become genre catalogs. Performer
    # names are WP tags too, but they must not show up in the genre dropdown.
    tags = [tag for tag in all_tags if tag["slug"] in site_tag_slugs]
    missing = sorted(site_tag_slugs - {tag["slug"] for tag in tags})
    if missing:
        log(f"WARN {len(missing)} site tag(s) not in WP tags: {', '.join(missing)}")
    items, failed = fetch_all_posts(limit_pages)
    if not items:
        raise RuntimeError("no videos fetched")
    if failed and len(items) < 100:
        raise RuntimeError(f"too many failed pages ({failed}) and almost no data")
    if limit_pages is None and failed:
        # A partial library would drop videos from Home and tag catalogs, so
        # stop here and keep the previous commit instead.
        raise RuntimeError(f"{failed} posts page(s) failed; not writing partial data")

    # Tag catalogs: every tag that has at least one video, alphabetical.
    tag_by_id = {tag["id"]: tag for tag in tags}
    members: dict[str, list[dict]] = {}
    for item in items:
        for tag_id in item["tag_ids"]:
            tag = tag_by_id.get(tag_id)
            if not tag:
                continue
            catalog_id = f"{SITE_PREFIX}-tag-{tag['slug']}"
            members.setdefault(catalog_id, []).append(item)

    tag_catalogs = []
    for catalog_id, rows in members.items():
        slug = catalog_id[len(f"{SITE_PREFIX}-tag-"):]
        tag = next((t for t in tags if t["slug"] == slug), None)
        if not tag:
            continue
        # Safety: no video twice in the same tag catalog.
        unique: list[dict] = []
        seen: set[str] = set()
        for row in rows:
            if row["id"] in seen:
                continue
            seen.add(row["id"])
            unique.append(row)
        unique.sort(key=lambda item: (-item["created"], -item["number"]))
        tag_catalogs.append({"id": catalog_id, "name": tag["name"], "url": tag["url"], "items": unique})
    tag_catalogs.sort(key=lambda entry: (entry["name"].casefold(), entry["id"]))

    catalogs = [{"id": f"{SITE_PREFIX}-home", "name": "Home", "url": HOME_URL, "items": items}]
    catalogs += tag_catalogs

    # Enforce the rule on every catalog: each video id appears at most once.
    for catalog in catalogs:
        unique: list[dict] = []
        seen: set[str] = set()
        for item in catalog["items"]:
            if item["id"] in seen:
                continue
            seen.add(item["id"])
            unique.append(item)
        catalog["items"] = unique

    output_catalogs = []
    kept_ids = set()
    meta_shards: dict[str, dict] = {}
    search_items: dict[str, dict] = {}

    for catalog in catalogs:
        kept_ids.add(catalog["id"])
        rows = catalog["items"]
        write_if_changed(
            CATALOG_DIR / f"{catalog['id']}.json",
            {
                "id": catalog["id"],
                "name": catalog["name"],
                "url": catalog["url"],
                "items": [catalog_item(item) for item in rows],
            },
        )
        output_catalogs.append(
            {"id": catalog["id"], "name": catalog["name"], "url": catalog["url"], "count": len(rows)}
        )
        for item in rows:
            bucket = meta_shards.setdefault(meta_bucket(item["id"]), {})
            entry = bucket.setdefault(
                item["id"],
                {
                    "p": item["pageURL"],
                    "c": [],
                    "t": item["title"],
                    "o": item["poster"],
                    "d": item["created"],
                },
            )
            if catalog["id"] not in entry["c"]:
                entry["c"].append(catalog["id"])
            entry["t"] = item["title"]
            entry["o"] = item["poster"]
            search_items.setdefault(item["id"], item)

    # Remove catalog files that are no longer listed.
    if CATALOG_DIR.exists():
        for stale in CATALOG_DIR.glob("*.json"):
            if stale.stem not in kept_ids:
                stale.unlink()
                log(f"removed stale catalog {stale.name}")

    search_shards: dict[str, list[list]] = {}
    for item in search_items.values():
        row = [item["number"], item["title"], item["poster"]]
        for key in search_keys(item["title"]):
            search_shards.setdefault(key, []).append(row)
    for rows in search_shards.values():
        rows.sort(key=lambda row: (row[1], row[0]))

    meta_shards = {key: dict(sorted(rows.items())) for key, rows in sorted(meta_shards.items())}

    write_if_changed(DATA / "catalogs.json", output_catalogs)
    write_shards(META_DIR / SITE_PREFIX, meta_shards, lambda rows: {"items": rows})
    write_shards(SEARCH_DIR / SITE_PREFIX, search_shards, lambda rows: {"items": rows})

    total = sum(c["count"] for c in output_catalogs)
    biggest = max((len(v) for v in search_shards.values()), default=0)
    log(
        f"OK {len(output_catalogs)} catalogs, {total} catalog entries, "
        f"{len(search_items)} unique videos, {len(search_shards)} search shards "
        f"(largest {biggest} items), {failed} failed page(s)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
