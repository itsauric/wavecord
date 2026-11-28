import { WavecordError } from './errors.js'
import type { SearchOptions, SearchOrder, Station, TopStationsOptions } from './types.js'

const DISCOVERY_URL = 'https://all.api.radio-browser.info/json/servers'
const FALLBACK_MIRRORS = [
	'https://de1.api.radio-browser.info',
	'https://fi1.api.radio-browser.info',
	'https://at1.api.radio-browser.info'
]
const DEFAULT_MIRROR_TTL_MS = 30 * 60 * 1000
const MAX_FAILOVER_ATTEMPTS = 3

interface RawStation {
	stationuuid?: string
	name?: string
	url?: string
	url_resolved?: string
	homepage?: string
	favicon?: string
	tags?: string
	country?: string
	countrycode?: string
	state?: string
	language?: string
	votes?: number
	codec?: string
	bitrate?: number
	hls?: number | boolean
	clickcount?: number
}

interface RawServerEntry {
	name?: string
}

export interface DirectoryAdapter {
	search(query: string | SearchOptions, defaultLimit?: number): Promise<Station[]>
	getById(id: string): Promise<Station | null>
	getTop(options?: TopStationsOptions): Promise<Station[]>
	reportClick(stationId: string): Promise<void>
}

export interface RadioBrowserDirectoryOptions {
	userAgent: string
	requestTimeoutMs: number
	apiMirrors?: string[]
	mirrorTtlMs?: number
	fetchImpl?: typeof fetch
}

function mapOrder(order: SearchOrder): string {
	switch (order) {
		case 'clicks':
			return 'clickcount'
		case 'clickTrend':
			return 'clicktrend'
		default:
			return order
	}
}

function shuffle<T>(items: T[]): T[] {
	const copy = [...items]
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1))
		const tmp = copy[i]
		copy[i] = copy[j]
		copy[j] = tmp
	}
	return copy
}

function normaliseStation(raw: RawStation): Station {
	const rawUrl = (raw.url ?? '').trim()
	const resolvedUrl = (raw.url_resolved ?? '').trim() || rawUrl

	const languages = (raw.language ?? '')
		.split(',')
		.map((part) => part.trim())
		.filter(Boolean)

	const tags = Array.from(
		new Set(
			(raw.tags ?? '')
				.split(',')
				.map((tag) => tag.trim().toLowerCase())
				.filter(Boolean)
		)
	)

	const favicon = (raw.favicon ?? '').trim() || undefined
	const homepage = (raw.homepage ?? '').trim() || undefined
	const state = (raw.state ?? '').trim() || undefined

	return {
		id: raw.stationuuid ?? '',
		name: (raw.name ?? '').trim(),
		url: resolvedUrl,
		rawUrl,
		codec: (raw.codec ?? '').trim(),
		bitrate: typeof raw.bitrate === 'number' && Number.isFinite(raw.bitrate) ? raw.bitrate : 0,
		country: (raw.country ?? '').trim(),
		countryCode: (raw.countrycode ?? '').trim(),
		language: languages[0] ?? '',
		tags,
		favicon,
		votes: typeof raw.votes === 'number' && Number.isFinite(raw.votes) ? raw.votes : 0,
		...(homepage !== undefined ? { homepage } : {}),
		...(state !== undefined ? { state } : {}),
		hls: Boolean(raw.hls),
		...(typeof raw.clickcount === 'number' && Number.isFinite(raw.clickcount)
			? { clickCount: raw.clickcount }
			: {})
	}
}

function deduplicateStations(stations: Station[]): Station[] {
	const seen = new Set<string>()
	const unique: Station[] = []

	for (const station of stations) {
		const key = `${station.name.toLowerCase()}|${station.url.toLowerCase()}`
		if (seen.has(key)) continue
		seen.add(key)
		unique.push(station)
	}

	return unique
}

/**
 * Zero-dependency Radio Browser API directory with mirror discovery,
 * automatic failover across mirrors, request timeouts, and clean normalisation.
 */
