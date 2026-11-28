export type WavecordErrorCode =
	| 'STATION_NOT_FOUND'
	| 'INVALID_STREAM_URL'
	| 'STREAM_UNREACHABLE'
	| 'PLAYLIST_EMPTY'
	| 'CONNECTION_FAILED'
	| 'RECONNECT_EXHAUSTED'
	| 'DIRECTORY_ERROR'
	| 'INVALID_VOLUME'

export class WavecordError extends Error {
	public readonly code: WavecordErrorCode

	public constructor(code: WavecordErrorCode, message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = 'WavecordError'
		this.code = code
	}
}
