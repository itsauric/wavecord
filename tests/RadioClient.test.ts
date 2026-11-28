import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { AudioPlayerStatus, VoiceConnectionStatus } from '@discordjs/voice'
import type { AudioPlayer, AudioResource, VoiceConnection } from '@discordjs/voice'
import type { VoiceBasedChannel } from 'discord.js'
import type { DirectoryAdapter } from '../src/directory.js'
import { WavecordError } from '../src/errors.js'
import { RadioClient } from '../src/RadioClient.js'
import type { RadioClientAdapters, StreamOpener, VoiceAdapter } from '../src/RadioClient.js'
import type { ManagedAudioStream, StreamOpenOptions } from '../src/stream.js'
import type { Station, StreamMetadata } from '../src/types.js'

const STATION_A: Station = {
	id: 'station-a',
	name: 'World News Radio',
	url: 'https://stream.example.com/news.mp3',
	rawUrl: 'https://stream.example.com/news.mp3',
	codec: 'MP3',
	bitrate: 128,
	country: 'United Kingdom',
	countryCode: 'GB',
	language: 'english',
	tags: ['news', 'talk'],
	favicon: undefined,
	votes: 500
}

const STATION_B: Station = {
	id: 'station-b',
	name: 'Science & Space FM',
	url: 'https://stream.example.com/science.aac',
	rawUrl: 'https://stream.example.com/science.aac',
	codec: 'AAC',
	bitrate: 192,
	country: 'Canada',
	countryCode: 'CA',
	language: 'english',
	tags: ['science', 'documentary'],
	favicon: undefined,
	votes: 320
}

class FakeVoiceConnection extends EventEmitter {
	public destroyed = false
	public subscriptions: FakeAudioPlayer[] = []
	public readonly channelId: string
	public readonly guildId: string

	public constructor(channelId: string, guildId: string) {
		super()
		this.channelId = channelId
		this.guildId = guildId
	}

	public subscribe(player: FakeAudioPlayer): void {
		this.subscriptions.push(player)
	}

	public destroy(): void {
		if (this.destroyed) return
		this.destroyed = true
		this.emit(VoiceConnectionStatus.Destroyed)
	}
}

class FakeAudioPlayer extends EventEmitter {
	public state: { status: AudioPlayerStatus; resource?: AudioResource<Station> } = {
		status: AudioPlayerStatus.Idle
	}

	public play(resource: AudioResource<Station>): void {
		const prev = this.state
		this.state = { status: AudioPlayerStatus.Buffering, resource }
		this.emit('stateChange', prev, this.state)
	}

	public markPlaying(): void {
		const prev = this.state
		this.state = { status: AudioPlayerStatus.Playing, resource: prev.resource }
		this.emit('stateChange', prev, this.state)
	}

	public simulateDrop(): void {
		const prev = this.state
		this.state = { status: AudioPlayerStatus.Idle }
		this.emit('stateChange', prev, this.state)
	}

	public pause(): boolean {
		if (this.state.status !== AudioPlayerStatus.Playing && this.state.status !== AudioPlayerStatus.Buffering) {
			return false
		}
		const prev = this.state
		this.state = { status: AudioPlayerStatus.Paused, resource: prev.resource }
		this.emit('stateChange', prev, this.state)
		return true
	}

	public unpause(): boolean {
		if (this.state.status !== AudioPlayerStatus.Paused) return false
		const prev = this.state
		this.state = { status: AudioPlayerStatus.Playing, resource: prev.resource }
		this.emit('stateChange', prev, this.state)
		return true
	}

	public stop(): boolean {
		const prev = this.state
		this.state = { status: AudioPlayerStatus.Idle }
		this.emit('stateChange', prev, this.state)
		return true
	}
}

function fakeChannel(guildId: string, channelId: string): VoiceBasedChannel {
	return {
		id: channelId,
		guild: {
			id: guildId,
			voiceAdapterCreator: {} as never
		}
	} as unknown as VoiceBasedChannel
}

