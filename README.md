# torrent-resolve

Resolves torrent metadata from a magnet URI, a raw v1 infohash, or an HTTPS `.torrent` URL. You
get back the name, infohash, total size, file list, private flag, and the trackers it used.
Creation date comes back too, but only for `.torrent` files. See below for why.

It downloads no pieces and runs no swarm, and writes nothing to disk unless you ask for a DHT
cache file. `bittorrent-dht` is its only dependency. The tracker client, the code that fetches
metadata from peers (BEP 9) and the parsers are its own.

## Install

```
npm install torrent-resolve
```

Node 22 or newer. Global `fetch` is used for `.torrent` URLs only.

## Usage

```js
import { resolve, resolveTorrentFile, resolveMagnet, resolveInfoHash, parseMagnet, shutdownSharedDht, configure } from 'torrent-resolve'

// An HTTPS .torrent URL. The only input that can give you `created`.
const a = await resolveTorrentFile('https://example.com/some.torrent')
// { name, infoHash, created: Date | null, length, files, private, trackers }

// A magnet URI. No `created` key at all.
const b = await resolveMagnet('magnet:?xt=urn:btih:...', { timeoutSeconds: 120 })
// { name, infoHash, length, files, private, trackers }

// A bare infohash. Trackers are required, since a hash carries none of its own.
const c = await resolveInfoHash('08ada5a7a6183aae1e09d831df6748d566095a10', {
  trackers: ['udp://tracker.opentrackr.org:1337/announce'],
  timeoutSeconds: 120,
})

// Takes any of the three and routes it.
const d = await resolve(input, opts)

// Any lookup or download can be cancelled with `signal`.
const controller = new AbortController()
const pending = resolveMagnet('magnet:?xt=urn:btih:...', { signal: controller.signal })
controller.abort() // `pending` rejects at once, with the signal's reason

// What a magnet says, without looking it up. Synchronous.
const e = parseMagnet('magnet:?xt=urn:btih:...')
// { infoHash, trackers, untrustedName }

// Optional. The most peer connections open at once, over the whole program. 1,000 by default.
configure({ maxConnections: 1000 })

// Optional. The most peers used of one reply of a tracker or DHT node, 200 by default. Once set,
// trackers are also asked for that many, instead of 50.
configure({ maxPeersPerReply: 500 })

// Optional. Closes the shared DHT socket so a one-shot script can exit.
await shutdownSharedDht()
```

### What you get back

Real output, from Sintel — the Blender Foundation's open movie.

```js
await resolveTorrentFile('https://webtorrent.io/torrents/sintel.torrent')
```
```js
{
  name: 'Sintel',
  infoHash: '08ada5a7a6183aae1e09d831df6748d566095a10',
  created: 2017-03-30T23:30:37.000Z,          // Date, or null
  length: 129302391,
  files: [
    { path: 'Sintel/Sintel.de.srt', name: 'Sintel.de.srt', length: 1652, offset: 0 },
    { path: 'Sintel/Sintel.mp4', name: 'Sintel.mp4', length: 129241752, offset: 7884 },
    // ...9 more
  ],
  private: false,
  trackers: [
    'udp://tracker.leechers-paradise.org:6969',
    'udp://tracker.coppersurfer.tk:6969',
    // ...6 more, as embedded in the file
  ]
}
```

The same torrent as a magnet:

```js
await resolveMagnet('magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=...')
```
```js
{
  name: 'Sintel',                              // from the verified info dict, not the dn param
  infoHash: '08ada5a7a6183aae1e09d831df6748d566095a10',
  length: 129302391,
  files: [ /* identical to above */ ],
  private: false,
  trackers: [                                  // the merged, denylist-filtered list actually used
    'udp://tracker.opentrackr.org:1337/announce',
    'udp://tracker.torrent.eu.org:451/announce',
    'udp://open.stealth.si:80/announce'
  ]
}
```

Note there is no `created` key at all, not a `null` one. `name`, `infoHash`, `length`, `files`
and `private` are the same as from the `.torrent`, which is the point: the magnet's `dn` said
`Sintel` and so does the result, but the result is the one that was checked.

