import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient, MaskedCredentialStatus, TranscriptionCredentialStatus } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { TranscriptionProviderOnboard } from './TranscriptionProviderOnboard'

const none: MaskedCredentialStatus = { configured: false, source: 'none', hint: null, editable: true }

function status(): TranscriptionCredentialStatus {
    return {
        openai: none,
        elevenlabs: none,
        deepgram: none,
        groq: none,
        openaiCompatible: {
            configured: true,
            source: 'settings',
            baseUrl: 'http://127.0.0.1:8000/v1',
            model: 'whisper-large-v3',
            baseUrlEditable: true,
            modelEditable: true,
            apiKey: none,
        },
        voiceBackends: { elevenlabs: none, geminiLive: none, qwenRealtime: none },
    }
}

afterEach(() => {
    cleanup()
})

describe('TranscriptionProviderOnboard', () => {
    it('keeps the local endpoint visible but locked until the first credential request settles', async () => {
        let resolveStatus: (value: TranscriptionCredentialStatus) => void = () => {}
        const api = {
            fetchTranscriptionCredentials: vi.fn(() => new Promise<TranscriptionCredentialStatus>((resolve) => {
                resolveStatus = resolve
            })),
            updateTranscriptionCredentials: vi.fn(),
        } as unknown as ApiClient

        render(
            <I18nProvider>
                <TranscriptionProviderOnboard api={api} mode="dictation" onConfigured={() => {}} />
            </I18nProvider>
        )

        const select = screen.getByRole('combobox') as HTMLSelectElement
        expect(Array.from(select.options).map((option) => option.value)).toContain('openai-compatible')
        fireEvent.change(select, { target: { value: 'openai-compatible' } })

        const baseUrl = screen.getByPlaceholderText('http://127.0.0.1:8000/v1') as HTMLInputElement
        const model = screen.getByPlaceholderText('whisper-large-v3') as HTMLInputElement
        const save = screen.getByRole('button', { name: 'Save on hub' }) as HTMLButtonElement
        expect(baseUrl.disabled).toBe(true)
        expect(model.disabled).toBe(true)
        expect(save.disabled).toBe(true)

        resolveStatus(status())
        await waitFor(() => expect(baseUrl.disabled).toBe(false))
        expect(model.disabled).toBe(false)
        expect(save.disabled).toBe(false)
        expect(baseUrl.value).toBe('http://127.0.0.1:8000/v1')
        expect(model.value).toBe('whisper-large-v3')
    })
})
