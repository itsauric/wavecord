import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WavecordError } from '../src/errors.js'
import { isHlsPlaylist, isPlaylistCandidate, isPrivateHostname, parsePlaylist, validateStreamUrl } from '../src/url.js'

describe('validateStreamUrl', () => {
	it('accepts valid public http and https URLs', () => {
		const a = validateStreamUrl('https://stream.live.vc.bbcmedia.co.uk/bbc_world_service')
		assert.equal(a.protocol, 'https:')
		assert.equal(a.hostname, 'stream.live.vc.bbcmedia.co.uk')

		const b = validateStreamUrl('http://radio.example.com:8000/live.mp3')
		assert.equal(b.protocol, 'http:')
		assert.equal(b.port, '8000')
	})

	it('rejects empty strings, malformed URLs, and FFmpeg flag injection', () => {
		for (const bad of ['', '   ', '-f rawvideo', '-i /etc/passwd', 'not a url']) {
			assert.throws(
				() => validateStreamUrl(bad),
				(err: unknown) => err instanceof WavecordError && err.code === 'INVALID_STREAM_URL'
			)
		}
	})

	it('rejects non-http(s) protocols', () => {
		for (const bad of [
			'file:///etc/passwd',
			'pipe:0',
			'concat:http://a|http://b',
			'ftp://example.com/stream.mp3',
			'data:audio/mpeg;base64,AAAA'
		]) {
			assert.throws(
				() => validateStreamUrl(bad, { allowPrivateUrls: true }),
				(err: unknown) => err instanceof WavecordError && err.code === 'INVALID_STREAM_URL'
			)
		}
	})

	it('blocks private, loopback, metadata, and integer-encoded hosts by default', () => {
		const blocked = [
			'http://localhost:8000/stream',
			'http://sub.localhost/stream',
			'http://127.0.0.1:8000/stream',
			'http://10.0.0.5/stream',
			'http://172.16.5.4/stream',
			'http://192.168.1.10/stream',
			'http://169.254.169.254/latest/meta-data/',
			'http://[::1]:8000/stream',
			'http://[::ffff:127.0.0.1]/stream',
			'http://[::ffff:7f00:1]/stream',
			'http://[fe80::1]/stream',
			'http://[fd00::1]/stream',
			'http://2130706433/stream',
			'http://0x7f000001/stream',
			'http://user:pass@radio.example.com/stream'
		]

		for (const url of blocked) {
			assert.throws(
				() => validateStreamUrl(url),
				(err: unknown) => err instanceof WavecordError && err.code === 'INVALID_STREAM_URL',
				`Expected ${url} to be blocked`
			)
		}
	})

	it('permits loopback and private addresses when allowPrivateUrls is true', () => {
		const url = validateStreamUrl('http://127.0.0.1:8080/live.mp3', { allowPrivateUrls: true })
		assert.equal(url.hostname, '127.0.0.1')
		assert.equal(isPrivateHostname('8.8.8.8'), false)
	})
})

describe('playlist parsing and HLS detection', () => {
	it('parses PLS playlists sorted by file index', () => {
		const pls = [
			'[playlist]',
			'NumberOfEntries=2',
			'File2=https://backup.example.com/radio.mp3',
			'Title2=Backup',
			'File1=https://primary.example.com/radio.mp3',
			'Title1=Primary'
		].join('\r\n')

		const urls = parsePlaylist(pls, 'audio/x-scpls')
		assert.deepEqual(urls, [
			'https://primary.example.com/radio.mp3',
			'https://backup.example.com/radio.mp3'
		])
	})

	it('parses plain M3U playlists and resolves relative URLs', () => {
		const m3u = [
			'#EXTM3U',
			'#EXTINF:-1,World News Radio',
			'/streams/news.aac',
			'https://mirror.example.com/news.mp3'
		].join('\n')

		const urls = parsePlaylist(m3u, 'audio/x-mpegurl', 'https://radio.example.com/playlist.m3u')
		assert.deepEqual(urls, [
			'https://radio.example.com/streams/news.aac',
			'https://mirror.example.com/news.mp3'
		])
	})

	it('distinguishes HLS playlists from plain M3U redirect lists', () => {
		const hls = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\nseg0.ts\n'
		const plainM3u = '#EXTM3U\n#EXTINF:-1,Station\nhttps://radio.example.com/live.mp3\n'

		assert.equal(isHlsPlaylist(hls, 'application/vnd.apple.mpegurl', 'https://example.com/live.m3u8'), true)
		assert.equal(isHlsPlaylist(plainM3u, 'audio/x-mpegurl', 'https://example.com/live.m3u'), false)
		assert.equal(isPlaylistCandidate('audio/x-scpls', 'https://example.com/listen'), true)
		assert.equal(isPlaylistCandidate('audio/mpeg', 'https://example.com/live.mp3'), false)
	})
})
