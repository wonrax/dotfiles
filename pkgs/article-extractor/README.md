# article-extractor

Turns an article URL into a small, clean HTML document for KOReader. It also
holds the KOReader user patch that lets Gota read bookmarks that have no
Raindrop web copy (free accounts).

## Service

```
GET /extract?url=<encoded http(s) url>   200 text/html; charset=utf-8
GET /healthz                             200 ok
```

Errors come back as one line of plain text:

- `400`: the URL is invalid or unsupported.
- `403`: the target resolves to a private, loopback, link-local or tailnet
  address.
- `422`: the page is not HTML, is too big, or nothing readable could be
  extracted (often a paywall).
- `502` or `504`: the upstream fetch failed or timed out.

How a page is fetched:

1. Firecrawl `/v2/scrape` returns the JavaScript-rendered `rawHtml` (only if
   `FIRECRAWL_API_KEY` is set).
2. If Firecrawl errors, runs out of credits or times out, the service fetches
   the page directly. It sends a browser User-Agent, follows up to 5
   redirects, decodes gzip, brotli and deflate, enforces `MAX_BYTES` and
   `TIMEOUT_S`, and checks the address of every connection it opens.
3. go-readability extracts the article, and relative links and image URLs are
   resolved against the final URL. The result is cached on disk for
   `CACHE_TTL_H`, so reopening an article doesn't use another Firecrawl
   credit.

Response header `X-Extractor-Source` says where the HTML came from:
`firecrawl`, `direct` or `cache`.

| env | default |
|---|---|
| `LISTEN_ADDR` | `127.0.0.1:8787` |
| `FIRECRAWL_API_KEY` | unset (direct fetch only) |
| `FIRECRAWL_URL` / `FIRECRAWL_TIMEOUT_S` | `https://api.firecrawl.dev` / `30` |
| `MAX_BYTES` / `TIMEOUT_S` / `MAX_REDIRECTS` | 10 MiB / `20` / `5` |
| `CACHE_DIR` / `CACHE_TTL_H` | systemd `CacheDirectory` / `168` |
| `MIN_TEXT_CHARS` | `300` |
| `INLINE_IMAGES` | on (`0` to keep remote `src`) |
| `IMAGE_MAX_DIM` / `IMAGE_QUALITY` | `1200` px / JPEG `70` |
| `IMAGE_MAX_COUNT` / `IMAGE_BUDGET_BYTES` / `IMAGE_TIMEOUT_S` | `60` / 12 MiB / `20` |

### Images

KOReader's HTML renderer (CREngine) never downloads remote images; it only
shows images embedded as `data:` URIs. So the extractor:

- downloads every article image, sending the page as `Referer`;
- shrinks it to `IMAGE_MAX_DIM`;
- re-encodes it as JPEG, or PNG when it has transparency;
- embeds the result in the HTML.

SVGs are embedded as they are: KOReader renders them with lunasvg. An image
that can't be fetched is replaced with its `[alt text]`, so you don't get an
empty placeholder box.

```bash
nix develop ./pkgs/article-extractor -c go test ./...
nix build ./pkgs/article-extractor
```

On pumpkin it's enabled by `hosts/pumpkin/article-extractor.nix` and listens
on `tailscale0:8787`.

## Gota patch

Copy `koreader/2-gota-live-fetch.lua` to `koreader/patches/` on the device.
Gota itself stays unmodified. The patch adds
Gota > Configuration > Live fetch, with these defaults:

- extractor: `http://pumpkin:8787`
- proxy: `http://127.0.0.1:1056`, which is tailscaled's userspace HTTP proxy
  on the Kobo

```bash
luajit koreader/test_live_fetch.lua /path/to/gota.koplugin
```
