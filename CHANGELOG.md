# Changelog

## [2.1.0](https://github.com/AMoo-Miki/torrent-resolve/compare/v2.0.0...v2.1.0) (2026-12-28)


### Features

* add `maxPeersPerReply` and `maxPeersPerUdpRequest` to `configure()` ([614ab44](https://github.com/AMoo-Miki/torrent-resolve/commit/614ab4438099e6b5e7a775f63de8fa86fa330740))
* add `resolvePeerNames` to `configure()` to use peers listed by host name ([785f999](https://github.com/AMoo-Miki/torrent-resolve/commit/785f999aa05ad573cd90b69e814c2c70336aa909))

## [2.0.0](https://github.com/AMoo-Miki/torrent-resolve/compare/v1.0.1...v2.0.0) (2026-12-27)


### ⚠ BREAKING CHANGES

* `resolveTorrentFile`, and `resolve` with a URL, reject when the server redirects to `http:`.
* Addresses on a local network are refused, except for trackers in `opts.trackers` and the peers that such a local tracker names.
    - To use a tracker on your own network, pass it in `opts.trackers`. One that only a magnet names is skipped.
    - Machines behind one router no longer find each other through the DHT or public trackers.
    - A tracker in `opts.trackers` whose name has both public and private addresses is reached only at the public ones.
    - A DHT inside a private network no longer works past its bootstrap nodes.
    - A magnet's trackers are skipped where the DNS server gives no public addresses, as with some VPN and filtering software, and its HTTP trackers also where only a proxy can look names up.
* HTTP trackers are no longer reached through `fetch`.
    - A dispatcher set with undici's `setGlobalDispatcher` no longer applies to them. The options of `http.globalAgent` and `https.globalAgent` now do.
    - For a proxy, set `NODE_USE_ENV_PROXY`, which needs Node 22.21 or 24.5 or newer here.
    - Replies compressed with anything but `gzip` or `deflate` are errors of that tracker.
* `opts.signal` was ignored before. Now an aborted signal rejects the call, and a value that is not a signal is refused.
* The shared DHT no longer answers queries from other nodes or stores anything for them.
* Less is accepted from trackers.
    - At most 200 peers of one reply are used.
    - Peers listed by host name instead of IP address are skipped.
    - A reply that is not valid bencode is an error of that tracker, even where part of it could be read before.
* Fewer of a magnet's trackers are used, and malformed magnets are rejected.
    - Only the first 100 usable trackers of a magnet are used. Those in `opts.trackers` are not limited.
    - A tracker that both the magnet and `opts.trackers` name is returned in the spelling of `opts.trackers`.
    - A base32 infohash with an invalid character is rejected. Before, another infohash was looked up.
    - A magnet with an `infoHash` parameter instead of `xt` is rejected.
* Malformed metadata from peers is rejected with a `TorrentResolveError`. Before, some of it was cleaned up.
* Torrents are read more strictly, and some results differ.
    - `resolveMagnet()` accepts only strings. Buffers and parsed torrent objects, which were never documented, are rejected.
    - `infoHash` changes for the few torrents where it was wrong before.
    - `files[].path` has the same form on every platform: a backslash separates, `.` and `..` are resolved, and a path that starts with a drive letter gets `./` in front.
    - `created` is `null` when the date in the torrent is invalid.
    - Damaged torrents that were let through before are rejected.
    - Invalid metadata from peers gives a `TorrentResolveError` with the parser's error as its `cause`, instead of the parser's error itself.
* On Windows, a script can take longer to exit after its last lookup, also after `shutdownSharedDht()`: usually about half a minute, and up to two minutes after heavy use.

### Features

* cancel any call with `opts.signal`, and share one search between calls for the same torrent ([2a5cd68](https://github.com/AMoo-Miki/torrent-resolve/commit/2a5cd68f7caa356fe9abc97194c3b43a1a4a17b9))
* connect only to public addresses, and add `blockedNetworks` and `blockIpv6` to `configure()` ([12940f5](https://github.com/AMoo-Miki/torrent-resolve/commit/12940f520108d232d180f253ec2b8908c5054c8e))
* export `parseMagnet` to read a magnet link without a lookup ([4064b8d](https://github.com/AMoo-Miki/torrent-resolve/commit/4064b8d89a7df5587d5250ea2a99c7f90a85ee67))
* fetch metadata from more peers, and with fewer dependencies ([a6abf2e](https://github.com/AMoo-Miki/torrent-resolve/commit/a6abf2ebb8f92294bdd30c1cc44844968c5cc5c8))
* follow redirects of a `.torrent` download only to `https:` ([4916dd0](https://github.com/AMoo-Miki/torrent-resolve/commit/4916dd058af3ca19a1e559a23a08f740fa73cb1f))
* limit open peer connections, and add `configure({ maxConnections })` ([751c84a](https://github.com/AMoo-Miki/torrent-resolve/commit/751c84a9f23403f923f968ac878f7a2c37ded3e3))


### Bug Fixes

* connect to HTTP trackers at the address that was looked up ([bc5c5c3](https://github.com/AMoo-Miki/torrent-resolve/commit/bc5c5c3f518639e2a188d42e0bdcf5558cded700))
* ignore queries and unrequested answers from strangers on the DHT ([139503f](https://github.com/AMoo-Miki/torrent-resolve/commit/139503fac2228b07d003555a0da23779ae9c9e6b))
* keep going when a time limit is longer than 24 days ([ea0cc16](https://github.com/AMoo-Miki/torrent-resolve/commit/ea0cc16103ba2f178aad7fd095cd49f8a189c9bf))
* keep slow peers and sources of false peers from holding up the others ([8afe143](https://github.com/AMoo-Miki/torrent-resolve/commit/8afe1439797f36063d31df16cd2fd6ca53a84927))
* limit how many of a magnet's trackers are used, and reject malformed magnets ([4a44001](https://github.com/AMoo-Miki/torrent-resolve/commit/4a44001be7c19bdcfa52d2444fd22cf2f5bab5df))
* report the correct infohash, build safe paths, and reject damaged or oversized torrents ([55af9a5](https://github.com/AMoo-Miki/torrent-resolve/commit/55af9a58b5a17258f8e66864613883666c013178))
* retry failed trackers sooner, and ignore malformed replies ([892050c](https://github.com/AMoo-Miki/torrent-resolve/commit/892050cdf5312820ac095c3bd6eb77dd5c3af545))

## [1.0.1](https://github.com/AMoo-Miki/torrent-resolve/compare/v1.0.0...v1.0.1) (2026-08-04)


### Bug Fixes

* report file paths with forward slashes on every platform ([6000394](https://github.com/AMoo-Miki/torrent-resolve/commit/600039425a1d661b5136884db1e80b6d501ef7b6))
