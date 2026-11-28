# wavecord

A Discord radio client for discord.js v14. Search live radio stations from [Radio Browser](https://www.radio-browser.info/) or play direct HTTP(S) radio streams into Discord voice channels.

## Features

- Live Radio Browser directory built on native `fetch` with automatic mirror discovery and failover
- Real-time Shoutcast and Icecast ICY metadata (`StreamTitle`) parsed in-band on the same HTTP connection
- Automatic stream reconnection with exponential backoff when a live broadcast drops
- Direct stream URL playback with `.pls` and `.m3u` playlist unwrapping and HLS `.m3u8` support
- Full TypeScript types, typed event listeners, and structured `WavecordError` codes
- Independent per-guild state, channel switching, pause and resume, volume persistence, and optional idle auto-disconnect
- Built-in stream URL validation to guard against FFmpeg flag injection and non-HTTP(S) protocols

## Requirements

- Node.js 18+
- `discord.js` v14+
- `@discordjs/voice` v0.17+
- FFmpeg installed and available on your `PATH` (or via `ffmpeg-static`)

## Installation

```bash
npm install wavecord
```

Install the peer dependencies if your project does not already include them:

```bash
npm install @discordjs/voice discord.js
```

Install an Opus encoder for `@discordjs/voice`:

```bash
npm install @discordjs/opus
# or
npm install opusscript
```

## Quick start

```ts
import { RadioClient } from 'wavecord'

const radio = new RadioClient()

// Search Radio Browser stations
const stations = await radio.search('BBC World Service')
console.log(stations[0])

// Join a voice channel and play the top match
const station = await radio.play(voiceChannel, 'BBC World Service')
console.log(`Now playing: ${station.name}`)

// Play a Station object directly
const [first] = await radio.search({ countryCode: 'GB', tag: 'news', limit: 5 })
await radio.play(voiceChannel, first)

// Play a direct stream or playlist URL (.mp3, .aac, .ogg, .pls, .m3u, .m3u8)
await radio.playUrl(voiceChannel, 'https://stream.live.vc.bbcmedia.co.uk/bbc_world_service', {
  name: 'BBC World Service'
})

// Playback controls
radio.setVolume(guild.id, 0.5) // 0 to 1, also works before play()
radio.pause(guild.id)
radio.resume(guild.id)
radio.stop(guild.id)       // stop stream, stay in channel
radio.disconnect(guild.id) // stop stream and leave channel
```

## Live ICY metadata

When a station sends Shoutcast or Icecast `Icy-MetaData`, `wavecord` demultiplexes the metadata frames out of the active audio stream and emits `metadata` whenever the broadcast title changes:

```ts
radio.on('metadata', (meta, station, guildId) => {
  console.log(`[${guildId}] ${station.name}: ${meta.title}`)
  if (meta.artist && meta.track) {
    console.log(`Segment: ${meta.artist} / ${meta.track}`)
  }
})

// Read the latest metadata at any time
const current = radio.currentMetadata(guild.id)
```

## Advanced search and discovery

```ts
const stations = await radio.search({
  name: 'BBC',
  countryCode: 'GB',
  codec: 'MP3',
  bitrateMin: 128,
  order: 'votes',
  reverse: true,
  limit: 10
})

// Look up a saved favourite by Radio Browser UUID
const saved = await radio.getStationById('96059039-0601-11e8-ae97-52543be04c81')

// Browse popular stations
const topVoted = await radio.getTopStations({ by: 'votes', limit: 10 })
const topClicked = await radio.getTopStations({ by: 'clicks', limit: 10 })
```

All fields in `SearchOptions` are optional:

| Field | Type | Description |
|-------|------|-------------|
| `name` | `string` | Station name |
| `country` | `string` | Country name |
| `countryCode` | `string` | ISO 3166-1 alpha-2 code (for example `GB`, `US`) |
| `language` | `string` | Language name |
| `tag` | `string` | Single tag or genre |
| `tags` | `string[]` | Multiple tags (all must match) |
| `codec` | `string` | Audio codec (for example `MP3`, `AAC`, `OGG`) |
| `bitrateMin` | `number` | Minimum bitrate in kbps |
| `bitrateMax` | `number` | Maximum bitrate in kbps |
| `order` | `SearchOrder` | Sort field (`name`, `votes`, `clicks`, `clickTrend`, `bitrate`, `country`, `language`, `random`) |
| `reverse` | `boolean` | Reverse the sort order |
| `offset` | `number` | Pagination offset |
| `hideBroken` | `boolean` | Hide stations that failed Radio Browser's latest check (default: `true`) |
| `removeDuplicates` | `boolean` | Deduplicate matching name and URL entries (default: `true`) |
| `limit` | `number` | Maximum results to return (default: `5`) |

## Error handling

Errors thrown or emitted by `wavecord` use `WavecordError` with a `code` property so bots can handle failure cases cleanly:

```ts
import { RadioClient, WavecordError } from 'wavecord'

try {
  await radio.play(voiceChannel, query)
} catch (error) {
  if (error instanceof WavecordError) {
    switch (error.code) {
      case 'STATION_NOT_FOUND':
        return interaction.editReply('No matching station was found.')
      case 'INVALID_STREAM_URL':
        return interaction.editReply('That stream URL is not allowed.')
      case 'STREAM_UNREACHABLE':
      case 'PLAYLIST_EMPTY':
        return interaction.editReply('Could not open the radio stream right now.')
    }
  }
  throw error
}
```

Available `WavecordErrorCode` values: `STATION_NOT_FOUND`, `INVALID_STREAM_URL`, `STREAM_UNREACHABLE`, `PLAYLIST_EMPTY`, `CONNECTION_FAILED`, `RECONNECT_EXHAUSTED`, `DIRECTORY_ERROR`, and `INVALID_VOLUME`.

## API reference

### `new RadioClient(options?)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `defaultVolume` | `number` | `1` | Default volume for new streams (0 to 1) |
| `userAgent` | `string` | `wavecord/1.2.0 (...)` | Custom `User-Agent` sent to Radio Browser and stream servers |
| `requestTimeoutMs` | `number` | `10000` | Timeout in milliseconds for directory and stream header requests |
| `connectionTimeoutMs` | `number` | `30000` | Timeout in milliseconds when waiting for Discord voice `Ready` |
| `enableMetadata` | `boolean` | `true` | Parse in-band ICY metadata when the stream server provides `icy-metaint` |
| `reportClicks` | `boolean` | `true` | Report Radio Browser station plays to keep community rankings accurate |
| `reconnect` | `boolean \| ReconnectOptions` | `true` | Automatic stream drop recovery (`enabled`, `maxRetries`, `initialDelayMs`, `maxDelayMs`) |
| `idleTimeoutMs` | `number` | `0` | Leave voice channel automatically after idle milliseconds (`0` disables) |
| `allowPrivateUrls` | `boolean` | `false` | Permit private or loopback hosts such as `localhost` for self-hosted Icecast servers |
| `apiMirrors` | `string[]` | Auto-discovered | Explicit Radio Browser API base URLs |

### Methods

| Method | Returns | Description |
|--------|---------|-------------|
| `search(query, limit?)` | `Promise<Station[]>` | Search Radio Browser stations |
| `getStationById(id)` | `Promise<Station \| null>` | Fetch a single station by Radio Browser UUID |
| `getTopStations(options?)` | `Promise<Station[]>` | Fetch top stations by votes, clicks, or recent activity |
| `play(channel, query)` | `Promise<Station>` | Join or switch to a voice channel and start streaming a search query, `Station`, `StreamSource`, or `URL` |
| `playUrl(channel, url, info?)` | `Promise<Station>` | Join or switch to a voice channel and stream a direct HTTP(S) URL |
| `pause(guildId)` | `boolean` | Pause playback while staying connected |
| `resume(guildId)` | `boolean` | Resume paused playback |
| `stop(guildId)` | `void` | Stop streaming and stay in the voice channel |
| `disconnect(guildId)` | `void` | Stop streaming and leave the voice channel |
| `disconnectAll()` | `void` | Leave all voice channels |
| `destroy()` | `void` | Disconnect all guilds and clear stored state |
| `setVolume(guildId, volume)` | `void` | Set guild volume from 0 to 1 (persists if set before `play`) |
| `getVolume(guildId)` | `number` | Get the configured volume for a guild |
| `currentStation(guildId)` | `Station \| null` | Currently tuned station |
| `currentMetadata(guildId)` | `StreamMetadata \| null` | Latest ICY metadata for the guild |
| `isPlaying(guildId)` | `boolean` | Whether a station is actively buffering, playing, or reconnecting |
| `isPaused(guildId)` | `boolean` | Whether playback is paused |
| `hasConnection(guildId)` | `boolean` | Whether a voice connection exists for the guild |
| `getState(guildId)` | `GuildSnapshot \| null` | Immutable snapshot of the guild's connection and playback state |
| `activeGuilds()` | `string[]` | List of guild IDs with active voice connections |

### Events

| Event | Arguments | Description |
|-------|-----------|-------------|
| `stationStart` | `(station, guildId)` | Fires when a station begins playing |
| `stationEnd` | `(station, guildId)` | Fires when a station stops, switches, or exhausts reconnection retries |
| `stationPause` | `(station, guildId)` | Fires when playback is paused |
| `stationResume` | `(station, guildId)` | Fires when playback resumes |
| `metadata` | `(metadata, station, guildId)` | Fires when live ICY metadata changes |
| `reconnecting` | `(station, attempt, delayMs, guildId)` | Fires before an automatic stream reconnection attempt |
| `reconnected` | `(station, guildId)` | Fires when a dropped stream recovers |
| `disconnect` | `(guildId)` | Fires when the client leaves a voice channel |
| `error` | `(error, guildId)` | Fires on playback, stream, or voice connection errors |

## Example: `/radio` slash command

```ts
import { RadioClient, WavecordError } from 'wavecord'
import { Client, GatewayIntentBits } from 'discord.js'

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates]
})

const radio = new RadioClient({
  idleTimeoutMs: 5 * 60 * 1000
})

radio.on('stationStart', (station, guildId) => {
  console.log(`[${guildId}] Now playing: ${station.name} (${station.codec} ${station.bitrate}kbps)`)
})

radio.on('metadata', (meta, station, guildId) => {
  console.log(`[${guildId}] ${station.name} -> ${meta.title}`)
})

radio.on('reconnecting', (station, attempt, delayMs, guildId) => {
  console.warn(`[${guildId}] Reconnecting to ${station.name} (attempt ${attempt} in ${delayMs}ms)`)
})

radio.on('error', (error, guildId) => {
  console.error(`[${guildId}] Radio error:`, error.message)
})

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return
  if (interaction.commandName !== 'radio') return

  const query = interaction.options.getString('query', true)
  const member = interaction.guild?.members.cache.get(interaction.user.id)
  const voiceChannel = member?.voice.channel

  if (!voiceChannel) {
    return interaction.reply({ content: 'Join a voice channel first.', ephemeral: true })
  }

  await interaction.deferReply()

  try {
    const station = await radio.play(voiceChannel, query)
    return interaction.editReply(
      `Now playing **${station.name}** (${station.country || 'Live'}, ${station.codec || 'stream'} ${station.bitrate}kbps)`
    )
  } catch (error) {
    if (error instanceof WavecordError && error.code === 'STATION_NOT_FOUND') {
      return interaction.editReply('No stations matched your search.')
    }
    return interaction.editReply('Could not start that radio stream.')
  }
})
```

## License

MIT
