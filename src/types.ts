export interface Station {
	/** Unique station UUID from Radio Browser (or synthetic ID for direct URL streams) */
	id: string
	/** Station display name */
	name: string
	/** Resolved stream URL (use this for playback) */
	url: string
	/** Original URL as submitted to Radio Browser */
	rawUrl: string
	/** Audio codec (e.g. MP3, AAC, OGG) */
	codec: string
	/** Stream bitrate in kbps */
	bitrate: number
	/** Country name */
	country: string
	/** ISO 3166-1 alpha-2 country code */
	countryCode: string
	/** Primary language */
	language: string
	/** Station tags/genres */
	tags: string[]
	/** Station favicon URL */
	favicon: string | undefined
	/** Community vote count */
	votes: number
	/** Station homepage URL, if available */
	homepage?: string
	/** Sub-national region or state, if available */
	state?: string
	/** Whether the station advertises an HLS stream */
	hls?: boolean
	/** Recent click count reported by Radio Browser */
	clickCount?: number
}

/**
 * Minimal input for playing a direct radio stream URL without searching Radio Browser.
 */
export interface StreamSource {
	/** Direct HTTP(S) stream or playlist URL (.mp3, .aac, .ogg, .m3u, .pls, .m3u8) */
	url: string
	/** Optional display name (defaults to the URL hostname) */
	name?: string
	/** Optional audio codec label */
	codec?: string
	/** Optional stream bitrate in kbps */
	bitrate?: number
	/** Optional favicon URL */
	favicon?: string
}

export type SearchOrder =
	| 'name'
	| 'votes'
	| 'clicks'
	| 'clickTrend'
	| 'bitrate'
	| 'country'
	| 'language'
	| 'random'

export interface SearchOptions {
	/** Search by station name */
	name?: string
	/** Filter by country name */
	country?: string
	/** Filter by ISO 3166-1 alpha-2 country code */
	countryCode?: string
	/** Filter by language */
	language?: string
	/** Filter by a single tag/genre */
	tag?: string
	/** Filter by multiple tags */
	tags?: string[]
	/** Filter by codec (e.g. MP3, AAC) */
	codec?: string
	/** Minimum bitrate in kbps */
	bitrateMin?: number
	/** Maximum bitrate in kbps */
	bitrateMax?: number
	/** Sort order (default: Radio Browser default, or 'votes' when browsing) */
	order?: SearchOrder
	/** Reverse sort order */
	reverse?: boolean
	/** Pagination offset */
	offset?: number
	/** Hide stations failing Radio Browser's latest availability check (default: true) */
	hideBroken?: boolean
	/** Deduplicate stations sharing the same name and URL (default: true) */
	removeDuplicates?: boolean
	/** Maximum number of results to return (default: 5) */
	limit?: number
}

export interface TopStationsOptions {
	/** Ranking metric (default: 'votes') */
	by?: 'votes' | 'clicks' | 'recent'
	/** Maximum number of results (default: 10) */
	limit?: number
	/** Pagination offset */
	offset?: number
	/** Hide stations failing Radio Browser's latest availability check (default: true) */
	hideBroken?: boolean
}

export interface StreamMetadata {
	/** Raw StreamTitle value extracted from ICY metadata */
	raw: string
	/** Trimmed display title */
	title: string
	/** Leading artist or show name when the title uses "A - B" formatting */
	artist?: string
	/** Trailing segment or track name when the title uses "A - B" formatting */
	track?: string
	/** Station name reported by the icy-name HTTP header, if present */
	stationName?: string
	/** Timestamp when this metadata update was received */
	receivedAt: Date
}

export type PlaybackStatus =
	| 'idle'
	| 'connecting'
	| 'buffering'
	| 'playing'
	| 'paused'
	| 'reconnecting'

export interface GuildSnapshot {
	readonly guildId: string
	readonly channelId: string
	readonly status: PlaybackStatus
	readonly station: Station | null
	readonly metadata: StreamMetadata | null
	readonly volume: number
	readonly reconnectAttempts: number
	readonly startedAt: Date | null
}

export interface ReconnectOptions {
	/** Automatically reconnect when a live stream drops unexpectedly (default: true) */
	enabled?: boolean
	/** Maximum consecutive reconnection attempts before emitting error and stopping (default: 5) */
	maxRetries?: number
	/** Initial delay before the first retry in milliseconds (default: 1000) */
	initialDelayMs?: number
	/** Maximum backoff delay between retries in milliseconds (default: 30000) */
	maxDelayMs?: number
}

export interface RadioClientOptions {
	/** Default volume for all new streams, 0-1 (default: 1) */
	defaultVolume?: number
	/** Custom User-Agent header for Radio Browser API and stream requests */
	userAgent?: string
	/** Timeout in milliseconds for Radio Browser API and stream probe requests (default: 10000) */
	requestTimeoutMs?: number
	/** Timeout in milliseconds when waiting for a Discord voice connection to become Ready (default: 30000) */
	connectionTimeoutMs?: number
	/** Parse in-band ICY metadata (Shoutcast/Icecast StreamTitle) from audio streams (default: true) */
	enableMetadata?: boolean
	/** Report station plays to Radio Browser's click endpoint (default: true) */
	reportClicks?: boolean
	/** Automatic stream reconnection behaviour (default: true) */
	reconnect?: boolean | ReconnectOptions
	/** Disconnect automatically after this many idle milliseconds without playback (0 disables, default: 0) */
	idleTimeoutMs?: number
	/** Allow private or loopback stream URLs such as localhost (default: false) */
	allowPrivateUrls?: boolean
	/** Explicit Radio Browser API base URLs to try instead of automatic mirror discovery */
	apiMirrors?: string[]
}

export interface RadioEvents {
	/** Fires when a station starts playing in a guild */
	stationStart: [station: Station, guildId: string]
	/** Fires when a station stops in a guild */
	stationEnd: [station: Station, guildId: string]
	/** Fires when playback is paused in a guild */
	stationPause: [station: Station, guildId: string]
	/** Fires when playback resumes in a guild */
	stationResume: [station: Station, guildId: string]
	/** Fires when live ICY metadata updates for the playing station */
	metadata: [metadata: StreamMetadata, station: Station, guildId: string]
	/** Fires before each automatic stream reconnection attempt */
	reconnecting: [station: Station, attempt: number, delayMs: number, guildId: string]
	/** Fires when a stream recovers after an unexpected drop */
	reconnected: [station: Station, guildId: string]
	/** Fires when the client leaves a voice channel in a guild */
	disconnect: [guildId: string]
	/** Fires on any playback, stream, or voice connection error */
	error: [error: Error, guildId: string]
}
