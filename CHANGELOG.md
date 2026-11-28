# Changelog

All notable changes to `wavecord` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-11-28

### Added

- In-band Shoutcast and Icecast ICY metadata demultiplexer (`IcyDemuxer`, `parseIcyMetadata`), emitting live `metadata` events on the single audio HTTP connection without opening a second stream.
- Automatic stream drop recovery with configurable exponential backoff (`reconnect` option, `reconnecting` and `reconnected` events).
- Direct stream URL and playlist playback via `playUrl()`, `URL`, or `StreamSource` objects, with automatic `.pls` and `.m3u` unwrapping and HLS `.m3u8` routing.
- Station discovery helpers `getStationById()` and `getTopStations()` (by votes, clicks, or recent activity), plus `order`, `reverse`, `offset`, `hideBroken`, and `removeDuplicates` in `SearchOptions`.
- Playback controls `pause()`, `resume()`, `isPaused()`, `currentMetadata()`, `getState()`, `activeGuilds()`, and `destroy()`.
- Optional `idleTimeoutMs` to leave voice channels automatically after inactivity.
- Typed `WavecordError` class with machine-readable `code` values (`STATION_NOT_FOUND`, `INVALID_STREAM_URL`, `STREAM_UNREACHABLE`, `PLAYLIST_EMPTY`, `CONNECTION_FAILED`, `RECONNECT_EXHAUSTED`, `DIRECTORY_ERROR`, `INVALID_VOLUME`).
- Stream URL validation (`validateStreamUrl`) preventing FFmpeg flag injection, non-HTTP(S) protocol reads, and unintended private or loopback SSRF (with opt-in `allowPrivateUrls`).
- Complete typed `EventEmitter` overloads including `off`, `removeListener`, and `prependListener`, plus `stationPause`, `stationResume`, and `disconnect` events.
- Built-in zero-dependency Radio Browser directory client with automatic mirror discovery, failover rotation, and click reporting.
- Automated unit and integration test suite running on Node's built-in test runner.
- MIT `LICENSE` file.

### Changed

- Removed the `radio-browser-api` runtime dependency in favour of a built-in native `fetch` directory client.
- Updated CI workflow to run typechecking, tests, and builds across Node.js 18, 20, and 22 on both `master` and `main` branches.
- Updated publish workflow to run typechecking and tests prior to publishing.

### Fixed

- Fixed advanced `search(SearchOptions)` sending omitted optional fields as literal `"undefined"` query parameters.
- Fixed Radio Browser station tag normalisation silently dropping tags of 10 characters or longer.
- Fixed calling `play()` with a different voice channel in the same guild ignoring the new channel.
- Fixed concurrent `play()` calls in the same guild racing and creating orphaned voice connections or stale `stationStart` events.
- Fixed `stationEnd` emitting twice when a voice connection failed to recover from `Disconnected`.
- Fixed `isPlaying()` remaining `true` indefinitely and `stationEnd` never firing when an audio stream dropped unexpectedly.
- Fixed `setVolume()` discarding values set before the first `play()` call and accepting `NaN`.
- Fixed FFmpeg and upstream HTTP socket cleanup when stopping, switching stations, or encountering pipeline errors.

## [1.1.0] - 2026-03-25

### Fixed

- Emit `error` when voice reconnection fails.
- Remove unused `isHls` field from `Station`.

## [1.0.0] - 2026-03-23

### Added

- Initial release with `RadioClient`, Radio Browser search, multi-guild playback, and per-guild volume control.
