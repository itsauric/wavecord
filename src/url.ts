import { isIP } from 'node:net'
import { WavecordError } from './errors.js'

export interface ValidateUrlOptions {
	allowPrivateUrls?: boolean
}

function isPrivateIpv4(ip: string): boolean {
	const parts = ip.split('.').map(Number)
	if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
		return true
	}

	const [a, b] = parts
	if (a === 0 || a === 10 || a === 127) return true
	if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
	if (a === 169 && b === 254) return true // Link-local & cloud metadata
	if (a === 172 && b >= 16 && b <= 31) return true
	if (a === 192 && b === 168) return true
	if (a >= 224) return true // Multicast & reserved
	return false
}

function isPrivateIpv6(rawIp: string): boolean {
	const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '')
	if (ip === '::' || ip === '::1') return true
	if (ip.startsWith('fc') || ip.startsWith('fd')) return true // Unique local fc00::/7
	if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
		return true // Link-local fe80::/10
	}
	if (ip.startsWith('::ffff:')) {
		const mapped = ip.slice('::ffff:'.length)
		if (isIP(mapped) === 4) return isPrivateIpv4(mapped)
		// Dotted hex form e.g. ::ffff:7f00:1
		const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped)
		if (hexMatch) {
			const hi = Number.parseInt(hexMatch[1], 16)
			const lo = Number.parseInt(hexMatch[2], 16)
			const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
			return isPrivateIpv4(v4)
		}
	}
	return false
}

export function isPrivateHostname(hostname: string): boolean {
	const cleaned = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
	if (!cleaned) return true
	if (cleaned === 'localhost' || cleaned.endsWith('.localhost') || cleaned.endsWith('.local')) {
		return true
	}

	const ipVersion = isIP(cleaned)
	if (ipVersion === 4) return isPrivateIpv4(cleaned)
	if (ipVersion === 6) return isPrivateIpv6(cleaned)

	// Guard against integer / octal / hex IPv4 tricks like 0x7f000001 or 2130706433
	if (/^(0x[0-9a-f]+|\d+)$/i.test(cleaned)) {
		return true
	}

	return false
}

/**
 * Validates that a stream URL uses HTTP(S), cannot inject FFmpeg CLI flags,
 * and does not target private/loopback addresses unless explicitly permitted.
 */
export function validateStreamUrl(rawUrl: string, options: ValidateUrlOptions = {}): URL {
	const trimmed = rawUrl.trim()
	if (!trimmed || trimmed.startsWith('-')) {
		throw new WavecordError('INVALID_STREAM_URL', `Invalid stream URL: ${rawUrl}`)
	}

	let parsed: URL
	try {
		parsed = new URL(trimmed)
	} catch (error) {
		throw new WavecordError('INVALID_STREAM_URL', `Malformed stream URL: ${rawUrl}`, { cause: error })
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new WavecordError(
			'INVALID_STREAM_URL',
			`Unsupported stream protocol "${parsed.protocol}". Only http: and https: are allowed.`
		)
	}

	if (parsed.username || parsed.password) {
		// Allow credentials only if the caller explicitly trusts private/local endpoints
		if (!options.allowPrivateUrls) {
			throw new WavecordError(
				'INVALID_STREAM_URL',
				'Embedded credentials in stream URLs are not allowed.'
			)
		}
	}

	if (!options.allowPrivateUrls && isPrivateHostname(parsed.hostname)) {
		throw new WavecordError(
			'INVALID_STREAM_URL',
			`Stream URL host "${parsed.hostname}" is a private or loopback address.`
		)
	}

	return parsed
}

const HLS_DIRECTIVE_RE = /#EXT-X-(?:VERSION|TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|ENDLIST|PLAYLIST-TYPE)/i

/**
 * Determines whether a response represents an HTTP Live Streaming (HLS) playlist
 * rather than a plain M3U station redirect list.
 */
export function isHlsPlaylist(content?: string, contentType?: string, url?: string): boolean {
	if (content && HLS_DIRECTIVE_RE.test(content)) {
		return true
	}

	const ct = (contentType ?? '').toLowerCase()
	if (ct.includes('application/vnd.apple.mpegurl')) {
		// Could still be plain M3U if body was inspected and lacked EXT-X directives
		if (content !== undefined) return HLS_DIRECTIVE_RE.test(content)
		return true
	}

	if (url) {
		try {
			const pathname = new URL(url).pathname.toLowerCase()
			if (pathname.endsWith('.m3u8')) {
				if (content !== undefined) return HLS_DIRECTIVE_RE.test(content)
				return true
			}
		} catch {
			// Ignore malformed URL here
		}
	}

	return false
}

/**
 * Checks whether a content type or URL path looks like a PLS or M3U playlist file.
 */
export function isPlaylistCandidate(contentType?: string, url?: string): boolean {
	const ct = (contentType ?? '').toLowerCase()
	if (
		ct.includes('audio/x-scpls') ||
		ct.includes('application/pls+xml') ||
		ct.includes('audio/mpegurl') ||
		ct.includes('audio/x-mpegurl') ||
		ct.includes('application/x-mpegurl') ||
		ct.includes('application/vnd.apple.mpegurl')
	) {
		return true
	}

	if (url) {
		try {
			const pathname = new URL(url).pathname.toLowerCase()
			if (pathname.endsWith('.pls') || pathname.endsWith('.m3u') || pathname.endsWith('.m3u8')) {
				return true
			}
		} catch {
			// Ignore malformed URL here
		}
	}

	return false
}

/**
 * Extracts stream URLs from a `.pls` or `.m3u` playlist body.
 */
export function parsePlaylist(content: string, contentType?: string, baseUrl?: string): string[] {
	const ct = (contentType ?? '').toLowerCase()
	const trimmed = content.trim()
	if (!trimmed) return []

	const isPls = ct.includes('scpls') || ct.includes('pls') || /^\[playlist\]/im.test(trimmed)

	const rawUrls: string[] = []

	if (isPls) {
		const entries: Array<{ index: number; url: string }> = []
		for (const line of trimmed.split(/\r?\n/)) {
			const match = /^File(\d+)\s*=\s*(.+)$/i.exec(line.trim())
			if (match) {
				entries.push({
					index: Number.parseInt(match[1], 10),
					url: match[2].trim()
				})
			}
		}
		entries.sort((a, b) => a.index - b.index)
		for (const entry of entries) {
			if (entry.url) rawUrls.push(entry.url)
		}
	} else {
		for (const line of trimmed.split(/\r?\n/)) {
			const clean = line.trim()
			if (!clean || clean.startsWith('#')) continue
			rawUrls.push(clean)
		}
	}

	const resolved: string[] = []
	for (const candidate of rawUrls) {
		try {
			const url = baseUrl ? new URL(candidate, baseUrl) : new URL(candidate)
			if (url.protocol === 'http:' || url.protocol === 'https:') {
				resolved.push(url.toString())
			}
		} catch {
			// Skip unparseable lines in malformed playlists
		}
	}

	return resolved
}