export class RadioBrowserDirectory implements DirectoryAdapter {
	private readonly userAgent: string
	private readonly requestTimeoutMs: number
	private readonly explicitMirrors?: string[]
	private readonly mirrorTtlMs: number
	private readonly fetchImpl: typeof fetch

	private mirrors: string[] = []
	private mirrorIndex = 0
	private mirrorsFetchedAt = 0

	public constructor(options: RadioBrowserDirectoryOptions) {
		this.userAgent = options.userAgent
		this.requestTimeoutMs = options.requestTimeoutMs
		this.explicitMirrors = options.apiMirrors?.map((m) => m.replace(/\/+$/, '')).filter(Boolean)
		this.mirrorTtlMs = options.mirrorTtlMs ?? DEFAULT_MIRROR_TTL_MS
		this.fetchImpl = options.fetchImpl ?? fetch
	}

	public async search(query: string | SearchOptions, defaultLimit = 5): Promise<Station[]> {
		const params = new URLSearchParams()
		let removeDuplicates = true

		if (typeof query === 'string') {
			const trimmed = query.trim()
			if (trimmed) params.set('name', trimmed)
			params.set('limit', String(defaultLimit))
			params.set('hidebroken', 'true')
		} else {
			if (query.name !== undefined && query.name.trim()) params.set('name', query.name.trim())
			if (query.country !== undefined && query.country.trim()) params.set('country', query.country.trim())
			if (query.countryCode !== undefined && query.countryCode.trim()) {
				params.set('countrycode', query.countryCode.trim().toUpperCase())
			}
			if (query.language !== undefined && query.language.trim()) {
				params.set('language', query.language.trim())
			}
			if (query.tag !== undefined && query.tag.trim()) params.set('tag', query.tag.trim())
			if (query.tags !== undefined && query.tags.length > 0) {
				const cleanedTags = query.tags.map((t) => t.trim()).filter(Boolean)
				if (cleanedTags.length > 0) {
					params.set('tagList', cleanedTags.join(','))
				}
			}
			if (query.codec !== undefined && query.codec.trim()) params.set('codec', query.codec.trim())
			if (query.bitrateMin !== undefined) params.set('bitratemin', String(query.bitrateMin))
			if (query.bitrateMax !== undefined) params.set('bitratemax', String(query.bitrateMax))
			if (query.order !== undefined) params.set('order', mapOrder(query.order))
			if (query.reverse !== undefined) params.set('reverse', String(query.reverse))
			if (query.offset !== undefined) params.set('offset', String(query.offset))
			params.set('limit', String(query.limit ?? defaultLimit))
			params.set('hidebroken', String(query.hideBroken ?? true))
			removeDuplicates = query.removeDuplicates ?? true
		}

		const raw = await this.requestJson<RawStation[]>(`/json/stations/search?${params.toString()}`)
		return this.processStations(raw, removeDuplicates)
	}

	public async getById(id: string): Promise<Station | null> {
		const trimmed = id.trim()
		if (!trimmed) return null

		const params = new URLSearchParams({ uuids: trimmed })
		const raw = await this.requestJson<RawStation[]>(`/json/stations/byuuid?${params.toString()}`)
		const stations = this.processStations(raw, false)
		return stations[0] ?? null
	}

	public async getTop(options: TopStationsOptions = {}): Promise<Station[]> {
		const by = options.by ?? 'votes'
		const endpoint = by === 'clicks' ? 'topclick' : by === 'recent' ? 'lastclick' : 'topvote'
		const params = new URLSearchParams()
		params.set('limit', String(options.limit ?? 10))
		if (options.offset !== undefined) params.set('offset', String(options.offset))
		params.set('hidebroken', String(options.hideBroken ?? true))

		const raw = await this.requestJson<RawStation[]>(`/json/stations/${endpoint}?${params.toString()}`)
		return this.processStations(raw, true)
	}

