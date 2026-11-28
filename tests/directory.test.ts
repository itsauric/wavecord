import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RadioBrowserDirectory } from '../src/directory.js'
import { WavecordError } from '../src/errors.js'

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	})
}

const SAMPLE_RAW_STATION = {
	stationuuid: '11111111-1111-1111-1111-111111111111',
	name: '  BBC World Service  ',
	url: 'http://raw.example.com/world.pls',
	url_resolved: 'https://stream.example.com/world.mp3',
	homepage: 'https://www.bbc.co.uk/worldserviceradio',
	favicon: 'https://example.com/icon.png',
	tags: 'news, documentary, international, news, talk radio',
	country: 'United Kingdom',
	countrycode: 'GB',
	state: 'London',
	language: 'english, british english',
	votes: 4200,
	codec: 'MP3',
	bitrate: 128,
	hls: 0,
	clickcount: 980
}

describe('RadioBrowserDirectory', () => {
	it('serialises SearchOptions without undefined params and preserves full tags', async () => {
		const requestedUrls: string[] = []
		const requestedHeaders: Headers[] = []

		const directory = new RadioBrowserDirectory({
			userAgent: 'wavecord-test/1.2.0',
			requestTimeoutMs: 5000,
			apiMirrors: ['https://mirror-a.example.test'],
			fetchImpl: async (input, init) => {
				requestedUrls.push(String(input))
				requestedHeaders.push(new Headers(init?.headers))
				return jsonResponse([SAMPLE_RAW_STATION, SAMPLE_RAW_STATION, { stationuuid: 'broken', name: 'No URL' }])
			}
		})

		const stations = await directory.search({
			name: 'BBC',
			countryCode: 'gb',
			tags: ['news', 'documentary'],
			bitrateMin: 128,
			order: 'clicks',
			reverse: true,
			limit: 10
		})

		assert.equal(requestedUrls.length, 1)
		const url = new URL(requestedUrls[0])
		assert.equal(url.pathname, '/json/stations/search')
		assert.equal(url.searchParams.get('name'), 'BBC')
		assert.equal(url.searchParams.get('countrycode'), 'GB')
		assert.equal(url.searchParams.get('tagList'), 'news,documentary')
		assert.equal(url.searchParams.get('bitratemin'), '128')
		assert.equal(url.searchParams.get('order'), 'clickcount')
		assert.equal(url.searchParams.get('reverse'), 'true')
		assert.equal(url.searchParams.get('limit'), '10')
		assert.equal(url.searchParams.get('hidebroken'), 'true')
		// Crucial regression check: omitted fields must never appear as "undefined"
		assert.equal(url.searchParams.has('country'), false)
		assert.equal(url.searchParams.has('language'), false)
		assert.equal(url.searchParams.has('codec'), false)
		assert.equal(url.searchParams.has('bitratemax'), false)
		assert.equal(requestedHeaders[0].get('user-agent'), 'wavecord-test/1.2.0')

		// Deduplicated & broken station filtered out
		assert.equal(stations.length, 1)
		const [station] = stations
		assert.equal(station.id, SAMPLE_RAW_STATION.stationuuid)
		assert.equal(station.name, 'BBC World Service')
		assert.equal(station.url, 'https://stream.example.com/world.mp3')
		assert.equal(station.rawUrl, 'http://raw.example.com/world.pls')
		assert.equal(station.language, 'english')
		// Long tags (>=10 chars) must be preserved
		assert.deepEqual(station.tags, ['news', 'documentary', 'international', 'talk radio'])
		assert.equal(station.homepage, 'https://www.bbc.co.uk/worldserviceradio')
		assert.equal(station.clickCount, 980)
		assert.equal(station.hls, false)
	})

	it('fails over across mirrors on 5xx, 429, or network errors and sticks to healthy mirror', async () => {
		const calls: string[] = []

		const directory = new RadioBrowserDirectory({
			userAgent: 'wavecord-test/1.2.0',
			requestTimeoutMs: 5000,
			apiMirrors: ['https://down.example.test', 'https://rate-limited.example.test', 'https://healthy.example.test'],
			fetchImpl: async (input) => {
				const url = String(input)
				calls.push(url)
				if (url.startsWith('https://down.example.test')) {
					throw new TypeError('connect ECONNREFUSED')
				}
				if (url.startsWith('https://rate-limited.example.test')) {
					return new Response('Too Many Requests', { status: 429 })
				}
				return jsonResponse([SAMPLE_RAW_STATION])
			}
		})

		const first = await directory.search('BBC')
		assert.equal(first.length, 1)
		assert.equal(calls.length, 3)

		// Second request should go directly to the healthy mirror without hitting down mirrors again
		const second = await directory.getById(SAMPLE_RAW_STATION.stationuuid)
		assert.ok(second)
		assert.equal(second.id, SAMPLE_RAW_STATION.stationuuid)
		assert.equal(calls.length, 4)
		assert.ok(calls[3].startsWith('https://healthy.example.test/json/stations/byuuid'))
	})

	it('fails fast on HTTP 400 client errors without retrying other mirrors', async () => {
		let attempts = 0
		const directory = new RadioBrowserDirectory({
			userAgent: 'wavecord-test/1.2.0',
			requestTimeoutMs: 5000,
			apiMirrors: ['https://m1.example.test', 'https://m2.example.test'],
			fetchImpl: async () => {
				attempts += 1
				return new Response('Bad Request', { status: 400 })
			}
		})

		await assert.rejects(
			() => directory.search('test'),
			(err: unknown) => err instanceof WavecordError && err.code === 'DIRECTORY_ERROR'
		)
		assert.equal(attempts, 1)
	})

	it('queries top stations endpoints and swallows click reporting errors', async () => {
		const paths: string[] = []
		const directory = new RadioBrowserDirectory({
			userAgent: 'wavecord-test/1.2.0',
			requestTimeoutMs: 5000,
			apiMirrors: ['https://m1.example.test'],
			fetchImpl: async (input) => {
				const url = new URL(String(input))
				paths.push(`${url.pathname}${url.search}`)
				if (url.pathname.startsWith('/json/url/')) {
					throw new Error('offline')
				}
				return jsonResponse([SAMPLE_RAW_STATION])
			}
		})

		await directory.getTop({ by: 'votes', limit: 3 })
		await directory.getTop({ by: 'clicks', limit: 4, offset: 2 })
		await directory.getTop({ by: 'recent', limit: 5 })
		await directory.reportClick('11111111-1111-1111-1111-111111111111')
		await directory.reportClick('url:https://custom.example.com/stream.mp3')

		assert.deepEqual(paths, [
			'/json/stations/topvote?limit=3&hidebroken=true',
			'/json/stations/topclick?limit=4&offset=2&hidebroken=true',
			'/json/stations/lastclick?limit=5&hidebroken=true',
			'/json/url/11111111-1111-1111-1111-111111111111'
		])
	})

	it('falls back to built-in mirrors when server discovery fails', async () => {
		const seenHosts: string[] = []
		const directory = new RadioBrowserDirectory({
			userAgent: 'wavecord-test/1.2.0',
			requestTimeoutMs: 5000,
			fetchImpl: async (input) => {
				const url = new URL(String(input))
				seenHosts.push(url.hostname)
				if (url.hostname === 'all.api.radio-browser.info') {
					throw new Error('DNS failed')
				}
				return jsonResponse([SAMPLE_RAW_STATION])
			}
		})

		const stations = await directory.search('BBC')
		assert.equal(stations.length, 1)
		assert.equal(seenHosts[0], 'all.api.radio-browser.info')
		assert.match(seenHosts[1], /^(de1|fi1|at1)\.api\.radio-browser\.info$/)
	})
})
