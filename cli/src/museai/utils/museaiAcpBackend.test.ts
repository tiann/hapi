import { describe, expect, it, vi } from 'vitest'
import { AcpSdkBackend } from '@/agent/backends/acp'
import {
    createMuseaiBackend,
    museaiApprovalModeEnvOverlay,
    resolveMuseaiAcpCommand
} from './museaiAcpBackend'

vi.mock('@/agent/backends/acp', () => ({
    AcpSdkBackend: vi.fn(function MockAcpSdkBackend(this: { options: unknown }, options: unknown) {
        this.options = options
    })
}))

describe('resolveMuseaiAcpCommand', () => {
    it('defaults to museai-acp with empty args', () => {
        expect(resolveMuseaiAcpCommand({})).toEqual({
            command: 'museai-acp',
            args: []
        })
    })

    it('honors HAPI_MUSEAI_ACP_PATH and ARGS_JSON', () => {
        expect(resolveMuseaiAcpCommand({
            HAPI_MUSEAI_ACP_PATH: '/opt/museai-acp',
            HAPI_MUSEAI_ACP_ARGS_JSON: '["--mock"]'
        })).toEqual({
            command: '/opt/museai-acp',
            args: ['--mock']
        })
    })

    it('rejects malformed ARGS_JSON', () => {
        expect(() => resolveMuseaiAcpCommand({ HAPI_MUSEAI_ACP_ARGS_JSON: 'not json' }))
            .toThrow('HAPI_MUSEAI_ACP_ARGS_JSON must be a JSON array of strings')
        expect(() => resolveMuseaiAcpCommand({ HAPI_MUSEAI_ACP_ARGS_JSON: '["ok", 1]' }))
            .toThrow('HAPI_MUSEAI_ACP_ARGS_JSON must be a JSON array of strings')
    })
})

describe('museaiApprovalModeEnvOverlay', () => {
    it('pins ask + closed sandbox when unset', () => {
        expect(museaiApprovalModeEnvOverlay('default', {})).toEqual({
            MUSEAI_APPROVAL_MODE: 'ask',
            MUSEAI_ALLOW_OUTSIDE_CWD: 'false',
            MUSEAI_MODE: 'cloud_muse',
            MUSEAI_WARM_POOL_SIZE: '0'
        })
    })

    it('leaves operator-provided values authoritative', () => {
        expect(museaiApprovalModeEnvOverlay('yolo', {
            MUSEAI_APPROVAL_MODE: 'auto',
            MUSEAI_ALLOW_OUTSIDE_CWD: 'false',
            MUSEAI_MODE: 'local_coding'
        })).toEqual({
            MUSEAI_WARM_POOL_SIZE: '0'
        })
    })

    it('keeps an explicit local_coding mode', () => {
        expect(museaiApprovalModeEnvOverlay('default', {
            MUSEAI_MODE: 'local_coding'
        })).toEqual({
            MUSEAI_APPROVAL_MODE: 'ask',
            MUSEAI_ALLOW_OUTSIDE_CWD: 'false',
            MUSEAI_WARM_POOL_SIZE: '0'
        })
    })
})

describe('createMuseaiBackend spawn configuration', () => {
    it('builds an AcpSdkBackend with pinned safe env and cloud_muse default', () => {
        const backend = createMuseaiBackend({ PATH: '/usr/bin' }, { permissionMode: 'default' })
        expect(AcpSdkBackend).toHaveBeenCalled()
        const options = (backend as unknown as { options: {
            command: string
            args: string[]
            env: Record<string, string>
            flavor: string
        } }).options
        expect(options.command).toBe('museai-acp')
        expect(options.args).toEqual([])
        expect(options.flavor).toBe('museai')
        expect(options.env.MUSEAI_APPROVAL_MODE).toBe('ask')
        expect(options.env.MUSEAI_ALLOW_OUTSIDE_CWD).toBe('false')
        expect(options.env.MUSEAI_MODE).toBe('cloud_muse')
    })

    it('an explicit operatingMode wins over an ambient MUSEAI_MODE', () => {
        const backend = createMuseaiBackend(
            { PATH: '/usr/bin', MUSEAI_MODE: 'local_coding' },
            { permissionMode: 'default', operatingMode: 'cloud_muse' }
        )
        const options = (backend as unknown as { options: { env: Record<string, string> } }).options
        expect(options.env.MUSEAI_MODE).toBe('cloud_muse')
    })

    it('an explicit local_coding operatingMode wins over an ambient cloud_muse', () => {
        const backend = createMuseaiBackend(
            { PATH: '/usr/bin', MUSEAI_MODE: 'cloud_muse' },
            { permissionMode: 'default', operatingMode: 'local_coding' }
        )
        const options = (backend as unknown as { options: { env: Record<string, string> } }).options
        expect(options.env.MUSEAI_MODE).toBe('local_coding')
    })

    it('wires onSessionUpdate to forward CurrentModeUpdate pushes through onModeUpdate', () => {
        // museai-acp v0.2.1 pushes a current_mode_update session update after
        // a successful in-conversation /mode command — the only signal the
        // adapter's actual mode changed outside an HAPI-initiated RPC.
        const onModeUpdate = vi.fn()
        const backend = createMuseaiBackend({ PATH: '/usr/bin' }, { permissionMode: 'default', onModeUpdate })
        const options = (backend as unknown as {
            options: { onSessionUpdate?: (sessionId: string, update: unknown) => void }
        }).options

        options.onSessionUpdate!('ses-1', { sessionUpdate: 'current_mode_update', currentModeId: 'local_coding' })
        expect(onModeUpdate).toHaveBeenCalledWith('ses-1', 'local_coding')

        onModeUpdate.mockClear()
        options.onSessionUpdate!('ses-1', { sessionUpdate: 'agent_message_chunk', text: 'hi' })
        expect(onModeUpdate).not.toHaveBeenCalled()

        onModeUpdate.mockClear()
        options.onSessionUpdate!('ses-1', { sessionUpdate: 'current_mode_update', currentModeId: 123 })
        expect(onModeUpdate).not.toHaveBeenCalled()
    })

    it('omits onSessionUpdate entirely when no onModeUpdate is given', () => {
        const backend = createMuseaiBackend({ PATH: '/usr/bin' }, { permissionMode: 'default' })
        const options = (backend as unknown as { options: { onSessionUpdate?: unknown } }).options
        expect(options.onSessionUpdate).toBeUndefined()
    })
})
