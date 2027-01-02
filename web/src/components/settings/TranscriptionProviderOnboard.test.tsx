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
        voiceBackends: { elevenlabs: none, geminiLive: none, qwenRealtime: none, grokVoice: none },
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

    function setup(next: TranscriptionCredentialStatus) {
        const update = vi.fn(async () => next)
        const api = {
            fetchTranscriptionCredentials: vi.fn(async () => next),
            updateTranscriptionCredentials: update,
        } as unknown as ApiClient
        render(
            <I18nProvider>
                <TranscriptionProviderOnboard api={api} mode="dictation" onConfigured={() => {}} />
            </I18nProvider>
        )
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'openai-compatible' } })
        return update
    }

    function fresh(): TranscriptionCredentialStatus {
        const base = status()
        return {
            ...base,
            openaiCompatible: { ...base.openaiCompatible, configured: false, source: 'none', baseUrl: null, model: null },
        }
    }

    async function clickSave() {
        const save = screen.getByRole('button', { name: 'Save on hub' }) as HTMLButtonElement
        await waitFor(() => expect(save.disabled).toBe(false))
        fireEvent.click(save)
    }

    it('names the missing model and does not report success when only a base URL is entered', async () => {
        const update = setup(fresh())
        const baseUrl = screen.getByPlaceholderText('http://127.0.0.1:8000/v1') as HTMLInputElement
        await waitFor(() => expect(baseUrl.disabled).toBe(false))
        fireEvent.change(baseUrl, { target: { value: 'http://127.0.0.1:8000/v1' } })
        await clickSave()
        expect(await screen.findByText('Local endpoint is incomplete. Missing: Model.')).toBeTruthy()
        expect(screen.queryByText('Saved. Provider list updated.')).toBeNull()
        expect(update).not.toHaveBeenCalled()
    })

    it('rejects a scheme-less base URL inline and does not call the hub', async () => {
        const update = setup(fresh())
        const baseUrl = screen.getByPlaceholderText('http://127.0.0.1:8000/v1') as HTMLInputElement
        await waitFor(() => expect(baseUrl.disabled).toBe(false))
        fireEvent.change(baseUrl, { target: { value: '127.0.0.1:8000/v1' } })
        fireEvent.change(screen.getByPlaceholderText('whisper-large-v3'), { target: { value: 'whisper-large-v3' } })
        await clickSave()
        expect(await screen.findByText('Base URL must be an absolute http:// or https:// address without a query string or fragment.')).toBeTruthy()
        expect(screen.queryByText('Saved. Provider list updated.')).toBeNull()
        expect(update).not.toHaveBeenCalled()
    })

    it.each([
        ['a query string', 'https://stt.example.com/v1?version=1'],
        ['a fragment', 'https://stt.example.com/v1#frag'],
        ['a bare trailing ?', 'https://stt.example.com/v1?'],
        ['a bare trailing #', 'https://stt.example.com/v1#'],
    ])('rejects a base URL with %s inline and does not call the hub', async (_name, value) => {
        const update = setup(fresh())
        const baseUrl = screen.getByPlaceholderText('http://127.0.0.1:8000/v1') as HTMLInputElement
        await waitFor(() => expect(baseUrl.disabled).toBe(false))
        fireEvent.change(baseUrl, { target: { value } })
        fireEvent.change(screen.getByPlaceholderText('whisper-large-v3'), { target: { value: 'whisper-large-v3' } })
        await clickSave()
        expect(await screen.findByText('Base URL must be an absolute http:// or https:// address without a query string or fragment.')).toBeTruthy()
        expect(screen.queryByText('Saved. Provider list updated.')).toBeNull()
        expect(update).not.toHaveBeenCalled()
    })

    it('accepts https base URLs and an empty API key', async () => {
        const update = setup(fresh())
        const baseUrl = screen.getByPlaceholderText('http://127.0.0.1:8000/v1') as HTMLInputElement
        await waitFor(() => expect(baseUrl.disabled).toBe(false))
        fireEvent.change(baseUrl, { target: { value: 'https://stt.example.com/v1' } })
        fireEvent.change(screen.getByPlaceholderText('whisper-large-v3'), { target: { value: 'whisper-large-v3' } })
        await clickSave()
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    })

    it('names both fields when the endpoint is empty', async () => {
        const update = setup(fresh())
        await clickSave()
        expect(await screen.findByText('Local endpoint is incomplete. Missing: Base URL, Model.')).toBeTruthy()
        expect(update).not.toHaveBeenCalled()
    })

    it('counts env-managed values and keeps the API key optional', async () => {
        const base = status()
        const next: TranscriptionCredentialStatus = {
            ...base,
            openaiCompatible: { ...base.openaiCompatible, source: 'env', baseUrlEditable: false, modelEditable: false },
        }
        const update = setup(next)
        await clickSave()
        await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
        expect(await screen.findByText('Saved. Provider list updated.')).toBeTruthy()
    })
})
