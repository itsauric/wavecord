import { EventEmitter } from 'node:events'
import {
	AudioPlayerStatus,
	VoiceConnectionStatus,
	createAudioPlayer,
	entersState,
	joinVoiceChannel
} from '@discordjs/voice'
import type { AudioPlayer, VoiceConnection } from '@discordjs/voice'
import type { VoiceBasedChannel } from 'discord.js'
import { RadioBrowserDirectory } from './directory.js'
import type { DirectoryAdapter } from './directory.js'
import { WavecordError } from './errors.js'
import { openStationStream } from './stream.js'
import type { ManagedAudioStream, StreamOpenOptions } from './stream.js'
import type {
	GuildSnapshot,
	PlaybackStatus,
	RadioClientOptions,
	RadioEvents,
	ReconnectOptions,
	SearchOptions,
	Station,
	StreamMetadata,
	StreamSource,
	TopStationsOptions
} from './types.js'
import { validateStreamUrl } from './url.js'

const DEFAULT_USER_AGENT = 'wavecord/1.2.0 (+https://github.com/itsauric/wavecord)'
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_CONNECTION_TIMEOUT_MS = 30_000
const VOICE_RECONNECT_GRACE_MS = 5_000

interface ResolvedReconnectConfig {
	enabled: boolean
	maxRetries: number
	initialDelayMs: number
	maxDelayMs: number
}

/** @internal */
export interface VoiceAdapter {
	joinVoiceChannel: typeof joinVoiceChannel
	createAudioPlayer: typeof createAudioPlayer
	entersState: typeof entersState
}

/** @internal */
export type StreamOpener = (station: Station, options: StreamOpenOptions) => Promise<ManagedAudioStream>

/** @internal */
export interface RadioClientAdapters {
	directory?: DirectoryAdapter
	voice?: VoiceAdapter
	openStream?: StreamOpener
}

interface PendingConnection {
	channelId: string
	connection: VoiceConnection
	ready: Promise<VoiceConnection>
}

interface GuildSession {
	guildId: string
	channelId: string
	connection: VoiceConnection
	player: AudioPlayer
	stream: ManagedAudioStream | null
	station: Station | null
	metadata: StreamMetadata | null
	status: PlaybackStatus
	volume: number
	token: number
	reconnectAttempts: number
	reconnectTimer: ReturnType<typeof setTimeout> | null
	idleTimer: ReturnType<typeof setTimeout> | null
	startedAt: Date | null
	tearingDown: boolean
	onDisconnected: () => void
	onDestroyed: () => void
}

function resolveReconnectConfig(option: boolean | ReconnectOptions | undefined): ResolvedReconnectConfig {
	if (option === false) {
		return { enabled: false, maxRetries: 0, initialDelayMs: 1_000, maxDelayMs: 30_000 }
	}
	const cfg: ReconnectOptions = typeof option === 'object' ? option : {}
	return {
		enabled: cfg.enabled ?? true,
		maxRetries: Math.max(0, Math.floor(cfg.maxRetries ?? 5)),
		initialDelayMs: Math.max(50, cfg.initialDelayMs ?? 1_000),
		maxDelayMs: Math.max(50, cfg.maxDelayMs ?? 30_000)
	}
}

function isFullStation(value: Station | StreamSource): value is Station {
	return 'id' in value && 'rawUrl' in value
}

function buildDirectStation(source: StreamSource, allowPrivateUrls: boolean): Station {
	const parsed = validateStreamUrl(source.url, { allowPrivateUrls })
	const href = parsed.toString()
	const isHls = parsed.pathname.toLowerCase().endsWith('.m3u8')

	return {
		id: `url:${href}`,
		name: source.name?.trim() || parsed.hostname,
		url: href,
		rawUrl: source.url,
		codec: source.codec?.trim() ?? '',
		bitrate: source.bitrate ?? 0,
		country: '',
		countryCode: '',
		language: '',
		tags: [],
		favicon: source.favicon,
		votes: 0,
		hls: isHls
	}
}

