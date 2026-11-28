import { Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import type { StreamMetadata } from './types.js'

/**
 * Parses a raw ICY metadata payload such as:
 * `StreamTitle='BBC World Service - Newshour';StreamUrl='';`
 */
export function parseIcyMetadata(rawBuffer: Buffer, stationName?: string): StreamMetadata | null {
	const text = rawBuffer.toString('utf8').replace(/\0+$/g, '').trim()
	if (!text) return null

	const match = /StreamTitle='(.*?)';/s.exec(text) ?? /StreamTitle='([^']*)'/s.exec(text)
	if (!match) return null

	const raw = match[1].trim()
	if (!raw) return null

	const metadata: StreamMetadata = {
		raw,
		title: raw,
		receivedAt: new Date()
	}

	if (stationName) {
		metadata.stationName = stationName
	}

	const separatorIndex = raw.indexOf(' - ')
	if (separatorIndex > 0 && separatorIndex < raw.length - 3) {
		const artist = raw.slice(0, separatorIndex).trim()
		const track = raw.slice(separatorIndex + 3).trim()
		if (artist && track) {
			metadata.artist = artist
			metadata.track = track
		}
	}

	return metadata
}

export interface IcyDemuxerOptions {
	/** Byte interval between metadata blocks (from the `icy-metaint` HTTP header) */
	metaInt: number
	/** Optional station name from the `icy-name` HTTP header */
	stationName?: string
	/** Callback invoked whenever the broadcast StreamTitle changes */
	onMetadata?: (metadata: StreamMetadata) => void
}

type DemuxState = 'audio' | 'length' | 'data'

/**
 * Byte-accurate ICY metadata demultiplexer.
 * Strips interleaved Shoutcast/Icecast metadata frames from a live audio stream
 * and forwards pure audio bytes downstream without opening a second connection.
 */
export class IcyDemuxer extends Transform {
	private readonly metaInt: number
	private readonly stationName?: string
	private readonly onMetadata?: (metadata: StreamMetadata) => void

	private state: DemuxState = 'audio'
	private bytesUntilMeta: number
	private metaBytesRemaining = 0
	private metaChunks: Buffer[] = []
	private lastRawTitle: string | null = null

	public constructor(options: IcyDemuxerOptions) {
		super()
		if (!Number.isInteger(options.metaInt) || options.metaInt <= 0) {
			throw new RangeError(`metaInt must be a positive integer, received ${options.metaInt}`)
		}
		this.metaInt = options.metaInt
		this.bytesUntilMeta = options.metaInt
		this.stationName = options.stationName
		this.onMetadata = options.onMetadata
	}

	public override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
		let offset = 0

		while (offset < chunk.length) {
			if (this.state === 'audio') {
				const take = Math.min(this.bytesUntilMeta, chunk.length - offset)
				this.push(chunk.subarray(offset, offset + take))
				offset += take
				this.bytesUntilMeta -= take

				if (this.bytesUntilMeta === 0) {
					this.state = 'length'
				}
			} else if (this.state === 'length') {
				const lengthByte = chunk[offset]
				offset += 1
				const metaLength = lengthByte * 16

				if (metaLength === 0) {
					this.bytesUntilMeta = this.metaInt
					this.state = 'audio'
				} else {
					this.metaBytesRemaining = metaLength
					this.metaChunks = []
					this.state = 'data'
				}
			} else {
				const take = Math.min(this.metaBytesRemaining, chunk.length - offset)
				this.metaChunks.push(chunk.subarray(offset, offset + take))
				offset += take
				this.metaBytesRemaining -= take

				if (this.metaBytesRemaining === 0) {
					const payload =
						this.metaChunks.length === 1 ? this.metaChunks[0] : Buffer.concat(this.metaChunks)
					this.metaChunks = []
					this.handleMetadataBlock(payload)
					this.bytesUntilMeta = this.metaInt
					this.state = 'audio'
				}
			}
		}

		callback()
	}

	private handleMetadataBlock(payload: Buffer): void {
		const parsed = parseIcyMetadata(payload, this.stationName)
		if (!parsed) return
		if (parsed.raw === this.lastRawTitle) return

		this.lastRawTitle = parsed.raw
		this.onMetadata?.(parsed)
		this.emit('metadata', parsed)
	}
}
