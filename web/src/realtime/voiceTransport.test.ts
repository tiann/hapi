import { describe, expect, it, vi } from 'vitest'
import {
    VOICE_JITTER_BUFFER_MS,
    VOICE_TURN_COMPLETE_WATCHDOG_MS,
    VOICE_WS_HANDSHAKE_TIMEOUT_MS,
    VOICE_WS_MAX_BUFFERED_BYTES,
    VOICE_WS_MAX_RECONNECT_ATTEMPTS,
    computePcmRms,
    createSilenceSuppressor,
    getVoiceReconnectDelayMs,
    hasLiveAudioTrack,
    resolveVoiceWsBaseUrl,
    shouldDropUplinkAudioFrame,
} from './voiceTransport'
import { GeminiAudioPlayer } from './gemini/audioPlayer'
import { arrayBufferToBase64, float32ToPcm16 } from './gemini/pcmUtils'

describe('voiceTransport weak-network guards', () => {
    it('exports expected timeout, watchdog, reconnect, jitter, and backpressure limits', () => {
        expect(VOICE_WS_HANDSHAKE_TIMEOUT_MS).toBe(10_000)
        expect(VOICE_WS_MAX_RECONNECT_ATTEMPTS).toBe(3)
        expect(VOICE_WS_MAX_BUFFERED_BYTES).toBe(64 * 1024)
        expect(VOICE_TURN_COMPLETE_WATCHDOG_MS).toBe(15_000)
        expect(VOICE_JITTER_BUFFER_MS).toBe(100)
        expect(getVoiceReconnectDelayMs(1)).toBe(1_000)
        expect(getVoiceReconnectDelayMs(2)).toBe(2_000)
        expect(getVoiceReconnectDelayMs(3)).toBe(4_000)
    })

    it('drops uplink audio frames when WS is not open or bufferedAmount >= 64 KiB', () => {
        expect(shouldDropUplinkAudioFrame(null)).toBe(true)
        expect(shouldDropUplinkAudioFrame({ readyState: WebSocket.CONNECTING, bufferedAmount: 0 })).toBe(true)
        expect(shouldDropUplinkAudioFrame({ readyState: WebSocket.OPEN, bufferedAmount: 64 * 1024 - 1 })).toBe(false)
        expect(shouldDropUplinkAudioFrame({ readyState: WebSocket.OPEN, bufferedAmount: 64 * 1024 })).toBe(true)
        expect(shouldDropUplinkAudioFrame({ readyState: WebSocket.OPEN, bufferedAmount: 128 * 1024 })).toBe(true)
    })

    it('suppresses continuous silence after hangover frames while passing speech immediately', () => {
        const speech = new Float32Array(128).fill(0.2)
        const silence = new Float32Array(128).fill(0.0005)
        expect(computePcmRms(speech)).toBeCloseTo(0.2, 4)
        expect(computePcmRms(silence)).toBeCloseTo(0.0005, 5)

        const gate = createSilenceSuppressor({ rmsThreshold: 0.008, hangoverFrames: 2 })
        expect(gate.shouldSend(speech)).toBe(true)
        // Hangover frames keep trailing speech / VAD end markers intact
        expect(gate.shouldSend(silence)).toBe(true)
        expect(gate.shouldSend(silence)).toBe(true)
        // Continuous silence frames are suppressed
        expect(gate.shouldSend(silence)).toBe(false)
        expect(gate.shouldSend(silence)).toBe(false)
        // New speech immediately opens the gate again
        expect(gate.shouldSend(speech)).toBe(true)
    })

    it('resolves omitted or relative WS URLs against window/override origin while preserving absolute URLs', () => {
        expect(resolveVoiceWsBaseUrl(null, '/api/voice/qwen-ws', 'https://hub.example.test'))
            .toBe('wss://hub.example.test/api/voice/qwen-ws')
        expect(resolveVoiceWsBaseUrl('/api/voice/qwen-ws', '/api/voice/qwen-ws', 'http://localhost:3006'))
            .toBe('ws://localhost:3006/api/voice/qwen-ws')
        expect(resolveVoiceWsBaseUrl('wss://voice.example.test/api/voice/gemini-ws?foo=1', '/api/voice/gemini-ws'))
            .toBe('wss://voice.example.test/api/voice/gemini-ws?foo=1')
    })

    it('detects whether a MediaStream has a live audio track for reuse across reconnects', () => {
        expect(hasLiveAudioTrack(null)).toBe(false)
        expect(hasLiveAudioTrack({
            getAudioTracks: () => [{ readyState: 'ended' }],
        } as unknown as MediaStream)).toBe(false)
        expect(hasLiveAudioTrack({
            getAudioTracks: () => [{ readyState: 'live' }],
        } as unknown as MediaStream)).toBe(true)
    })

    it('primes a 100ms jitter buffer on playback start/underrun and chains contiguous chunks', () => {
        const startedAt: number[] = []
        let currentTime = 1.0

        const fakeContext = {
            get currentTime() {
                return currentTime
            },
            state: 'running',
            destination: {},
            resume: vi.fn(),
            close: vi.fn(),
            createBuffer: (_channels: number, length: number, sampleRate: number) => ({
                duration: length / sampleRate,
                copyToChannel: vi.fn(),
            }),
            createBufferSource: () => ({
                buffer: null,
                onended: null,
                connect: vi.fn(),
                disconnect: vi.fn(),
                stop: vi.fn(),
                start: (when: number) => {
                    startedAt.push(when)
                },
            }),
        } as unknown as AudioContext

        const player = new GeminiAudioPlayer(fakeContext)
        const chunk = arrayBufferToBase64(float32ToPcm16(new Float32Array(2400).fill(0.1))) // 0.1s at 24kHz

        // First chunk starts with +100ms jitter cushion
        player.enqueue(chunk)
        expect(startedAt[0]).toBeCloseTo(1.1, 4)

        // Second contiguous chunk chains cleanly at 1.2s without extra delay
        currentTime = 1.05
        player.enqueue(chunk)
        expect(startedAt[1]).toBeCloseTo(1.2, 4)

        // After underrun (currentTime advances past lastEndTime), re-primes 100ms cushion
        currentTime = 2.0
        player.enqueue(chunk)
        expect(startedAt[2]).toBeCloseTo(2.1, 4)
    })
})
