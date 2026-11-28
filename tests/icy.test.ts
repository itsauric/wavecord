import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { IcyDemuxer, parseIcyMetadata } from '../src/icy.js'
import type { StreamMetadata } from '../src/types.js'

function encodeMetaBlock(text: string): Buffer {
	const raw = Buffer.from(text, 'utf8')
	const paddedLen = Math.ceil(raw.length / 16) * 16
	const lengthByte = paddedLen / 16
	const block = Buffer.alloc(1 + paddedLen, 0)
	block[0] = lengthByte
	raw.copy(block, 1)
	return block
}

describe('parseIcyMetadata', () => {
	it('parses standard Artist - Track StreamTitle payloads', () => {
		const buf = Buffer.from("StreamTitle='BBC World Service - Newshour';StreamUrl='';\0\0\0", 'utf8')
		const parsed = parseIcyMetadata(buf, 'BBC World Service')

		assert.ok(parsed)
		assert.equal(parsed.raw, 'BBC World Service - Newshour')
		assert.equal(parsed.title, 'BBC World Service - Newshour')
		assert.equal(parsed.artist, 'BBC World Service')
		assert.equal(parsed.track, 'Newshour')
		assert.equal(parsed.stationName, 'BBC World Service')
		assert.ok(parsed.receivedAt instanceof Date)
	})

	it('handles apostrophes inside StreamTitle and single-part titles', () => {
		const buf = Buffer.from("StreamTitle='Today's Global Bulletin';\0\0", 'utf8')
		const parsed = parseIcyMetadata(buf)

		assert.ok(parsed)
		assert.equal(parsed.title, "Today's Global Bulletin")
		assert.equal(parsed.artist, undefined)
		assert.equal(parsed.track, undefined)
	})

	it('returns null for empty or non-StreamTitle blocks', () => {
		assert.equal(parseIcyMetadata(Buffer.from("StreamTitle='';\0\0")), null)
		assert.equal(parseIcyMetadata(Buffer.alloc(16, 0)), null)
		assert.equal(parseIcyMetadata(Buffer.from("StreamUrl='https://example.com';")), null)
	})
})

describe('IcyDemuxer', () => {
	it('strips interleaved metadata accurately regardless of chunk boundaries', async () => {
		const metaInt = 16
		const audio1 = Buffer.from('0123456789abcdef', 'utf8')
		const audio2 = Buffer.from('ghijklmnopqrstuv', 'utf8')
		const audio3 = Buffer.from('wxyz0123456789AB', 'utf8')
		const audio4 = Buffer.from('CDEF', 'utf8')

		const wire = Buffer.concat([
			audio1,
			encodeMetaBlock("StreamTitle='Desk A - Morning Brief';"),
			audio2,
			Buffer.from([0]), // empty metadata frame
			audio3,
			encodeMetaBlock("StreamTitle='Desk A - Morning Brief';"), // duplicate -> should dedupe
			audio1,
			encodeMetaBlock("StreamTitle='Desk B - Science Hour';"),
			audio4
		])

		const expectedAudio = Buffer.concat([audio1, audio2, audio3, audio1, audio4])

		for (const step of [1, 3, 7, 16, 50, wire.length]) {
			const events: StreamMetadata[] = []
			const outChunks: Buffer[] = []

			const demuxer = new IcyDemuxer({
				metaInt,
				stationName: 'World Talk FM',
				onMetadata: (meta) => events.push(meta)
			})

			demuxer.on('data', (chunk: Buffer) => outChunks.push(chunk))

			await new Promise<void>((resolve, reject) => {
				demuxer.on('end', resolve)
				demuxer.on('error', reject)

				for (let i = 0; i < wire.length; i += step) {
					demuxer.write(wire.subarray(i, i + step))
				}
				demuxer.end()
			})

			assert.equal(
				Buffer.concat(outChunks).toString('utf8'),
				expectedAudio.toString('utf8'),
				`Audio mismatch for chunk step ${step}`
			)
			assert.equal(events.length, 2, `Expected 2 deduplicated metadata events for step ${step}`)
			assert.equal(events[0].title, 'Desk A - Morning Brief')
			assert.equal(events[0].artist, 'Desk A')
			assert.equal(events[0].track, 'Morning Brief')
			assert.equal(events[0].stationName, 'World Talk FM')
			assert.equal(events[1].title, 'Desk B - Science Hour')
		}
	})

	it('throws RangeError for non-positive or non-integer metaInt', () => {
		assert.throws(() => new IcyDemuxer({ metaInt: 0 }), RangeError)
		assert.throws(() => new IcyDemuxer({ metaInt: -10 }), RangeError)
		assert.throws(() => new IcyDemuxer({ metaInt: 12.5 }), RangeError)
	})
})
