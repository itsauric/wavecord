import { Readable } from 'node:stream'
import type { Duplex } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { createAudioResource, StreamType } from '@discordjs/voice'
import type { AudioResource } from '@discordjs/voice'
import prism from 'prism-media'
import { WavecordError } from './errors.js'
import { IcyDemuxer } from './icy.js'
import type { Station, StreamMetadata } from './types.js'
import { isHlsPlaylist, isPlaylistCandidate, parsePlaylist, validateStreamUrl } from './url.js'

const MAX_REDIRECTS = 5
const MAX_PLAYLIST_DEPTH = 3
const MAX_PLAYLIST_BYTES = 64 * 1024

export interface ManagedAudioStream {
	readonly resource: AudioResource<Station>
	readonly resolvedUrl: string
	readonly isHls: boolean
	readonly destroy: () => void
}

export interface StreamOpenOptions {
	volume: number
	userAgent: string
	requestTimeoutMs: number
	enableMetadata: boolean
	allowPrivateUrls: boolean
	onMetadata?: (metadata: StreamMetadata) => void
	fetchImpl?: typeof fetch
	createTranscoder?: (args: string[]) => Duplex
	createResource?: (stream: Readable, station: Station, volume: number) => AudioResource<Station>
}

type ResolvedStream =
	| {
			mode: 'ffmpeg-url'
			url: string
			isHls: boolean
	  }
	| {
			mode: 'piped'
			url: string
			isHls: false
			body: WebReadableStream<Uint8Array>
			abortController: AbortController
			metaInt: number
			stationName?: string
	  }

function isHttpProtocolParseError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false
	const err = error as { message?: string; code?: string; cause?: unknown }
	const text = `${err.code ?? ''} ${err.message ?? ''}`.toUpperCase()
	if (
		text.includes('HPE_INVALID') ||
		text.includes('INVALID HTTP') ||
		text.includes('UND_ERR_INVALID') ||
		text.includes('EXPECTED HTTP/')
	) {
		return true
	}
	if (err.cause && err.cause !== error) {
		return isHttpProtocolParseError(err.cause)
	}
	return false
}

async function readLimitedText(body: WebReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
	const reader = body.getReader()
	const chunks: Uint8Array[] = []
	let total = 0

	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			if (!value) continue

			const remaining = maxBytes - total
			if (value.byteLength >= remaining) {
				chunks.push(value.subarray(0, remaining))
				break
			}
			chunks.push(value)
			total += value.byteLength
		}
	} finally {
		await reader.cancel().catch(() => {})
	}

	return Buffer.concat(chunks).toString('utf8')
}

