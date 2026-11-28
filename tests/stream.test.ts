import assert from 'node:assert/strict'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import type { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import type { AudioResource } from '@discordjs/voice'
import prism from 'prism-media'
import { WavecordError } from '../src/errors.js'
import { openStationStream } from '../src/stream.js'
import type { Station, StreamMetadata } from '../src/types.js'

function makeStation(url: string, overrides: Partial<Station> = {}): Station {
	return {
		id: 'test-station',
		name: 'Test Radio',
		url,
		rawUrl: url,
		codec: 'MP3',
		bitrate: 128,
		country: 'United Kingdom',
		countryCode: 'GB',
		language: 'english',
		tags: ['news'],
		favicon: undefined,
		votes: 10,
		...overrides
	}
}

function fakeResource(stream: Readable, station: Station, initialVolume: number): AudioResource<Station> {
	const volumeHolder = {
		volume: initialVolume,
		setVolume(v: number) {
			volumeHolder.volume = v
		}
	}
	return {
		playStream: stream,
		metadata: station,
		volume: volumeHolder
	} as unknown as AudioResource<Station>
}

function encodeIcyBlock(text: string): Buffer {
	const raw = Buffer.from(text, 'utf8')
	const paddedLen = Math.ceil(raw.length / 16) * 16
	const out = Buffer.alloc(1 + paddedLen, 0)
	out[0] = paddedLen / 16
	raw.copy(out, 1)
	return out
}

function buildSilentWav(durationMs = 100): Buffer {
	const sampleRate = 48000
	const channels = 2
	const bitsPerSample = 16
	const numSamples = Math.floor((sampleRate * durationMs) / 1000)
	const dataSize = numSamples * channels * (bitsPerSample / 8)
	const buf = Buffer.alloc(44 + dataSize, 0)

	buf.write('RIFF', 0)
	buf.writeUInt32LE(36 + dataSize, 4)
	buf.write('WAVE', 8)
	buf.write('fmt ', 12)
	buf.writeUInt32LE(16, 16)
	buf.writeUInt16LE(1, 20)
	buf.writeUInt16LE(channels, 22)
	buf.writeUInt32LE(sampleRate, 24)
	buf.writeUInt32LE((sampleRate * channels * bitsPerSample) / 8, 28)
	buf.writeUInt16LE((channels * bitsPerSample) / 8, 32)
	buf.writeUInt16LE(bitsPerSample, 34)
	buf.write('data', 36)
	buf.writeUInt32LE(dataSize, 40)
	return buf
}

function hasFfmpeg(): boolean {
	try {
		prism.FFmpeg.getInfo()
		return true
	} catch {
		return false
	}
}

describe('openStationStream', () => {
	let server: http.Server
	let baseUrl: string
	let lastStreamClosed = false
	const capturedHeaders: Record<string, http.IncomingHttpHeaders> = {}

	before(async () => {
		server = http.createServer((req, res) => {
			const path = req.url ?? '/'
			capturedHeaders[path] = req.headers

			if (path === '/redirect') {
				res.writeHead(302, { Location: '/icy' })
				res.end()
				return
			}

			if (path === '/loop-a') {
				res.writeHead(302, { Location: '/loop-b' })
				res.end()
				return
			}

			if (path === '/loop-b') {
				res.writeHead(302, { Location: '/loop-a' })
				res.end()
				return
			}

			if (path === '/playlist.pls') {
				res.writeHead(200, { 'Content-Type': 'audio/x-scpls' })
				res.end(`[playlist]\nFile1=${baseUrl}/icy\nNumberOfEntries=1\n`)
				return
			}

			if (path === '/playlist.m3u') {
				res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' })
				res.end('#EXTM3U\n#EXTINF:-1,Local Test\n/icy\n')
				return
			}

			if (path === '/empty.pls') {
				res.writeHead(200, { 'Content-Type': 'audio/x-scpls' })
				res.end('[playlist]\nNumberOfEntries=0\n')
				return
			}

			if (path === '/live.m3u8') {
				res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
				res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\nsegment0.ts\n')
				return
			}

			if (path === '/icy') {
				res.writeHead(200, {
					'Content-Type': 'audio/mpeg',
					'icy-metaint': '16',
					'icy-name': 'Test Public Radio'
				})
				const chunk1 = Buffer.from('AAAAAAAAAAAAAAAA')
				const chunk2 = Buffer.from('BBBBBBBBBBBBBBBB')
				res.write(Buffer.concat([chunk1, encodeIcyBlock("StreamTitle='World Desk - Hourly News';"), chunk2]))
				res.end()
				return
			}

			if (path === '/endless') {
				lastStreamClosed = false
				res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
				const interval = setInterval(() => {
					res.write(Buffer.alloc(32, 0x41))
				}, 20)
				req.on('close', () => {
					clearInterval(interval)
					lastStreamClosed = true
				})
				return
			}

			if (path === '/tone.wav') {
				res.writeHead(200, { 'Content-Type': 'audio/wav' })
				res.end(buildSilentWav(150))
				return
			}

			res.writeHead(404)
			res.end('Not found')
		})

		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', resolve)
		})
		const addr = server.address()
		assert.ok(addr && typeof addr === 'object')
		baseUrl = `http://127.0.0.1:${addr.port}`
	})

	after(async () => {
		server.closeAllConnections?.()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})

	it('follows redirects, sends ICY + User-Agent headers, and demuxes metadata in-band', async () => {
		const metadataEvents: StreamMetadata[] = []
		let transcoderArgs: string[] = []
		const receivedAudio: Buffer[] = []
		let passthrough!: PassThrough

		const stream = await openStationStream(makeStation(`${baseUrl}/redirect`), {
			volume: 0.75,
			userAgent: 'wavecord-test/1.2.0',
			requestTimeoutMs: 5000,
			enableMetadata: true,
			allowPrivateUrls: true,
			onMetadata: (meta) => metadataEvents.push(meta),
			createTranscoder: (args) => {
				transcoderArgs = args
				passthrough = new PassThrough()
				passthrough.on('data', (chunk: Buffer) => receivedAudio.push(chunk))
				return passthrough
			},
			createResource: fakeResource
		})

		await new Promise<void>((resolve) => passthrough.on('end', resolve))

		assert.equal(stream.resolvedUrl, `${baseUrl}/icy`)
		assert.equal(stream.isHls, false)
		assert.equal(transcoderArgs.includes('-i'), false)
		assert.equal(capturedHeaders['/icy']?.['icy-metadata'], '1')
		assert.equal(capturedHeaders['/icy']?.['user-agent'], 'wavecord-test/1.2.0')
		assert.equal(Buffer.concat(receivedAudio).toString('utf8'), 'AAAAAAAAAAAAAAAABBBBBBBBBBBBBBBB')
		assert.equal(metadataEvents.length, 1)
		assert.equal(metadataEvents[0].title, 'World Desk - Hourly News')
		assert.equal(metadataEvents[0].artist, 'World Desk')
		assert.equal(metadataEvents[0].track, 'Hourly News')
		assert.equal(metadataEvents[0].stationName, 'Test Public Radio')
		stream.destroy()
	})

	it('unwraps .pls and .m3u playlists to the underlying audio stream', async () => {
		for (const path of ['/playlist.pls', '/playlist.m3u']) {
			const stream = await openStationStream(makeStation(`${baseUrl}${path}`), {
				volume: 1,
				userAgent: 'wavecord-test',
				requestTimeoutMs: 5000,
				enableMetadata: true,
				allowPrivateUrls: true,
				createTranscoder: () => new PassThrough(),
				createResource: fakeResource
			})

			assert.equal(stream.resolvedUrl, `${baseUrl}/icy`)
			assert.equal(stream.isHls, false)
			stream.destroy()
		}
	})

	it('routes HLS .m3u8 streams directly to FFmpeg with protocol whitelist', async () => {
		let capturedArgs: string[] = []
		const stream = await openStationStream(makeStation(`${baseUrl}/live.m3u8`), {
			volume: 1,
			userAgent: 'wavecord-test/hls',
			requestTimeoutMs: 5000,
			enableMetadata: true,
			allowPrivateUrls: true,
			createTranscoder: (args) => {
				capturedArgs = args
				return new PassThrough()
			},
			createResource: fakeResource
		})

		assert.equal(stream.isHls, true)
		assert.equal(stream.resolvedUrl, `${baseUrl}/live.m3u8`)
		assert.ok(capturedArgs.includes('-protocol_whitelist'))
		assert.ok(capturedArgs.includes('http,https,tcp,tls,crypto'))
		assert.ok(capturedArgs.includes('-i'))
		assert.ok(capturedArgs.includes(`${baseUrl}/live.m3u8`))
		stream.destroy()
	})

	it('aborts the live upstream HTTP socket cleanly when destroy() is called', async () => {
		const stream = await openStationStream(makeStation(`${baseUrl}/endless`), {
			volume: 1,
			userAgent: 'wavecord-test',
			requestTimeoutMs: 5000,
			enableMetadata: false,
			allowPrivateUrls: true,
			createTranscoder: () => new PassThrough(),
			createResource: fakeResource
		})

		stream.destroy()

		for (let i = 0; i < 30 && !lastStreamClosed; i++) {
			await new Promise((r) => setTimeout(r, 25))
		}
		assert.equal(lastStreamClosed, true)
	})

	it('tears down upstream HTTP socket if resource creation throws', async () => {
		await assert.rejects(
			() =>
				openStationStream(makeStation(`${baseUrl}/endless`), {
					volume: 1,
					userAgent: 'wavecord-test',
					requestTimeoutMs: 5000,
					enableMetadata: false,
					allowPrivateUrls: true,
					createTranscoder: () => new PassThrough(),
					createResource: () => {
						throw new Error('simulated opus encoder missing')
					}
				}),
			/simulated opus encoder missing/
		)

		for (let i = 0; i < 30 && !lastStreamClosed; i++) {
			await new Promise((r) => setTimeout(r, 25))
		}
		assert.equal(lastStreamClosed, true)
	})

	it('falls back to FFmpeg URL mode when a legacy Shoutcast v1 server returns invalid HTTP status', async () => {
		let capturedArgs: string[] = []
		const stream = await openStationStream(makeStation('http://radio.example.com:8000/live'), {
			volume: 1,
			userAgent: 'wavecord-test',
			requestTimeoutMs: 5000,
			enableMetadata: true,
			allowPrivateUrls: false,
			fetchImpl: async () => {
				const cause = Object.assign(new Error('Expected HTTP/'), { code: 'HPE_INVALID_CONSTANT' })
				throw new TypeError('fetch failed', { cause })
			},
			createTranscoder: (args) => {
				capturedArgs = args
				return new PassThrough()
			},
			createResource: fakeResource
		})

		assert.ok(capturedArgs.includes('-i'))
		assert.ok(capturedArgs.includes('http://radio.example.com:8000/live'))
		stream.destroy()
	})

	it('rejects HTTP 404, empty playlists, and redirect loops with typed WavecordError', async () => {
		await assert.rejects(
			() =>
				openStationStream(makeStation(`${baseUrl}/missing`), {
					volume: 1,
					userAgent: 'wavecord-test',
					requestTimeoutMs: 5000,
					enableMetadata: true,
					allowPrivateUrls: true,
					createTranscoder: () => new PassThrough(),
					createResource: fakeResource
				}),
			(err: unknown) => err instanceof WavecordError && err.code === 'STREAM_UNREACHABLE'
		)

		await assert.rejects(
			() =>
				openStationStream(makeStation(`${baseUrl}/empty.pls`), {
					volume: 1,
					userAgent: 'wavecord-test',
					requestTimeoutMs: 5000,
					enableMetadata: true,
					allowPrivateUrls: true,
					createTranscoder: () => new PassThrough(),
					createResource: fakeResource
				}),
			(err: unknown) => err instanceof WavecordError && err.code === 'PLAYLIST_EMPTY'
		)

		await assert.rejects(
			() =>
				openStationStream(makeStation(`${baseUrl}/loop-a`), {
					volume: 1,
					userAgent: 'wavecord-test',
					requestTimeoutMs: 5000,
					enableMetadata: true,
					allowPrivateUrls: true,
					createTranscoder: () => new PassThrough(),
					createResource: fakeResource
				}),
			(err: unknown) => err instanceof WavecordError && err.code === 'STREAM_UNREACHABLE'
		)
	})

	it('transcodes a real HTTP WAV stream through prism.FFmpeg when FFmpeg is installed', async (t) => {
		if (!hasFfmpeg()) {
			t.skip('FFmpeg binary not installed on PATH')
			return
		}

		const stream = await openStationStream(makeStation(`${baseUrl}/tone.wav`), {
			volume: 0.5,
			userAgent: 'wavecord-test',
			requestTimeoutMs: 5000,
			enableMetadata: false,
			allowPrivateUrls: true,
			createResource: fakeResource
		})

		assert.equal(stream.resource.volume?.volume, 0.5)

		let totalBytes = 0
		await new Promise<void>((resolve, reject) => {
			stream.resource.playStream.on('data', (chunk: Buffer) => {
				totalBytes += chunk.length
			})
			stream.resource.playStream.once('end', resolve)
			stream.resource.playStream.once('error', reject)
		})

		assert.ok(totalBytes > 0, `Expected PCM bytes from FFmpeg, received ${totalBytes}`)
		stream.destroy()
	})
})