`files[].path` is always forward-slash separated, on every platform, whatever host you happen to
run on. A `\` in the torrent's names separates like `/`. Empty parts and `.` are dropped, and `..`
removes the part before it. It can remove the torrent's own name, but never climbs above the start,
so a path stays inside the folder you join it to. A file with an empty path gets the torrent's name
as its `path`, and after enough `..` a `path` can be empty. One that starts with a drive letter
gets `./` in front, as in `./C:/x`, so that on Windows `path.resolve(folder, path)` stays inside the
folder. `name`, of the torrent and of each file, is as the torrent wrote it and can hold `..` or
slashes: build file paths from `path`.

### Reading a magnet without a lookup

```js
parseMagnet('magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce')
```
```js
{
  infoHash: '08ada5a7a6183aae1e09d831df6748d566095a10',
  trackers: [ 'udp://tracker.opentrackr.org:1337/announce' ],
  untrustedName: 'Sintel'                      // the dn param, unverified
}
```

Nothing is looked up, so `untrustedName` and `trackers` are whatever the author of the link typed:
don't store or show the name as the torrent's own. `trackers` has every different one in the link,
while `resolveMagnet` uses at most 100 of them. Don't pass them back as `opts.trackers`, which are
trusted as your own (see [Which addresses it connects to](#which-addresses-it-connects-to)). Give
the link to `resolveMagnet` instead. `parseMagnet` takes `magnet:` and
`stream-magnet:` links, not a bare infohash, and throws `TorrentResolveError` for one it can't read.
Like `resolveMagnet`, it skips a parameter whose value has an `=` that isn't written as `%3D`.

### Options for `resolveMagnet`, `resolveInfoHash` and `resolve`

| option | default | |
|---|---|---|
| `trackers` | `[]`, but required and non-empty for `resolveInfoHash` | extra announce URLs, merged with the magnet's own |
| `denylist` | `[]` | announce URLs to drop from the merged list. Whole URL, ignoring case and surrounding spaces |
| `timeoutSeconds` | `600` | total budget for the whole attempt |
| `signal` | none | an `AbortSignal` that cancels the call |
| `dhtCacheFile` | off | path to persist the DHT routing table across restarts. Counts only on the call that starts the DHT |
| `dhtBootstrapNodes` | `[]` | extra `{host, port}` nodes to seed the routing table. Counts only on the call that starts the DHT |
| `userAgent` | `qBittorrent/5.2.3` | sent to HTTP trackers and HTTPS servers |

### Options for `resolveTorrentFile`, and for `resolve` with a URL

| option | default | |
|---|---|---|
| `maxBytes` | 4 MB | the largest download accepted |
| `fetchTimeoutMs` | `30000` | time limit for the whole download |
| `signal` | none | an `AbortSignal` that cancels the call |
| `userAgent` | `qBittorrent/5.2.3` | sent to the server |

`signal` works as in `fetch`: the call rejects at once with the signal's own reason.

### Calls that share a search

Calls for the same torrent with equal trackers and `userAgent` share one search while it is young:
for 60 seconds from its start, or 15 if nobody has named a peer yet. A call that joins doesn't ask
the trackers again. Changing what `configure` sets for addresses, for peers per reply or for names
of peers ends the joining of earlier searches. Each call gets its own copy of the result and keeps
its own time limit, and cancelling one leaves the others running.

## Why magnets have no `created`

BEP 9 only transfers the torrent's `info` dictionary. `creation date` sits outside it, in the
`.torrent` envelope, so peers never send it. Magnet URIs have no standard field for it either.

There is no honest source for it on that path, so `resolveMagnet` and `resolveInfoHash` results
have no `created` key at all. Returning `null` would imply we looked and the torrent didn't have
one. Only `resolveTorrentFile` can populate it, because a real `.torrent` file has the envelope.

## The other fields

These all live inside the `info` dictionary, so both paths return them.

`length` is the total size in bytes. A torrent is refused if a file's length is not written as a
whole number, is negative, or is too large for a JavaScript number to hold exactly, alone or in the
total. So is one whose names and paths add up to more than 16 MB. A magnet's metadata can be at
most 10 MB; a larger one is never downloaded, and the call times out.

`created`, on `.torrent` results, is `null` if the file has no date, or one that is 0, not a
number, or too large for `Date`.

`files` is `{ path, name, length, offset }[]`, one entry per file. A single-file torrent still
gets a one-element array.

`private` is the BEP 27 flag. It's informational. You only learn it after the metadata has
arrived, which means DHT and trackers have already done their work by then, so nothing in this
library changes behavior based on it.

`trackers` is the list made for discovery: the magnet's own announce URLs plus `opts.trackers`,
minus `opts.denylist` and anything that is not an `http:`, `https:`, `udp:`, `ws:` or `wss:` URL.
It records what was meant to be asked, not what answered: there is no liveness filtering, `ws:` and
`wss:` trackers are listed but never asked, and so is one at an address that is refused. At most 100
of the magnet's own URLs are used. The ones you pass in are only dropped if denylisted or not a
tracker URL, and are listed the way you wrote them. On `resolveTorrentFile` it's just the announce
list embedded in the file.

## Trust model

A magnet's `dn` parameter is whatever the person who wrote the link typed, so it never becomes
the returned `name`. The `name` always comes from the `info` dictionary fetched from a peer,
whose SHA-1 is checked against the infohash before anything in it is used.

`dn` is handed on in only two places, and the property name in both says what it is:
`TorrentTimeoutError.untrustedName`, a best-effort fallback attached when resolution times out
having found nothing, and the `untrustedName` that `parseMagnet` returns.

Only v1 infohashes work: 40 hex characters, or in a magnet also the 32-character base32 form. A
magnet with nothing but a v2 hash (`urn:btmh:`) is refused. A hybrid one is found by its v1
infohash.

## What it does on the network

**A UDP socket stays open for the life of the process.** The first `resolveMagnet` or
`resolveInfoHash` call creates a shared DHT instance and keeps it. Later calls reuse its warm
routing table instead of bootstrapping again. Call `shutdownSharedDht()` to close it.

**Outbound TCP connections go to the peers that DHT and trackers return**, except at
[refused addresses](#which-addresses-it-connects-to), to run the BEP 9 exchange. A search's
connections are closed as soon as one peer hands over the metadata, or the last call waiting for it
runs out of time or is cancelled, with one exception. On Windows, closing a connection that is still
being made can freeze the program, so those are left to finish or fail. They keep the process alive
meanwhile (`unref()` doesn't prevent it on Windows), and `shutdownSharedDht()` doesn't close them. A
script usually ends about half a minute after its last lookup, but after heavy use it took up to two
minutes. `process.exit()` isn't reliably faster, because Windows closes them all first.

**At most 1,000 peer connections are open at once**, over the whole program.
`configure({ maxConnections })` changes that. One lookup holds at most 150, or three quarters of
the limit if that is less, and the last quarter is kept for lookups holding fewer than 10. One host
(for IPv6, one /64 network) gets at most 4, and a lookup starts at most 20 new ones every half
second. A connection that gets nowhere is ended when another peer needs its place. Connections left
half-made count towards the limit, so on Windows a new lookup may have to wait for a place after a
great many lookups in a short time, or after only two with a limit of 40 or less.

**Each UDP tracker announce opens its own socket and closes it before returning.** No session
state, no connection-id caching. Each of its two requests is sent once and waited for about 5
seconds, instead of BEP 15's much slower schedule, because the retry budget lives a level above.

**Each tracker is re-announced on its own clock**, timed from the `interval` that tracker
returned, clamped to between 60 seconds and 30 minutes, defaulting to 30 minutes if it didn't
send one. A tracker asking for 1800 seconds gets announced about once per session rather than
dozens of times. A tracker that failed is asked again after 15 seconds, then twice as long each
time up to 30 minutes, with a little added at random, or later if it asks for that, up to a day. One
that says never to retry, or whose URL can't be used, is not asked again.

A slow or dead tracker delays only its own next announce, with two exceptions. At most 50 of a
magnet's own trackers are asked at once and the rest wait their turn; the ones you pass in never
wait for that. And a tracker's name is looked up once and remembered for a few minutes, only a few
at a time, so slow names can delay other trackers, mostly those of the same lookup.

### How many peers of a reply are used

From one reply of a tracker or DHT node at most 200 peers are used. Peers that an HTTP tracker lists
by host name are skipped unless [`resolvePeerNames`](#peers-listed-by-name) is on.
`configure({ maxPeersPerReply })` changes the number, to a whole number from 1 to 5,000.
Trackers are asked for 50 peers until you set it, and for as many as you set from then on. Once set
it can't be unset: setting it to 200 has trackers asked for 200, not 50. A tracker may refuse a very
high number. A DHT node's reply with more than about 2,000 entries is ignored whole.

UDP trackers are asked for at most 200 peers, or 60 over IPv6, so that their reply fits in one packet.
`configure({ maxPeersPerUdpRequest })` replaces both limits, with a whole number from 1 to 5,000; over
IPv6 never more than 3,600 are asked for. It is only a limit, so it raises nothing without
`maxPeersPerReply`. A higher number is at your own risk: a larger reply is sent in fragments, which
some networks drop, and a tracker whose reply gets lost looks like one that doesn't answer.

Both settings hold from the next reply or request on. A call made after a change starts a search of
its own.

**`resolveTorrentFile` takes only an `https:` URL** and rejects `http:`, `file:` and everything
else. Redirects are followed, but only to `https:`: a download can't be checked against an infohash,
so nobody on the way may change it. It streams the body with a 4 MB cap (`opts.maxBytes`
to change it) and aborts rather than buffering whatever a server decides to send. Real `.torrent`
files are almost always under 1 MB.

## Which addresses it connects to

A magnet is written by a stranger, so it must not reach the network your program runs on. Private,
local and otherwise special addresses, and the machine's own addresses, are refused for a magnet's
trackers, for peers, and for DHT nodes that others name.

Trackers in `opts.trackers` are the exception, and so are the peers of one that is itself at such an
address. If such a tracker redirects to another host, that host is treated as a stranger's. So don't
pass trackers from strangers as `opts.trackers`.

Of a tracker's name that has both public addresses and refused ones, only the public ones are used,
for the trackers in `opts.trackers` too. If you block all its public ones with the settings below,
the name counts as one that has only the others. A name with more than ten public addresses is refused
then.

You can refuse more:

```js
configure({
  blockedNetworks: ['203.0.113.0/24'],  // your network's own public addresses, say
  blockIpv6: true,
})
```

Both hold for your own trackers too. A setting holds for what is named after it, so call this before
the first lookup. A new `blockedNetworks` list replaces the old one. It is meant for up to about
1,000 networks.

What stays reachable, unless you list its network: other local machines that have public addresses,
the public address of your router, and a NAT64 prefix of your network's own inside public IPv6
space. Blocking `127.0.0.0/8` or `::1` also blocks `0.0.0.0` and `::`.

The URL you give `resolveTorrentFile` and its redirects may lead to any address, and neither option
holds for them.

Some VPN and filter programs answer DNS with `198.18.x.x` or `0.0.0.0`. With one of those, every
tracker that a magnet names by host name is refused.

### Peers listed by name

Some HTTP trackers, mostly private and local ones, list peers by host name. Those are skipped, unless
you turn this on:

```js
configure({ resolvePeerNames: true })
```

It is off because **a tracker then chooses names that your computer looks up**: 5 a second on
average, and up to 50 in a burst. Whoever runs a name's DNS server can see that. A call made after a change
starts a search of its own.

Names from strangers go straight to the DNS servers of the system's settings. Encrypted DNS that the
system adds doesn't apply to them, nor do the hosts file and the name rules of a VPN. Names without a
dot, and ones such as `.local`, `.lan` or `.internal`, are not asked at all. That doesn't keep anyone
from asking about names inside a company's own domain: what protects your network is that the address
found is checked like any other, and refused if it is private or local.

Names from a tracker in `opts.trackers` that is itself at a local address are looked up like any other
name on your computer, one at a time, and may lead to a local address.

## Proxies

`NODE_USE_ENV_PROXY` holds for HTTP trackers from Node 22.21 and 24.5 on. UDP trackers, peers and
DHT never use a proxy. Through a proxy, the proxy decides what a public name leads to. Where only
the proxy can look names up, a magnet's HTTP trackers don't work unless you pass them in
`opts.trackers`.

The options of `http.globalAgent` and `https.globalAgent` hold for HTTP trackers, except `lookup`,
`keepAlive` and `timeout`. A dispatcher set with `undici` doesn't.

## The shared DHT

One `DHT` instance serves every call in the process. `bittorrent-dht` supports concurrent lookups
on a single instance, so this is what makes repeated and parallel resolutions fast: there's no
bootstrap cost after the first one. It only looks for peers, and answers no request from others.

Nothing is written to disk unless you pass `opts.dhtCacheFile`. With it set, the routing table is
restored on startup (via `addNode()`) and saved back by `shutdownSharedDht()` (via `toJSON()`),
written atomically (temp file + rename) so a crash mid-write can't corrupt an existing cache. An
empty table never replaces an existing file.

To warm-start from another client's cache, such as aria2's `~/.aria2/dht.dat`, extract the
`{host, port}` pairs yourself and pass them as `opts.dhtBootstrapNodes`. This library won't parse
that file. It's an undocumented binary format belonging to another tool, and reading it would
break silently whenever aria2 changed it.

## Client identity

HTTPS downloads and HTTP tracker announces send `qBittorrent/5.2.3`, and the peer wire handshake
uses the matching `-qB5230-` prefix. Both live in `src/client-identity.js`. Some trackers and
peers are picky about clients they don't recognize.

This is a compatibility choice rather than anything the protocol requires, and it goes stale as
qBittorrent ships new versions. Override the `User-Agent` with `opts.userAgent`.

## TypeScript

The source is JavaScript with JSDoc annotations. `.d.ts` files are generated from those
annotations by `tsc --checkJs --strict`, so TypeScript is a devDependency only and JS consumers
get no build step. `npm run build` regenerates `dist/`, and `prepare` runs it on `npm install` in a
checkout and before publishing.

Type-checking the JSDoc under `strict` also keeps the annotations honest. It caught a real bug
during development, where `opts.userAgent` was documented but never actually threaded through to
the magnet path.

## Testing

```
npm test                     # unit + integ + combined coverage report (text/lcov/html)
npm run test:unit            # fakes and local stubs, no internet
npm run test:integ           # always live: real DHT, real trackers, real network
npm run refresh-integ-fixtures   # regenerate test/integ/fixtures.generated.js from fresh sources
```

Unit tests (`test/*.test.js`) stand in for every network boundary (DHT, trackers, peer wire
protocol, HTTPS) with fakes or stubs on 127.0.0.1, and never touch the real internet. Integ tests
(`test/integ/*.test.js`) do the opposite —
nothing is mocked, and they always run against the real network; there's no toggle to make them
mocked, since a mocked "integ" test wouldn't be testing anything integ tests exist to catch
(protocol drift against real peers/trackers/DHT).

Integ fixtures are hardcoded magnet URIs and a `.torrent` URL in
`test/integ/fixtures.generated.js`, generated by `scripts/refresh-integ-fixtures.js` from Debian's
own CD/DVD image torrents — about as close to permanently well-seeded as public BitTorrent
content gets. Re-run that script when the `.torrent` URL returns 404 or the magnets lose their
seeders; see the script's header comment for what it does.

`npm test` collects V8 coverage from both suites into a shared temp directory
(`c8 --temp-directory ... --no-clean` on the second run) and produces one merged report from
`c8 report` — no custom merge step needed, since c8 reads every raw coverage file present in that
directory regardless of which process wrote it.