async function resolvePlayableStream(
	initialUrl: string,
	stationIsHls: boolean,
	options: StreamOpenOptions
): Promise<ResolvedStream> {
	const fetchImpl = options.fetchImpl ?? fetch
	const validateOpts = { allowPrivateUrls: options.allowPrivateUrls }

	let currentUrl = validateStreamUrl(initialUrl, validateOpts).toString()
	const visited = new Set<string>()
	let playlistDepth = 0

	while (true) {
		if (visited.has(currentUrl)) {
			throw new WavecordError('STREAM_UNREACHABLE', `Redirect or playlist loop detected for ${currentUrl}`)
		}
		visited.add(currentUrl)

		let redirects = 0
		let response: Response | null = null
		let controller: AbortController | null = null
		let timeout: ReturnType<typeof setTimeout> | null = null

		while (redirects <= MAX_REDIRECTS) {
			controller = new AbortController()
			timeout = setTimeout(() => controller?.abort(), options.requestTimeoutMs)

			try {
				response = await fetchImpl(currentUrl, {
					method: 'GET',
					redirect: 'manual',
					signal: controller.signal,
					headers: {
						'User-Agent': options.userAgent,
						'Icy-MetaData': options.enableMetadata ? '1' : '0'
					}
				})
			} catch (error) {
				if (timeout) clearTimeout(timeout)
				// Older Shoutcast v1 servers reply with "ICY 200 OK" instead of "HTTP/1.0 200 OK".
				// Undici rejects that non-standard status line, whereas FFmpeg handles it natively.
				if (isHttpProtocolParseError(error)) {
					return {
						mode: 'ffmpeg-url',
						url: currentUrl,
						isHls: stationIsHls
					}
				}
				throw new WavecordError('STREAM_UNREACHABLE', `Failed to connect to stream: ${currentUrl}`, {
					cause: error
				})
			}

			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get('location')
				await response.body?.cancel().catch(() => {})
				if (timeout) clearTimeout(timeout)

				if (!location) {
					throw new WavecordError(
						'STREAM_UNREACHABLE',
						`Stream returned redirect (${response.status}) without a Location header.`
					)
				}

				const nextUrl = new URL(location, currentUrl).toString()
				currentUrl = validateStreamUrl(nextUrl, validateOpts).toString()
				redirects += 1
				continue
			}

			break
		}

		if (!response || !controller) {
			throw new WavecordError('STREAM_UNREACHABLE', `Too many redirects for stream: ${initialUrl}`)
		}

		if (redirects > MAX_REDIRECTS) {
			await response.body?.cancel().catch(() => {})
			if (timeout) clearTimeout(timeout)
			throw new WavecordError('STREAM_UNREACHABLE', `Too many redirects for stream: ${initialUrl}`)
		}

		if (!response.ok) {
			await response.body?.cancel().catch(() => {})
			if (timeout) clearTimeout(timeout)
			throw new WavecordError(
				'STREAM_UNREACHABLE',
				`Stream server responded with HTTP ${response.status} for ${currentUrl}`
			)
		}

		const contentType = response.headers.get('content-type') ?? ''

		if (isPlaylistCandidate(contentType, currentUrl)) {
			if (!response.body) {
				if (timeout) clearTimeout(timeout)
				if (isHlsPlaylist(undefined, contentType, currentUrl) || stationIsHls) {
					return { mode: 'ffmpeg-url', url: currentUrl, isHls: true }
				}
				throw new WavecordError('PLAYLIST_EMPTY', `Playlist response had no body: ${currentUrl}`)
			}

			let playlistText: string
			try {
				playlistText = await readLimitedText(response.body as unknown as WebReadableStream<Uint8Array>, MAX_PLAYLIST_BYTES)
			} finally {
				if (timeout) clearTimeout(timeout)
			}

			if (isHlsPlaylist(playlistText, contentType, currentUrl)) {
				return { mode: 'ffmpeg-url', url: currentUrl, isHls: true }
			}

			if (playlistDepth >= MAX_PLAYLIST_DEPTH) {
				throw new WavecordError('PLAYLIST_EMPTY', `Exceeded maximum playlist nesting depth for ${initialUrl}`)
			}

			const entries = parsePlaylist(playlistText, contentType, currentUrl)
			if (entries.length === 0) {
				throw new WavecordError('PLAYLIST_EMPTY', `No playable stream URLs found in playlist: ${currentUrl}`)
			}

			currentUrl = validateStreamUrl(entries[0], validateOpts).toString()
			playlistDepth += 1
			continue
		}

		// Live audio stream headers arrived: disarm the initial connection timeout
		// while keeping the AbortController so destroy() can terminate the socket.
		if (timeout) clearTimeout(timeout)

		if (!response.body) {
			return {
				mode: 'ffmpeg-url',
				url: currentUrl,
				isHls: stationIsHls
			}
		}

		const metaIntHeader = response.headers.get('icy-metaint')
		const parsedMetaInt = metaIntHeader ? Number.parseInt(metaIntHeader, 10) : 0
		const metaInt = Number.isInteger(parsedMetaInt) && parsedMetaInt > 0 ? parsedMetaInt : 0
		const stationName = response.headers.get('icy-name')?.trim() || undefined

		return {
			mode: 'piped',
			url: currentUrl,
			isHls: false,
			body: response.body as unknown as WebReadableStream<Uint8Array>,
			abortController: controller,
			metaInt,
			stationName
		}
	}
}

function defaultCreateTranscoder(args: string[]): Duplex {
	return new prism.FFmpeg({ args })
}