	public async reportClick(stationId: string): Promise<void> {
		const trimmed = stationId.trim()
		if (!trimmed || trimmed.startsWith('url:')) return

		try {
			await this.requestJson<unknown>(`/json/url/${encodeURIComponent(trimmed)}`)
		} catch {
			// Click reporting is best-effort and must never interrupt playback
		}
	}

	private processStations(rawList: RawStation[], removeDuplicates: boolean): Station[] {
		if (!Array.isArray(rawList)) return []
		const valid = rawList
			.filter((entry) => Boolean(entry && (entry.url_resolved?.trim() || entry.url?.trim())))
			.map(normaliseStation)

		return removeDuplicates ? deduplicateStations(valid) : valid
	}

	private async resolveMirrors(): Promise<string[]> {
		if (this.explicitMirrors && this.explicitMirrors.length > 0) {
			return this.explicitMirrors
		}

		const now = Date.now()
		if (this.mirrors.length > 0 && now - this.mirrorsFetchedAt < this.mirrorTtlMs) {
			return this.mirrors
		}

		try {
			const response = await this.fetchWithTimeout(DISCOVERY_URL)
			if (response.ok) {
				const data = (await response.json()) as RawServerEntry[]
				if (Array.isArray(data)) {
					const discovered = Array.from(
						new Set(
							data
								.map((entry) => entry.name?.trim())
								.filter((name): name is string => Boolean(name && !name.includes('/')))
								.map((name) => `https://${name}`)
						)
					)
					if (discovered.length > 0) {
						this.mirrors = shuffle(discovered)
						this.mirrorIndex = 0
						this.mirrorsFetchedAt = now
						return this.mirrors
					}
				}
			}
		} catch {
			// Fall back to curated mirror pool below
		}

		this.mirrors = shuffle(FALLBACK_MIRRORS)
		this.mirrorIndex = 0
		this.mirrorsFetchedAt = now
		return this.mirrors
	}

	private async requestJson<T>(path: string): Promise<T> {
		const mirrors = await this.resolveMirrors()
		const maxAttempts = Math.min(mirrors.length, MAX_FAILOVER_ATTEMPTS)
		let lastError: unknown

		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			const index = (this.mirrorIndex + attempt) % mirrors.length
			const baseUrl = mirrors[index]

			try {
				const response = await this.fetchWithTimeout(`${baseUrl}${path}`)

				if (!response.ok) {
					const statusError = new WavecordError(
						'DIRECTORY_ERROR',
						`Radio Browser mirror ${baseUrl} responded with HTTP ${response.status}`
					)
					// Fail fast on non-rate-limit 4xx client errors
					if (response.status >= 400 && response.status < 500 && response.status !== 429) {
						throw statusError
					}
					lastError = statusError
					continue
				}

				const payload = (await response.json()) as T
				// Stick with the healthy mirror for subsequent calls
				this.mirrorIndex = index
				return payload
			} catch (error) {
				if (error instanceof WavecordError && error.code === 'DIRECTORY_ERROR') {
					// Re-throw immediate 4xx client errors (except 429) without hammering other mirrors
					const isClientStatus = /HTTP 4(?!29)\d\d/.test(error.message)
					if (isClientStatus) throw error
				}
				lastError = error
			}
		}

		// Rotate starting mirror for the next call
		this.mirrorIndex = (this.mirrorIndex + 1) % mirrors.length

		if (lastError instanceof WavecordError) {
			throw lastError
		}
		throw new WavecordError(
			'DIRECTORY_ERROR',
			`Failed to query Radio Browser after ${maxAttempts} mirror attempt(s).`,
			{ cause: lastError }
		)
	}

	private async fetchWithTimeout(url: string): Promise<Response> {
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)

		try {
			return await this.fetchImpl(url, {
				method: 'GET',
				redirect: 'follow',
				signal: controller.signal,
				headers: {
					Accept: 'application/json',
					'User-Agent': this.userAgent
				}
			})
		} finally {
			clearTimeout(timer)
		}
	}
}