function clampVolume(volume: number): number {
	if (!Number.isFinite(volume)) {
		throw new WavecordError('INVALID_VOLUME', `Volume must be a finite number, received ${String(volume)}`)
	}
	return Math.max(0, Math.min(1, volume))
}

export class RadioClient extends EventEmitter {
	private readonly guilds = new Map<string, GuildSession>()
	private readonly pendingConnections = new Map<string, PendingConnection>()
	private readonly guildTokens = new Map<string, number>()
	private readonly guildVolumes = new Map<string, number>()

	private readonly defaultVolume: number
	private readonly userAgent: string
	private readonly requestTimeoutMs: number
	private readonly connectionTimeoutMs: number
	private readonly enableMetadata: boolean
	private readonly reportClicks: boolean
	private readonly reconnect: ResolvedReconnectConfig
	private readonly idleTimeoutMs: number
	private readonly allowPrivateUrls: boolean

	private readonly directory: DirectoryAdapter
	private readonly voice: VoiceAdapter
	private readonly openStream: StreamOpener

	public constructor(options: RadioClientOptions = {}, adapters: RadioClientAdapters = {}) {
		super()
		this.defaultVolume = clampVolume(options.defaultVolume ?? 1)
		this.userAgent = options.userAgent?.trim() || DEFAULT_USER_AGENT
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
		this.connectionTimeoutMs = options.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS
		this.enableMetadata = options.enableMetadata ?? true
		this.reportClicks = options.reportClicks ?? true
		this.reconnect = resolveReconnectConfig(options.reconnect)
		this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? 0)
		this.allowPrivateUrls = options.allowPrivateUrls ?? false

		this.directory =
			adapters.directory ??
			new RadioBrowserDirectory({
				userAgent: this.userAgent,
				requestTimeoutMs: this.requestTimeoutMs,
				apiMirrors: options.apiMirrors
			})

		this.voice = adapters.voice ?? {
			joinVoiceChannel,
			createAudioPlayer,
			entersState
		}