function defaultCreateResource(stream: Readable, station: Station, volume: number): AudioResource<Station> {
	const resource = createAudioResource<Station>(stream, {
		inputType: StreamType.Raw,
		metadata: station,
		inlineVolume: true
	})
	resource.volume?.setVolume(volume)
	return resource
}

/**
 * Opens a radio station stream, resolves redirects and `.pls`/`.m3u` playlists,
 * optionally strips live ICY metadata in-band, and transcodes to 48kHz stereo PCM
 * for `@discordjs/voice`.
 */
export async function openStationStream(
	station: Station,
	options: StreamOpenOptions
): Promise<ManagedAudioStream> {
	const resolved = await resolvePlayableStream(station.url, Boolean(station.hls), options)
	const createTranscoder = options.createTranscoder ?? defaultCreateTranscoder
	const createResource = options.createResource ?? defaultCreateResource

	let destroyed = false

	if (resolved.mode === 'ffmpeg-url') {
		const transcoder = createTranscoder([
			'-user_agent',
			options.userAgent,
			'-protocol_whitelist',
			'http,https,tcp,tls,crypto',
			'-reconnect',
			'1',
			'-reconnect_streamed',
			'1',
			'-reconnect_delay_max',
			'5',
			'-i',
			resolved.url,
			'-analyzeduration',
			'0',
			'-loglevel',
			'0',
			'-f',
			's16le',
			'-ar',
			'48000',
			'-ac',
			'2'
		])

		const destroy = (): void => {
			if (destroyed) return
			destroyed = true
			if (!transcoder.destroyed) {
				transcoder.once('error', () => {})
				transcoder.destroy()
			}
		}

		try {
			const resource = createResource(transcoder, station, options.volume)
			return {
				resource,
				resolvedUrl: resolved.url,
				isHls: resolved.isHls,
				destroy
			}
		} catch (error) {
			destroy()
			throw error
		}
	}

	// Piped mode: Node fetch ReadableStream -> (optional IcyDemuxer) -> FFmpeg stdin
	let transcoder: Duplex | null = null
	const sourceStream = Readable.fromWeb(resolved.body)
	const demuxer =
		options.enableMetadata && resolved.metaInt > 0
			? new IcyDemuxer({
					metaInt: resolved.metaInt,
					stationName: resolved.stationName,
					onMetadata: options.onMetadata
				})
			: null

	const cleanupUpstream = (): void => {
		if (destroyed) return
		destroyed = true

		resolved.abortController.abort()

		sourceStream.unpipe()
		if (!sourceStream.destroyed) {
			sourceStream.once('error', () => {})
			sourceStream.destroy()
		}

		if (demuxer) {
			demuxer.unpipe()
			if (!demuxer.destroyed) {
				demuxer.once('error', () => {})
				demuxer.destroy()
			}
		}
	}

	const destroy = (): void => {
		cleanupUpstream()
		if (transcoder && !transcoder.destroyed) {
			transcoder.once('error', () => {})
			transcoder.destroy()
		}
	}

	try {
		transcoder = createTranscoder([
			'-analyzeduration',
			'0',
			'-loglevel',
			'0',
			'-f',
			's16le',
			'-ar',
			'48000',
			'-ac',
			'2'
		])

		const activeTranscoder = transcoder
		const onUpstreamError = (error: Error): void => {
			if (destroyed) return
			cleanupUpstream()
			if (!activeTranscoder.destroyed) {
				activeTranscoder.destroy(error)
			}
		}

		sourceStream.on('error', onUpstreamError)
		if (demuxer) {
			demuxer.on('error', onUpstreamError)
			sourceStream.pipe(demuxer).pipe(activeTranscoder)
		} else {
			sourceStream.pipe(activeTranscoder)
		}

		// Ensure destroying the transcoder from @discordjs/voice also tears down the HTTP socket
		activeTranscoder.once('close', cleanupUpstream)

		const resource = createResource(activeTranscoder, station, options.volume)

		return {
			resource,
			resolvedUrl: resolved.url,
			isHls: false,
			destroy
		}
	} catch (error) {
		destroy()
		throw error
	}
}
