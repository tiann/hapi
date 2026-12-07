import { describe, expect, it } from 'vitest'
import {
    HERMES_DEFAULT_ACP_ARGS,
    HERMES_DEFAULT_ACP_COMMAND,
    resolveHermesAcpCommand
} from './hermesBackend'

describe('resolveHermesAcpCommand', () => {
    it('defaults to `hermes acp` when no overrides are set', () => {
        expect(resolveHermesAcpCommand({})).toEqual({
            command: HERMES_DEFAULT_ACP_COMMAND,
            args: HERMES_DEFAULT_ACP_ARGS
        })
    })

    it('uses bare args when HAPI_HERMES_ACP_COMMAND overrides the binary', () => {
        expect(resolveHermesAcpCommand({
            HAPI_HERMES_ACP_COMMAND: '/usr/local/bin/hermes-acp'
        })).toEqual({
            command: '/usr/local/bin/hermes-acp',
            args: []
        })
    })

    it('accepts explicit HAPI_HERMES_ACP_ARGS_JSON overrides', () => {
        expect(resolveHermesAcpCommand({
            HAPI_HERMES_ACP_COMMAND: 'python3',
            HAPI_HERMES_ACP_ARGS_JSON: '["-m","acp_adapter.entry"]'
        })).toEqual({
            command: 'python3',
            args: ['-m', 'acp_adapter.entry']
        })
    })

    it('rejects malformed HAPI_HERMES_ACP_ARGS_JSON', () => {
        expect(() => resolveHermesAcpCommand({
            HAPI_HERMES_ACP_ARGS_JSON: 'not-json'
        })).toThrow(/HAPI_HERMES_ACP_ARGS_JSON/)

        expect(() => resolveHermesAcpCommand({
            HAPI_HERMES_ACP_ARGS_JSON: '[1, 2]'
        })).toThrow(/HAPI_HERMES_ACP_ARGS_JSON/)
    })
})