interface Harness {
	client: RadioClient
	connections: FakeVoiceConnection[]
	players: FakeAudioPlayer[]
	streams: Array<{
		station: Station
		volume: number
		destroyed: boolean
		onMetadata?: (meta: StreamMetadata) => void
	}>
	reportedClicks: string[]
	setEntersState: (fn: (conn: FakeVoiceConnection, status: VoiceConnectionStatus) => Promise<void>) => void
	setOpenStream: (fn: StreamOpener) => void
}

function createHarness(
	options: ConstructorParameters<typeof RadioClient>[0] = {},
	directoryOverrides: Partial<DirectoryAdapter> = {}
): Harness {
	const connections: FakeVoiceConnection[] = []
	const players: FakeAudioPlayer[] = []
	const streams: Harness['streams'] = []
	const reportedClicks: string[] = []

	let entersStateImpl = async (_conn: FakeVoiceConnection, _status: VoiceConnectionStatus): Promise<void> => {}

	const defaultOpenStream: StreamOpener = async (station, opts: StreamOpenOptions): Promise<ManagedAudioStream> => {
		const record = {
			station,
			volume: opts.volume,
			destroyed: false,
			onMetadata: opts.onMetadata
		}
		streams.push(record)

		const resource = {
			metadata: station,
			volume: {
				setVolume(v: number) {
					record.volume = v
				}
			}
		} as unknown as AudioResource<Station>

		return {
			resource,
			resolvedUrl: station.url,
			isHls: Boolean(station.hls),
			destroy() {
				record.destroyed = true
			}
		}
	}

	let openStreamImpl: StreamOpener = defaultOpenStream

	const directory: DirectoryAdapter = {
		search: async (query) => {
			if (typeof query === 'string' && query.toLowerCase().includes('news')) return [STATION_A]
			if (typeof query === 'string' && query.toLowerCase().includes('science')) return [STATION_B]
			return []
		},
		getById: async (id) => (id === STATION_A.id ? STATION_A : null),
		getTop: async () => [STATION_A, STATION_B],
		reportClick: async (id) => {
			reportedClicks.push(id)
		},
		...directoryOverrides
	}

	const voice: VoiceAdapter = {
		joinVoiceChannel: ((cfg: { channelId: string; guildId: string }) => {
			const conn = new FakeVoiceConnection(cfg.channelId, cfg.guildId)
			connections.push(conn)
			return conn as unknown as VoiceConnection
		}) as unknown as VoiceAdapter['joinVoiceChannel'],
		createAudioPlayer: (() => {
			const player = new FakeAudioPlayer()
			players.push(player)
			return player as unknown as AudioPlayer
		}) as unknown as VoiceAdapter['createAudioPlayer'],
		entersState: ((conn: FakeVoiceConnection, status: VoiceConnectionStatus) =>
			entersStateImpl(conn, status)) as unknown as VoiceAdapter['entersState']
	}

	const adapters: RadioClientAdapters = {
		directory,
		voice,
		openStream: (station, opts) => openStreamImpl(station, opts)
	}

	const client = new RadioClient(options, adapters)

	return {
		client,
		connections,
		players,
		streams,
		reportedClicks,
		setEntersState: (fn) => {
			entersStateImpl = fn
		},
		setOpenStream: (fn) => {
			openStreamImpl = fn
		}
	}
}

