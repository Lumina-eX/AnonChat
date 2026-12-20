# Link previews

Chat messages turn `http` and `https` URLs into links and show a compact
preview card for the first one. This page describes what is previewed, the
limits, and how the server fetches metadata safely.

## Which URLs are linked and previewed

- Only absolute `http:` and `https:` URLs with a host, without user name or
  password, and at most 2,048 characters long.
- `javascript:`, `data:`, `file:`, `ftp:`, `vbscript:` and relative URLs are
  never linked or previewed. They stay plain text.
- A URL runs until whitespace, `<`, `>` or `"`. Trailing `.,;:!?` and
  unbalanced `)`, `]`, `}` or `'` are not part of the link.
- Message content is stored HTML-escaped. The link `href` decodes the five
  stored entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#x27;`); the visible
  text is unchanged.
- Up to 20 links per message are clickable; extra URLs stay plain text.
- No preview is requested while a message is still sending.

Detection lives in `lib/link-preview/urls.ts`.

## Limit per message

**One preview per message** (`MAX_PREVIEWS_PER_MESSAGE = 1` in
`lib/link-preview/urls.ts`). Every URL is clickable, but only the first safe,
unique URL requests a preview. Change the constant to allow more.

## API

`GET /api/link-preview?url=<encoded url>` (Node.js runtime, login required).

| Case | Response |
|---|---|
| No session | `401` |
| Missing `url`, or not an allowed http(s) URL | `400 { "error": "…" }` |
| More than 20 uncached lookups per minute for the same user | `429` with `Retry-After: 60` |
| Valid URL | `200` with one of the two shapes below |

```json
{ "status": "ok", "url": "https://example.com/", "hostname": "example.com", "title": "…", "description": "…", "siteName": "…", "image": "https://…" }
{ "status": "unavailable", "url": "https://example.com/", "reason": "blocked" }
```

`reason` is one of `blocked`, `timeout`, `not_html`, `too_large`,
`http_error`, `too_many_redirects`, `no_metadata` or `invalid_url`.
`siteName` and `image` are optional. The response never contains HTML.

Unexpected errors return `unavailable` with `http_error` and are logged with
the host only, never the full URL.

## SSRF protections

The fetcher (`lib/link-preview/fetch-metadata.ts`) uses `node:http` and
`node:https` directly, so the IP address is checked on the same connection
that is opened.

- **Before connecting:** the URL must pass the rules above, use port 80 or
  443 (explicit or default), and the host must not be `localhost`,
  `*.localhost`, `*.local`, `*.internal` or a blocked IP literal.
- **At connect time:** a custom `lookup` resolves every address
  (`dns.lookup(host, { all: true })`). If **any** address is blocked the
  request fails with `blocked`. Because the socket connects to the address
  that was checked, DNS rebinding cannot swap in a private IP. The connected
  remote address is checked again.
- **Redirects:** followed manually, at most **3**. Each `Location` is resolved
  against the previous URL and validated again; a 4th redirect returns
  `too_many_redirects`.
- **Timeout:** **5 s** total across all hops, connection and reading included.
- **Content type:** only `text/html` and `application/xhtml+xml`; anything
  else returns `not_html`.
- **Size:** reads at most **512 KB** and then closes the connection; stops
  earlier once `</head>` is read. A declared `Content-Length` above **5 MB**
  returns `too_large` without reading.
- **Status:** anything outside 2xx/3xx returns `http_error`.
- **Request headers:** `User-Agent: AnonChatLinkPreview/1.0`,
  `Accept: text/html,application/xhtml+xml`, `Accept-Encoding: identity` (no
  decompression), and no cookies.

### Blocked ranges

IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`,
`169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`,
`192.88.99.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`,
`203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4` (includes `255.255.255.255`).

IPv6: `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`, `ff00::/8`,
`2001:db8::/32`, `100::/64`.

IPv4 addresses embedded in IPv6 (`::ffff:a.b.c.d`, `::a.b.c.d` and
`64:ff9b::/96`) are extracted and checked against the IPv4 list. Invalid
addresses are treated as blocked. See `lib/link-preview/ip.ts`.

## Metadata

`lib/link-preview/parse-metadata.ts` reads the `<head>` only: `og:title`,
`og:description`, `og:image`, `og:site_name`, `twitter:title`,
`twitter:description`, `twitter:image`, `<meta name="description">` and
`<title>` (Open Graph first, then Twitter, then plain HTML). Entities are
decoded, tags are stripped and whitespace is collapsed. Titles are cut at
120 characters and descriptions at 240, ending in `…`. A page without title
and description returns `no_metadata`.

## Cache and rate limit

- Server cache in memory: up to 500 URLs (LRU). `ok` results live 1 hour,
  `unavailable` results 10 minutes. Responses send
  `Cache-Control: private, max-age=600`.
- Rate limit in memory: 20 uncached lookups per minute per user. Cached
  results do not count.
- Both are per server instance. On Vercel they are not shared between
  instances; they stop basic abuse without adding a shared store.
- The browser keeps one request per URL, so several bubbles with the same
  link make a single request. Client requests time out after 8 seconds.

## Images and privacy

- Images must be `https:` URLs of at most 2,048 characters. Relative images
  are resolved against the final page URL.
- The server never downloads images. The reader's browser loads them with
  `referrerPolicy="no-referrer"` and `loading="lazy"`, which still shows the
  reader's IP address to the image host. An image proxy through the same safe
  fetcher could remove that; dropping `image` from the response disables
  images entirely.
- A broken image is removed and the card stays readable.

## Hiding a preview

The card has a "Hide link preview" button (keyboard reachable). Hidden
message ids are stored per device in `localStorage` under
`anonchat.hiddenLinkPreviews.v1` (newest 500 ids). Hiding never changes the
message text or the database, and a hidden preview is not requested again.

## Failure behavior

Loading shows a small skeleton. Any failure (unavailable, timeout, rate
limit, malformed response) renders no card; the link in the message text
stays clickable.
