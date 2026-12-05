import { afterEach, describe, expect, test, vi } from 'vitest'
import { AcpStdioTransport } from '@/agent/backends/acp/AcpStdioTransport'
import { resolveGrokRuntime } from '@/agent/grokCliRuntime'
import {
    _resetGrokModelsCacheForTests,
    buildGrokModelsArgs,
    listGrokModelsForCwd,
    parseGrokInitializeModels,
    parseGrokModelsOutput
} from './grokModels'

vi.mock('@/agent/backends/acp/AcpStdioTransport', () => ({
    AcpStdioTransport: { create: vi.fn() }
}))
vi.mock('@/agent/grokCliRuntime', () => ({ resolveGrokRuntime: vi.fn() }))

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')

afterEach(() => {
    _resetGrokModelsCacheForTests()
    vi.resetAllMocks()
    if (originalPlatformDescriptor) {
        Object.defineProperty(process, 'platform', originalPlatformDescriptor)
    }
})

describe('Grok model discovery', () => {
    test('runs the official model listing command in the selected cwd', () => {
        expect(buildGrokModelsArgs('/home/user/project')).toEqual([
            '--cwd', '/home/user/project', 'models'
        ])
    })

    test('rejects shell metacharacters in a Windows discovery cwd', () => {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

        expect(() => buildGrokModelsArgs('C:\\repo&whoami')).toThrow('Invalid cwd')
    })

    test('parses available and default models from Grok Build output', () => {
        expect(parseGrokModelsOutput(`
You are logged in with grok.com.

Default model: grok-4.5

Available models:
  * grok-4.5 (default)
  * custom-fast
`)).toEqual({
            availableModels: [
                { modelId: 'grok-4.5' },
                { modelId: 'custom-fast' }
            ],
            currentModelId: 'grok-4.5'
        })
    })

    test('parses model names and per-model efforts from ACP initialize metadata', () => {
        expect(parseGrokInitializeModels({
            _meta: {
                availableCommands: [{ name: 'auto' }],
                modelState: {
                    currentModelId: 'grok-4.5',
                    availableModels: [{
                        modelId: 'grok-4.5',
                        name: 'Grok 4.5',
                        _meta: {
                            reasoningEfforts: [
                                { value: 'high', label: 'High Effort', default: true },
                                { value: 'low', label: 'Low Effort', default: false }
                            ]
                        }
                    }]
                }
            }
        })).toEqual({
            currentModelId: 'grok-4.5',
            autoPermissionModeSupported: true,
            availableModels: [{
                modelId: 'grok-4.5',
                name: 'Grok 4.5',
                reasoningEfforts: [
                    { value: 'high', name: 'High Effort', isDefault: true },
                    { value: 'low', name: 'Low Effort', isDefault: false }
                ]
            }]
        })
    })

    test('probes the resolved runtime in the requested cwd and keeps unified discovery separate', async () => {
        const cwd = '/home/user/project'
        const runtime = vi.mocked(resolveGrokRuntime)
        const transport = vi.mocked(AcpStdioTransport.create)
        runtime.mockResolvedValueOnce({ command: 'grok', kind: 'legacy' })
            .mockResolvedValue({ command: 'agent', kind: 'unified' })
        const discovered = (modelId: string) => ({
            onNotification: vi.fn(),
            sendRequest: vi.fn().mockResolvedValue({
                _meta: {
                    availableCommands: [{ name: 'auto' }],
                    modelState: { currentModelId: modelId, availableModels: [{ modelId }] }
                }
            }),
            close: vi.fn().mockResolvedValue(undefined)
        }) as unknown as AcpStdioTransport
        transport.mockResolvedValueOnce(discovered('legacy-model'))
            .mockResolvedValueOnce(discovered('unified-model'))

        await expect(listGrokModelsForCwd(cwd)).resolves.toMatchObject({
            currentModelId: 'legacy-model',
            autoPermissionModeSupported: true
        })
        await expect(listGrokModelsForCwd(cwd)).resolves.toMatchObject({
            currentModelId: 'unified-model',
            autoPermissionModeSupported: false
        })
        await expect(listGrokModelsForCwd(cwd)).resolves.toMatchObject({
            currentModelId: 'unified-model'
        })
        expect(transport).toHaveBeenCalledTimes(2)
        expect(transport).toHaveBeenNthCalledWith(1, expect.objectContaining({
            command: 'grok',
            args: ['--cwd', cwd, 'agent', '--reasoning-effort', 'low', 'stdio']
        }))
        expect(transport).toHaveBeenNthCalledWith(2, expect.objectContaining({
            command: 'agent',
            args: ['acp'],
            cwd
        }))
    })
})