describe('RadioClient state machine', () => {
	it('plays a station, transitions buffering -> playing, emits stationStart, and reports click', async () => {
		const h = createHarness()
		const started: Array<[Station, string]> = []
		h.client.on('stationStart', (s, g) => started.push([s, g]))

		const station = await h.client.play(fakeChannel('g1', 'c1'), 'news')
		assert.equal(station.id, STATION_A.id)
		assert.equal(h.client.hasConnection('g1'), true)
		assert.equal(h.client.isPlaying('g1'), true)
		assert.equal(h.client.currentStation('g1')?.id, STATION_A.id)
		assert.equal(h.client.getState('g1')?.status, 'buffering')
		assert.deepEqual(h.client.activeGuilds(), ['g1'])
		assert.equal(started.length, 0)

		h.players[0].markPlaying()
		assert.equal(started.length, 1)
		assert.equal(started[0][0].id, STATION_A.id)
		assert.equal(started[0][1], 'g1')
		assert.equal(h.client.getState('g1')?.status, 'playing')
		assert.ok(h.client.getState('g1')?.startedAt instanceof Date)
		assert.deepEqual(h.reportedClicks, [STATION_A.id])
	})

	it('supports direct playUrl, URL objects, getStationById, and getTopStations', async () => {
		const h = createHarness()

		const found = await h.client.getStationById(STATION_A.id)
		assert.equal(found?.id, STATION_A.id)

		const top = await h.client.getTopStations({ by: 'votes', limit: 2 })
		assert.equal(top.length, 2)

		const custom = await h.client.playUrl(fakeChannel('g1', 'c1'), 'https://radio.example.com/custom.mp3', {
			name: 'Custom Public Radio',
			codec: 'MP3',
			bitrate: 192
		})
		assert.equal(custom.name, 'Custom Public Radio')
		assert.equal(custom.id, 'url:https://radio.example.com/custom.mp3')
		assert.deepEqual(h.reportedClicks, []) // synthetic url: streams are not reported to Radio Browser

		const fromUrl = await h.client.play(fakeChannel('g1', 'c1'), new URL('https://radio.example.com/two.aac'))
		assert.equal(fromUrl.name, 'radio.example.com')
		assert.equal(h.streams[0].destroyed, true)
	})

	it('throws STATION_NOT_FOUND when search finds nothing', async () => {
		const h = createHarness()
		await assert.rejects(
			() => h.client.play(fakeChannel('g1', 'c1'), 'nonexistent'),
			(err: unknown) => err instanceof WavecordError && err.code === 'STATION_NOT_FOUND'
		)
		assert.equal(h.connections.length, 0)
	})

	it('persists volume set before play, updates live volume, clamps range, and rejects NaN', async () => {
		const h = createHarness({ defaultVolume: 0.8 })
		assert.equal(h.client.getVolume('g1'), 0.8)

		h.client.setVolume('g1', 0.35)
		assert.equal(h.client.getVolume('g1'), 0.35)

		await h.client.play(fakeChannel('g1', 'c1'), STATION_A)
		assert.equal(h.streams[0].volume, 0.35)

		h.client.setVolume('g1', 5)
		assert.equal(h.client.getVolume('g1'), 1)
		assert.equal(h.streams[0].volume, 1)

		h.client.setVolume('g1', -2)
		assert.equal(h.client.getVolume('g1'), 0)
		assert.equal(h.streams[0].volume, 0)

		assert.throws(
			() => h.client.setVolume('g1', Number.NaN),
			(err: unknown) => err instanceof WavecordError && err.code === 'INVALID_VOLUME'
		)
	})

	it('supports pause, resume, stop, and off()', async () => {
		const h = createHarness()
		const events: string[] = []
		const onPause = (s: Station) => events.push(`pause:${s.id}`)
		h.client.on('stationPause', onPause)
		h.client.on('stationResume', (s) => events.push(`resume:${s.id}`))
		h.client.on('stationEnd', (s) => events.push(`end:${s.id}`))

		await h.client.play(fakeChannel('g1', 'c1'), STATION_A)
		h.players[0].markPlaying()

		assert.equal(h.client.pause('g1'), true)
		assert.equal(h.client.isPaused('g1'), true)
		assert.equal(h.client.isPlaying('g1'), false)
		assert.equal(h.client.pause('g1'), false)

		assert.equal(h.client.resume('g1'), true)
		assert.equal(h.client.isPaused('g1'), false)
		assert.equal(h.client.isPlaying('g1'), true)

		h.client.off('stationPause', onPause)
		assert.equal(h.client.pause('g1'), true)
		assert.equal(events.filter((e) => e.startsWith('pause:')).length, 1)

		h.client.stop('g1')
		assert.equal(h.client.hasConnection('g1'), true)
		assert.equal(h.client.isPlaying('g1'), false)
		assert.equal(h.client.currentStation('g1'), null)
		assert.equal(h.streams[0].destroyed, true)
		assert.deepEqual(events, ['pause:station-a', 'resume:station-a', 'end:station-a'])
	})

	it('moves seamlessly when play() is called with a different voice channel in the same guild', async () => {
		const h = createHarness()
		const events: string[] = []
		h.client.on('stationStart', (s) => events.push(`start:${s.id}`))
		h.client.on('stationEnd', (s) => events.push(`end:${s.id}`))
		h.client.on('disconnect', (g) => events.push(`disconnect:${g}`))

		await h.client.play(fakeChannel('g1', 'chan-1'), STATION_A)
		h.players[0].markPlaying()

		await h.client.play(fakeChannel('g1', 'chan-2'), STATION_B)
		h.players[0].markPlaying()

		assert.equal(h.connections.length, 2)
		assert.equal(h.connections[0].destroyed, true)
		assert.equal(h.connections[1].channelId, 'chan-2')
		assert.equal(h.connections[1].subscriptions.length, 1)
		assert.equal(h.client.getState('g1')?.channelId, 'chan-2')
		// Moving channels must NOT emit a spurious disconnect event
		assert.deepEqual(events, ['start:station-a', 'end:station-a', 'start:station-b'])
	})

	it('prevents concurrent play() races and stale stationStart listeners', async () => {
		let releaseFirstSearch!: () => void
		const firstSearchGate = new Promise<void>((r) => {
			releaseFirstSearch = r
		})

		const h = createHarness({}, {
			search: async (query) => {
				if (query === 'slow') {
					await firstSearchGate
					return [STATION_A]
				}
				return [STATION_B]
			}
		})

		const started: string[] = []
		h.client.on('stationStart', (s) => started.push(s.id))

		const firstPromise = h.client.play(fakeChannel('g1', 'c1'), 'slow')
		const secondPromise = h.client.play(fakeChannel('g1', 'c1'), 'fast')

		await secondPromise
		releaseFirstSearch()
		await firstPromise

		h.players[0].markPlaying()

		assert.equal(h.connections.length, 1)
		assert.equal(h.streams.length, 1)
		assert.equal(h.client.currentStation('g1')?.id, STATION_B.id)
		assert.deepEqual(started, [STATION_B.id])
	})

	it('emits stationEnd and disconnect exactly ONCE when voice disconnects permanently', async () => {
		const h = createHarness()
		h.setEntersState(async (_conn, status) => {
			if (status === VoiceConnectionStatus.Ready) return
			throw new Error('reconnect timed out')
		})

		let endCount = 0
		let disconnectCount = 0
		let errorCount = 0
		h.client.on('stationEnd', () => {
			endCount += 1
		})
		h.client.on('disconnect', () => {
			disconnectCount += 1
		})
		h.client.on('error', () => {
			errorCount += 1
		})

		await h.client.play(fakeChannel('g1', 'c1'), STATION_A)
		h.players[0].markPlaying()

		h.connections[0].emit(VoiceConnectionStatus.Disconnected)
		await new Promise((r) => setTimeout(r, 30))

		assert.equal(errorCount, 1)
		assert.equal(endCount, 1)
		assert.equal(disconnectCount, 1)
		assert.equal(h.client.hasConnection('g1'), false)
		assert.equal(h.streams[0].destroyed, true)
	})

	it('reconnects automatically with exponential backoff on unexpected stream drops', async () => {
		const h = createHarness({
			reconnect: { enabled: true, maxRetries: 3, initialDelayMs: 50, maxDelayMs: 200 }
		})

		const reconnectingCalls: Array<[number, number]> = []
		let reconnectedCount = 0
		h.client.on('reconnecting', (_s, attempt, delay) => reconnectingCalls.push([attempt, delay]))
		h.client.on('reconnected', () => {
			reconnectedCount += 1
		})
		h.client.on('error', () => {})

		await h.client.play(fakeChannel('g1', 'c1'), STATION_A)
		h.players[0].markPlaying()

		// Fail attempt 1, succeed attempt 2
		let openCalls = 0
		const originalStreams = h.streams
		h.setOpenStream(async (station, opts) => {
			openCalls += 1
			if (openCalls === 1) {
				throw new WavecordError('STREAM_UNREACHABLE', 'temporary 503')
			}
			const record = { station, volume: opts.volume, destroyed: false, onMetadata: opts.onMetadata }
			originalStreams.push(record)
			return {
				resource: { metadata: station, volume: { setVolume() {} } } as unknown as AudioResource<Station>,
				resolvedUrl: station.url,
				isHls: false,
				destroy() {
					record.destroyed = true
				}
			}
		})

		h.players[0].simulateDrop()
		assert.equal(h.client.getState('g1')?.status, 'reconnecting')
		assert.equal(h.streams[0].destroyed, true)

		// Wait for attempt 1 (50ms) + attempt 2 (100ms)
		await new Promise((r) => setTimeout(r, 240))
		h.players[0].markPlaying()

		assert.deepEqual(reconnectingCalls, [
			[1, 50],
			[2, 100]
		])
		assert.equal(reconnectedCount, 1)
		assert.equal(h.client.getState('g1')?.status, 'playing')
		assert.equal(h.client.getState('g1')?.reconnectAttempts, 0)
	})

	it('emits RECONNECT_EXHAUSTED and stationEnd when retries run out', async () => {
		const h = createHarness({
			reconnect: { enabled: true, maxRetries: 2, initialDelayMs: 50, maxDelayMs: 100 }
		})

		const errorCodes: string[] = []
		let endCount = 0
		h.client.on('error', (err) => {
			if (err instanceof WavecordError) errorCodes.push(err.code)
		})
		h.client.on('stationEnd', () => {
			endCount += 1
		})

		await h.client.play(fakeChannel('g1', 'c1'), STATION_A)
		h.players[0].markPlaying()

		h.setOpenStream(async () => {
			throw new WavecordError('STREAM_UNREACHABLE', 'still down')
		})

		h.players[0].simulateDrop()
		await new Promise((r) => setTimeout(r, 260))

		assert.equal(endCount, 1)
		assert.ok(errorCodes.includes('RECONNECT_EXHAUSTED'))
		assert.equal(h.client.isPlaying('g1'), false)
		assert.equal(h.client.currentStation('g1'), null)
		assert.equal(h.client.getState('g1')?.status, 'idle')
	})

	it('forwards live ICY metadata events and resets metadata on stop', async () => {
		const h = createHarness()
		const received: StreamMetadata[] = []
		h.client.on('metadata', (meta) => received.push(meta))

		await h.client.play(fakeChannel('g1', 'c1'), STATION_A)
		h.players[0].markPlaying()

		const meta: StreamMetadata = {
			raw: 'BBC World Service - Global News',
			title: 'BBC World Service - Global News',
			artist: 'BBC World Service',
			track: 'Global News',
			receivedAt: new Date()
		}
		h.streams[0].onMetadata?.(meta)

		assert.equal(received.length, 1)
		assert.equal(h.client.currentMetadata('g1')?.title, 'BBC World Service - Global News')
		assert.equal(h.client.getState('g1')?.metadata?.track, 'Global News')

		h.client.stop('g1')
		assert.equal(h.client.currentMetadata('g1'), null)
		// Stale metadata callback from old stream must be ignored
		h.streams[0].onMetadata?.(meta)
		assert.equal(received.length, 1)
	})

	it('auto-disconnects after idleTimeoutMs and cleans up on destroy()', async () => {
		const h = createHarness({ idleTimeoutMs: 60 })
		let disconnected = false
		h.client.on('disconnect', () => {
			disconnected = true
		})

		await h.client.play(fakeChannel('g1', 'c1'), STATION_A)
		h.players[0].markPlaying()
		h.client.stop('g1')

		assert.equal(h.client.hasConnection('g1'), true)
		await new Promise((r) => setTimeout(r, 110))
		assert.equal(disconnected, true)
		assert.equal(h.client.hasConnection('g1'), false)

		await h.client.play(fakeChannel('g2', 'c2'), STATION_B)
		h.client.destroy()
		assert.deepEqual(h.client.activeGuilds(), [])
	})
})
