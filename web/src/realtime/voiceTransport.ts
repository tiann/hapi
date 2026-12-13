export const VOICE_WS_HANDSHAKE_TIMEOUT_MS = 10_000
export const VOICE_WS_MAX_RECONNECT_ATTEMPTS = 3
export const VOICE_WS_RECONNECT_BASE_DELAY_MS = 1_000
export const VOICE_WS_MAX_BUFFERED_BYTES = 64 * 1024
export const VOICE_TURN_COMPLETE_WATCHDOG_MS = 15_000
export const VOICE_JITTER_BUFFER_MS = 100
export const VOICE_SILENCE_RMS_THRESHOLD = 0.008
export const VOICE_SILENCE_HANGOVER_FRAMES = 2

export function getVoiceReconnectDelayMs(attempt: number): number {
    const normalized = Math.max(1, Math.floor(attempt))
    return VOICE_WS_RECONNECT_BASE_DELAY_MS * (2 ** (normalized - 1))
}

export function shouldDropUplinkAudioFrame(
    ws: Pick<WebSocket, 'readyState' | 'bufferedAmount'> | null,
    maxBufferedBytes: number = VOICE_WS_MAX_BUFFERED_BYTES
): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        return true
    }
    return ws.bufferedAmount >= maxBufferedBytes
}

export function computePcmRms(samples: Float32Array): number {
    if (samples.length === 0) return 0
    let sumSq = 0
    for (let i = 0; i < samples.length; i++) {
        const sample = samples[i]
        sumSq += sample * sample
    }
    return Math.sqrt(sumSq / samples.length)
}

export interface SilenceSuppressor {
    shouldSend(samples: Float32Array): boolean
    reset(): void
}

/**
 * Lightweight RMS silence gate with short trailing hangover frames so word
 * endings and server-side VAD end-of-speech triggers are preserved while
 * continuous silence frames are skipped.
 */
export function createSilenceSuppressor(options?: {
    rmsThreshold?: number
    hangoverFrames?: number
}): SilenceSuppressor {
    const threshold = options?.rmsThreshold ?? VOICE_SILENCE_RMS_THRESHOLD
    const hangoverFrames = Math.max(0, Math.floor(options?.hangoverFrames ?? VOICE_SILENCE_HANGOVER_FRAMES))
    let consecutiveSilentFrames = 0

    return {
        shouldSend(samples: Float32Array): boolean {
            const rms = computePcmRms(samples)
            if (rms >= threshold) {
                consecutiveSilentFrames = 0
                return true
            }
            consecutiveSilentFrames += 1
            return consecutiveSilentFrames <= hangoverFrames
        },
        reset(): void {
            consecutiveSilentFrames = 0
        },
    }
}

export function httpOriginToWsOrigin(origin: string | null | undefined): string | null {
    if (!origin) return null
    try {
        const parsed = new URL(origin)
        if (parsed.protocol === 'https:') return `wss://${parsed.host}`
        if (parsed.protocol === 'http:') return `ws://${parsed.host}`
        if (parsed.protocol === 'wss:' || parsed.protocol === 'ws:') return `${parsed.protocol}//${parsed.host}`
        return null
    } catch {
        return null
    }
}

function getWindowWsOrigin(): string {
    if (typeof window === 'undefined' || !window.location?.origin) {
        return 'ws://localhost'
    }
    return httpOriginToWsOrigin(window.location.origin) ?? 'ws://localhost'
}

/**
 * Resolve the WebSocket base URL for Hub-proxied realtime voice sessions,
 * falling back to `window.location.origin` when the server URL is omitted
 * or relative.
 */
export function resolveVoiceWsBaseUrl(
    serverWsUrl: string | null | undefined,
    defaultPath: string,
    originOverride?: string | null
): string {
    const fallbackWsOrigin = httpOriginToWsOrigin(originOverride) ?? getWindowWsOrigin()

    if (!serverWsUrl) {
        return `${fallbackWsOrigin}${defaultPath}`
    }

    if (serverWsUrl.startsWith('/')) {
        return `${fallbackWsOrigin}${serverWsUrl}`
    }

    return serverWsUrl
}

export function hasLiveAudioTrack(stream: MediaStream | null | undefined): boolean {
    if (!stream) return false
    return stream.getAudioTracks().some((track) => track.readyState === 'live')
}
