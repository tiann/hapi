import { afterEach, describe, expect, it, vi } from 'vitest'

const axiosPostMock = vi.hoisted(() => vi.fn())
vi.mock('axios', () => ({
    default: {
        post: axiosPostMock,
        isAxiosError: (error: unknown) => Boolean((error as { isAxiosError?: boolean } | null)?.isAxiosError)
    }
}))
vi.mock('@/api/auth', () => ({ getAuthToken: () => 'cli-token' }))

import { ApiClient } from './api'

describe('prepareExitedSessionForLocalResume', () => {
    const request = { machineId: 'machine-1', exited: [{ pid: 4242, processStartMarker: 'generation' }] }
    const failure = (status: number) => Object.assign(new Error(`status ${status}`), { isAxiosError: true, response: { status } })

    afterEach(() => {
        axiosPostMock.mockReset()
    })

    it('tells the hub which processes are gone', async () => {
        axiosPostMock.mockResolvedValue({ data: { ok: true, revived: false } })
        const api = await ApiClient.create()
        await expect(api.prepareExitedSessionForLocalResume('session-1', request)).resolves.toBe(true)
        expect(axiosPostMock).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/cli/sessions/session-1/prepare-local-resume'), request, expect.anything())
    })

    it('says no if the session is active, and does not hide other failures', async () => {
        const api = await ApiClient.create()
        axiosPostMock.mockRejectedValueOnce(failure(409))
        await expect(api.prepareExitedSessionForLocalResume('session-1', request)).resolves.toBe(false)
        axiosPostMock.mockRejectedValueOnce(failure(500))
        await expect(api.prepareExitedSessionForLocalResume('session-1', request)).rejects.toThrow('status 500')
    })
})