		this.openStream = adapters.openStream ?? openStationStream
	}

	/**
	 * Search for radio stations from Radio Browser.
	 * @param query - Station name string or a SearchOptions object for advanced filtering
	 * @param limit - Max number of results (default: 5)
	 */
	public search(query: string | SearchOptions, limit = 5): Promise<Station[]> {
		return this.directory.search(query, limit)
	}

	/**
	 * Look up a single Radio Browser station by its UUID.
	 */
	public getStationById(id: string): Promise<Station | null> {
		return this.directory.getById(id)
	}

	/**
	 * Retrieve popular or recently clicked stations from Radio Browser.
	 */
	public getTopStations(options?: TopStationsOptions): Promise<Station[]> {
		return this.directory.getTop(options)
	}

	/**
	 * Join a voice channel and start streaming a direct HTTP(S) radio URL or playlist.
	 */
	public playUrl(
		channel: VoiceBasedChannel,
		url: string | URL,
		info: Omit<StreamSource, 'url'> = {}
	): Promise<Station> {
		return this.play(channel, {
			...info,
			url: typeof url === 'string' ? url : url.toString()
		})
	}

	/**
	 * Join a voice channel (or move to a new one in the same guild) and start streaming a station.
	 * @param channel - The voice channel to join
	 * @param query - Station name to search for, a Station object, a StreamSource, or a URL
	 * @returns The Station that is now playing
	 */
	public async play(
		channel: VoiceBasedChannel,
		query: string | Station | StreamSource | URL
	): Promise<Station> {
		const guildId = channel.guild.id
		const token = this.nextToken(guildId)

		const station = await this.resolveStationInput(query)
		if (this.isTokenStale(guildId, token)) {
			return station
		}

		const session = await this.ensureSession(channel, token)
		if (!session || this.isTokenStale(guildId, token)) {
			return station
		}

		this.clearTimers(session)
		session.token = token
		session.reconnectAttempts = 0

		const previousStation = session.station
		const volume = session.volume

		let managedStream: ManagedAudioStream
		try {
			managedStream = await this.openStream(station, {
				volume,
				userAgent: this.userAgent,
				requestTimeoutMs: this.requestTimeoutMs,
				enableMetadata: this.enableMetadata,
				allowPrivateUrls: this.allowPrivateUrls,
				onMetadata: (metadata) => {
					if (session.tearingDown || session.token !== token || !session.station) return
					session.metadata = metadata
					this.emit('metadata', metadata, session.station, guildId)
				}
			})
		} catch (error) {
			if (!session.tearingDown && !session.station) {
				this.scheduleIdleDisconnect(session)
			}
			throw error
		}

		if (session.tearingDown || this.isTokenStale(guildId, token)) {
			managedStream.destroy()
			return station
		}

		const oldStream = session.stream
		session.stream = managedStream
		session.station = station
		session.metadata = null
		session.status = 'buffering'
		session.startedAt = null

		session.player.play(managedStream.resource)
		oldStream?.destroy()

		if (previousStation && previousStation.id !== station.id) {
			this.emit('stationEnd', previousStation, guildId)
		}

		if (this.reportClicks && !station.id.startsWith('url:')) {
			void this.directory.reportClick(station.id)
		}

		return station
	}

	/**
	 * Pause playback in the given guild without leaving the voice channel.
	 * @returns `true` if playback was paused, `false` if nothing was playing
	 */
	public pause(guildId: string): boolean {
		const session = this.guilds.get(guildId)
		if (!session || !session.station) return false
		if (session.status !== 'playing' && session.status !== 'buffering') return false

		const paused = session.player.pause(true)
		if (!paused) return false

		session.status = 'paused'
		this.emit('stationPause', session.station, guildId)
		return true
	}

	/**
	 * Resume paused playback in the given guild.
	 * @returns `true` if playback resumed, `false` if the guild was not paused
	 */
	public resume(guildId: string): boolean {
		const session = this.guilds.get(guildId)
		if (!session || !session.station || session.status !== 'paused') return false

		const unpaused = session.player.unpause()
		if (!unpaused) return false

		session.status = 'playing'
		this.emit('stationResume', session.station, guildId)
		return true
	}

	/**
	 * Stop the current station without leaving the voice channel.
	 */
	public stop(guildId: string): void {
		const token = this.nextToken(guildId)
		const session = this.guilds.get(guildId)
		if (!session) return

		this.clearTimers(session)
		session.token = token

		const endedStation = session.station
		const stream = session.stream

		session.station = null
		session.metadata = null
		session.stream = null
		session.status = 'idle'
		session.startedAt = null
		session.reconnectAttempts = 0

		session.player.stop(true)
		stream?.destroy()

		this.scheduleIdleDisconnect(session)

		if (endedStation) {
			this.emit('stationEnd', endedStation, guildId)
		}
	}

	/**
	 * Stop playback and leave the voice channel.
	 */
	public disconnect(guildId: string): void {
		this.nextToken(guildId)

		const pending = this.pendingConnections.get(guildId)
		if (pending) {
			this.pendingConnections.delete(guildId)
			try {
				pending.connection.destroy()
			} catch {
				// Ignore already-destroyed connections
			}
		}

		this.teardownSession(guildId, true)
	}

	/**
	 * Disconnect from all guilds.
	 */
	public disconnectAll(): void {
		const guildIds = new Set<string>([
			...this.guilds.keys(),
			...this.pendingConnections.keys()
		])
		for (const guildId of guildIds) {
			this.disconnect(guildId)
		}
	}

	/**
	 * Disconnect from all guilds and clean up internal state.
	 */
	public destroy(): void {
		this.disconnectAll()
		this.guildVolumes.clear()
		this.guildTokens.clear()
	}

	/**
	 * Set the playback volume for a guild (persists even if called before `play`).
	 * @param guildId - The guild ID
	 * @param volume - Volume level, 0-1 (e.g. 0.5 = 50%)
	 */
	public setVolume(guildId: string, volume: number): void {
		const clamped = clampVolume(volume)
		this.guildVolumes.set(guildId, clamped)

		const session = this.guilds.get(guildId)
		if (!session) return

		session.volume = clamped
		session.stream?.resource.volume?.setVolume(clamped)
	}

	/**
	 * Get the current volume for a guild (0-1).
	 */
	public getVolume(guildId: string): number {
		return this.guilds.get(guildId)?.volume ?? this.guildVolumes.get(guildId) ?? this.defaultVolume
	}

	/**
	 * Get the currently tuned station for a guild, or null if idle/disconnected.
	 */
	public currentStation(guildId: string): Station | null {
		return this.guilds.get(guildId)?.station ?? null
	}

	/**
	 * Get the latest live ICY metadata for a guild, or null if none has arrived.
	 */
	public currentMetadata(guildId: string): StreamMetadata | null {
		return this.guilds.get(guildId)?.metadata ?? null
	}

	/**
	 * Returns whether a station is actively streaming, buffering, or reconnecting in the guild.
	 */
	public isPlaying(guildId: string): boolean {
		const session = this.guilds.get(guildId)
		if (!session || !session.station) return false
		return (
			session.status === 'playing' ||
			session.status === 'buffering' ||
			session.status === 'reconnecting'
		)
	}

	/**
	 * Returns whether playback is currently paused in the given guild.
	 */
	public isPaused(guildId: string): boolean {
		return this.guilds.get(guildId)?.status === 'paused'
	}

	/**
	 * Returns whether the bot has an active voice connection in the given guild,
	 * regardless of whether a station is currently streaming.
	 */
	public hasConnection(guildId: string): boolean {
		return this.guilds.has(guildId)
	}

	/**
	 * Returns an immutable snapshot of a guild's voice and playback state, or null if disconnected.
	 */
	public getState(guildId: string): GuildSnapshot | null {
		const session = this.guilds.get(guildId)
		if (!session) return null

		return {
			guildId: session.guildId,
			channelId: session.channelId,
			status: session.status,
			station: session.station,
			metadata: session.metadata,
			volume: session.volume,
			reconnectAttempts: session.reconnectAttempts,
			startedAt: session.startedAt
		}
	}

	/**
	 * Returns the list of guild IDs with active voice connections.
	 */
	public activeGuilds(): string[] {
		return Array.from(this.guilds.keys())
	}

	private nextToken(guildId: string): number {
		const next = (this.guildTokens.get(guildId) ?? 0) + 1
		this.guildTokens.set(guildId, next)
		return next
	}

	private isTokenStale(guildId: string, token: number): boolean {
		return this.guildTokens.get(guildId) !== token
	}

	private async resolveStationInput(query: string | Station | StreamSource | URL): Promise<Station> {
		if (typeof query === 'string') {
			const results = await this.directory.search(query, 1)
			const station = results[0]
			if (!station) {
				throw new WavecordError('STATION_NOT_FOUND', `No station found for query: ${query}`)
			}
			return station
		}

		if (query instanceof URL) {
			return buildDirectStation({ url: query.toString() }, this.allowPrivateUrls)
		}

		if (isFullStation(query)) {
			validateStreamUrl(query.url, { allowPrivateUrls: this.allowPrivateUrls })
			return query
		}

		return buildDirectStation(query, this.allowPrivateUrls)
	}

	private async ensureSession(channel: VoiceBasedChannel, token: number): Promise<GuildSession | null> {
		const guildId = channel.guild.id
		const existing = this.guilds.get(guildId)

		if (existing && !existing.tearingDown) {
			if (existing.channelId === channel.id) {
				return existing
			}

			// Move to the requested voice channel inside the same guild
			const newConnection = await this.connectVoice(channel, token)
			if (!newConnection || this.isTokenStale(guildId, token) || existing.tearingDown) {
				return null
			}

			const previousConnection = existing.connection
			this.detachConnectionListeners(previousConnection, existing)
			try {
				previousConnection.destroy()
			} catch {
				// Ignore already-destroyed connection
			}

			existing.connection = newConnection
			existing.channelId = channel.id
			newConnection.subscribe(existing.player)
			this.attachConnectionListeners(newConnection, existing)
			return existing
		}

		const connection = await this.connectVoice(channel, token)
		if (!connection || this.isTokenStale(guildId, token)) {
			return null
		}

		// Re-check in case another call created a session while awaiting Ready
		const concurrent = this.guilds.get(guildId)
		if (concurrent && !concurrent.tearingDown) {
			return concurrent
		}

		const player = this.voice.createAudioPlayer()
		connection.subscribe(player)

		const session: GuildSession = {
			guildId,
			channelId: channel.id,
			connection,
			player,
			stream: null,
			station: null,
			metadata: null,
			status: 'idle',
			volume: this.guildVolumes.get(guildId) ?? this.defaultVolume,
			token,
			reconnectAttempts: 0,
			reconnectTimer: null,
			idleTimer: null,
			startedAt: null,
			tearingDown: false,
			onDisconnected: () => {},
			onDestroyed: () => {}
		}

		this.guilds.set(guildId, session)
		this.attachConnectionListeners(connection, session)
		this.attachPlayerListeners(player, session)

		return session
	}

	private async connectVoice(channel: VoiceBasedChannel, token: number): Promise<VoiceConnection | null> {
		const guildId = channel.guild.id
		const pending = this.pendingConnections.get(guildId)

		if (pending) {
			if (pending.channelId === channel.id) {
				return await pending.ready
			}

			// Switching channels before the previous join completed
			this.pendingConnections.delete(guildId)
			try {
				pending.connection.destroy()
			} catch {
				// Ignore
			}
		}

		const connection = this.voice.joinVoiceChannel({
			channelId: channel.id,
			guildId,
			adapterCreator: channel.guild.voiceAdapterCreator
		})

		const ready = this.voice
			.entersState(connection, VoiceConnectionStatus.Ready, this.connectionTimeoutMs)
			.then(() => connection)
			.catch((error: unknown) => {
				try {
					connection.destroy()
				} catch {
					// Ignore
				}
				throw new WavecordError(
					'CONNECTION_FAILED',
					`Failed to connect to voice channel ${channel.id} in guild ${guildId}.`,
					{ cause: error }
				)
			})

		const record: PendingConnection = { channelId: channel.id, connection, ready }
		this.pendingConnections.set(guildId, record)

		try {
			const established = await ready
			if (this.pendingConnections.get(guildId) === record) {
				this.pendingConnections.delete(guildId)
			}

			if (this.isTokenStale(guildId, token) && !this.guilds.has(guildId)) {
				try {
					established.destroy()
				} catch {
					// Ignore
				}
				return null
			}

			return established
		} catch (error) {
			if (this.pendingConnections.get(guildId) === record) {
				this.pendingConnections.delete(guildId)
			}
			throw error
		}
	}

	private attachConnectionListeners(connection: VoiceConnection, session: GuildSession): void {
		const { guildId } = session

		session.onDisconnected = () => {
			void (async () => {
				if (session.tearingDown || session.connection !== connection) return
				try {
					await Promise.race([
						this.voice.entersState(connection, VoiceConnectionStatus.Signalling, VOICE_RECONNECT_GRACE_MS),
						this.voice.entersState(connection, VoiceConnectionStatus.Connecting, VOICE_RECONNECT_GRACE_MS)
					])
				} catch (error) {
					if (session.tearingDown || session.connection !== connection) return
					const err =
						error instanceof Error
							? error
							: new WavecordError('CONNECTION_FAILED', `Voice connection lost in guild ${guildId}.`)
					this.emit('error', err, guildId)
					this.teardownSession(guildId, true)
				}
			})()
		}

		session.onDestroyed = () => {
			if (session.tearingDown || session.connection !== connection) return
			this.teardownSession(guildId, false)
		}

		connection.on(VoiceConnectionStatus.Disconnected, session.onDisconnected)
		connection.on(VoiceConnectionStatus.Destroyed, session.onDestroyed)
	}

	private detachConnectionListeners(connection: VoiceConnection, session: GuildSession): void {
		connection.off(VoiceConnectionStatus.Disconnected, session.onDisconnected)
		connection.off(VoiceConnectionStatus.Destroyed, session.onDestroyed)
	}

	private attachPlayerListeners(player: AudioPlayer, session: GuildSession): void {
		const { guildId } = session

		player.on('stateChange', (oldState, newState) => {
			if (session.tearingDown) return

			if (newState.status === AudioPlayerStatus.Playing) {
				if (!session.stream || newState.resource !== session.stream.resource || !session.station) {
					return
				}

				if (session.status === 'reconnecting') {
					session.status = 'playing'
					session.reconnectAttempts = 0
					session.startedAt = new Date()
					this.emit('reconnected', session.station, guildId)
				} else if (session.status === 'buffering') {
					session.status = 'playing'
					session.startedAt = new Date()
					this.emit('stationStart', session.station, guildId)
				}
				return
			}

			if (
				newState.status === AudioPlayerStatus.Idle &&
				oldState.status !== AudioPlayerStatus.Idle
			) {
				if (!session.station || !session.stream) return
				if ('resource' in oldState && oldState.resource !== session.stream.resource) {
					return
				}

				this.handleStreamDrop(session, session.token)
			}
		})

		player.on('error', (error) => {
			if (session.tearingDown) return
			if (session.stream && error.resource && error.resource !== session.stream.resource) {
				return
			}
			this.emit('error', error, guildId)
		})
	}

	private handleStreamDrop(session: GuildSession, expectedToken: number): void {
		if (session.tearingDown || session.token !== expectedToken || !session.station) return
		if (session.reconnectTimer) return

		const { guildId, station } = session

		// Destroy dead stream cleanly before attempting recovery
		const deadStream = session.stream
		session.stream = null
		deadStream?.destroy()

		if (!this.reconnect.enabled || session.reconnectAttempts >= this.reconnect.maxRetries) {
			session.station = null
			session.metadata = null
			session.status = 'idle'
			session.startedAt = null
			const attemptsMade = session.reconnectAttempts
			session.reconnectAttempts = 0

			this.scheduleIdleDisconnect(session)

			if (this.reconnect.enabled) {
				this.emit(
					'error',
					new WavecordError(
						'RECONNECT_EXHAUSTED',
						`Stream "${station.name}" dropped and failed to reconnect after ${attemptsMade} attempt(s).`
					),
					guildId
				)
			}
			this.emit('stationEnd', station, guildId)
			return
		}

		session.reconnectAttempts += 1
		const attempt = session.reconnectAttempts
		const delayMs = Math.min(
			this.reconnect.initialDelayMs * 2 ** (attempt - 1),
			this.reconnect.maxDelayMs
		)
		session.status = 'reconnecting'

		this.emit('reconnecting', station, attempt, delayMs, guildId)

		session.reconnectTimer = setTimeout(() => {
			session.reconnectTimer = null
			void this.attemptStreamReconnect(session, station, expectedToken)
		}, delayMs)
	}

	private async attemptStreamReconnect(
		session: GuildSession,
		station: Station,
		expectedToken: number
	): Promise<void> {
		if (session.tearingDown || session.token !== expectedToken || session.station?.id !== station.id) {
			return
		}

		const { guildId } = session

		try {
			const managedStream = await this.openStream(station, {
				volume: session.volume,
				userAgent: this.userAgent,
				requestTimeoutMs: this.requestTimeoutMs,
				enableMetadata: this.enableMetadata,
				allowPrivateUrls: this.allowPrivateUrls,
				onMetadata: (metadata) => {
					if (session.tearingDown || session.token !== expectedToken || !session.station) return
					session.metadata = metadata
					this.emit('metadata', metadata, session.station, guildId)
				}
			})

			if (session.tearingDown || session.token !== expectedToken) {
				managedStream.destroy()
				return
			}

			session.stream = managedStream
			session.player.play(managedStream.resource)
		} catch (error) {
			if (session.tearingDown || session.token !== expectedToken) return
			const err =
				error instanceof Error
					? error
					: new WavecordError('STREAM_UNREACHABLE', `Reconnect attempt failed for ${station.name}`)
			this.emit('error', err, guildId)
			this.handleStreamDrop(session, expectedToken)
		}
	}

	private teardownSession(guildId: string, destroyConnection: boolean): void {
		const session = this.guilds.get(guildId)
		if (!session || session.tearingDown) return

		session.tearingDown = true
		this.clearTimers(session)
		this.guilds.delete(guildId)

		const endedStation = session.station
		const stream = session.stream

		session.station = null
		session.metadata = null
		session.stream = null
		session.status = 'idle'
		session.startedAt = null

		this.detachConnectionListeners(session.connection, session)
		session.player.stop(true)
		stream?.destroy()

		if (destroyConnection) {
			try {
				session.connection.destroy()
			} catch {
				// Ignore already-destroyed connection
			}
		}

		if (endedStation) {
			this.emit('stationEnd', endedStation, guildId)
		}
		this.emit('disconnect', guildId)
	}

	private clearTimers(session: GuildSession): void {
		if (session.reconnectTimer) {
			clearTimeout(session.reconnectTimer)
			session.reconnectTimer = null
		}
		if (session.idleTimer) {
			clearTimeout(session.idleTimer)
			session.idleTimer = null
		}
	}

	private scheduleIdleDisconnect(session: GuildSession): void {
		if (this.idleTimeoutMs <= 0 || session.tearingDown) return
		if (session.idleTimer) clearTimeout(session.idleTimer)
		session.idleTimer = setTimeout(() => {
			session.idleTimer = null
			if (!session.tearingDown && session.status === 'idle' && !session.station) {
				this.disconnect(session.guildId)
			}
		}, this.idleTimeoutMs)
	}

	// Typed EventEmitter overloads
	public override on<K extends keyof RadioEvents>(event: K, listener: (...args: RadioEvents[K]) => void): this
	public override on(event: string | symbol, listener: (...args: unknown[]) => void): this
	public override on(event: string | symbol, listener: (...args: unknown[]) => void): this {
		return super.on(event, listener)
	}

	public override once<K extends keyof RadioEvents>(event: K, listener: (...args: RadioEvents[K]) => void): this
	public override once(event: string | symbol, listener: (...args: unknown[]) => void): this
	public override once(event: string | symbol, listener: (...args: unknown[]) => void): this {
		return super.once(event, listener)
	}

	public override off<K extends keyof RadioEvents>(event: K, listener: (...args: RadioEvents[K]) => void): this
	public override off(event: string | symbol, listener: (...args: unknown[]) => void): this
	public override off(event: string | symbol, listener: (...args: unknown[]) => void): this {
		return super.off(event, listener)
	}

	public override removeListener<K extends keyof RadioEvents>(
		event: K,
		listener: (...args: RadioEvents[K]) => void
	): this
	public override removeListener(event: string | symbol, listener: (...args: unknown[]) => void): this
	public override removeListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
		return super.removeListener(event, listener)
	}

	public override prependListener<K extends keyof RadioEvents>(
		event: K,
		listener: (...args: RadioEvents[K]) => void
	): this
	public override prependListener(event: string | symbol, listener: (...args: unknown[]) => void): this
	public override prependListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
		return super.prependListener(event, listener)
	}

	public override emit<K extends keyof RadioEvents>(event: K, ...args: RadioEvents[K]): boolean
	public override emit(event: string | symbol, ...args: unknown[]): boolean
	public override emit(event: string | symbol, ...args: unknown[]): boolean {
		return super.emit(event, ...args)
	}
}
