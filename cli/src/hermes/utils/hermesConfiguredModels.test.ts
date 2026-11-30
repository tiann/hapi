import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    formatHermesCustomModelId,
    normalizeHermesCurrentModelId,
    normalizeHermesCustomProvider,
    resolveHermesConfigModels
} from './hermesConfiguredModels'

const tempDirs: string[] = []

function writeTempConfig(content: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-cfg-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'config.yaml')
    writeFileSync(filePath, content, 'utf8')
    return filePath
}

describe('resolveHermesConfigModels', () => {
    afterEach(() => {
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true })
        }
    })

    it('uses normalized custom:<provider>:<model> for every named provider including the configured default', () => {
        const filePath = writeTempConfig(`
model:
  provider: DashScope
  default: qwen-plus
providers:
  DashScope:
    models:
      - qwen-plus
      - gemini/gemini-3.5-flash-lite
  magpie-anthropic:
    models:
      - qwen-plus
      - agy-wsl/claude-opus-5-5-high
`)
        const models = resolveHermesConfigModels(filePath, 'custom:qwen-plus')
        expect(models).toEqual([
            {
                modelId: 'custom:dashscope:qwen-plus',
                name: 'qwen-plus',
                description: 'Provider: DashScope'
            },
            {
                modelId: 'custom:dashscope:gemini/gemini-3.5-flash-lite',
                name: 'gemini/gemini-3.5-flash-lite',
                description: 'Provider: DashScope'
            },
            {
                modelId: 'custom:magpie-anthropic:qwen-plus',
                name: 'qwen-plus',
                description: 'Provider: magpie-anthropic'
            },
            {
                modelId: 'custom:magpie-anthropic:agy-wsl/claude-opus-5-5-high',
                name: 'agy-wsl/claude-opus-5-5-high',
                description: 'Provider: magpie-anthropic'
            }
        ])
        expect(normalizeHermesCurrentModelId('custom:qwen-plus', models!, filePath)).toBe('custom:dashscope:qwen-plus')
    })

    it('normalizes provider keys containing spaces to Hermes hyphenated slugs without duplicating ACP entries', () => {
        expect(normalizeHermesCustomProvider('  Local Lab  ')).toBe('local-lab')
        expect(normalizeHermesCustomProvider('custom:Local Lab')).toBe('local-lab')
        expect(formatHermesCustomModelId('Local Lab', 'qwen-plus')).toBe('custom:local-lab:qwen-plus')

        const filePath = writeTempConfig(`
model:
  provider: Local Lab
  default: qwen-plus
providers:
  Local Lab:
    models:
      - qwen-plus
      - llama-3.3
  Remote Bench:
    models:
      - deepseek-r1
`)
        const modelsWithAcp = resolveHermesConfigModels(filePath, 'custom:qwen-plus', [
            { modelId: 'custom:local-lab:qwen-plus', name: 'Qwen Plus', description: 'Provider: Local Lab • current' },
            { modelId: 'custom:qwen-plus', name: 'qwen-plus' },
            { modelId: 'custom:remote-bench:deepseek-r1', name: 'DeepSeek R1', description: 'Provider: Remote Bench' }
        ])
        expect(modelsWithAcp).toEqual([
            {
                modelId: 'custom:local-lab:qwen-plus',
                name: 'Qwen Plus',
                description: 'Provider: Local Lab • current'
            },
            {
                modelId: 'custom:local-lab:llama-3.3',
                name: 'llama-3.3',
                description: 'Provider: Local Lab'
            },
            {
                modelId: 'custom:remote-bench:deepseek-r1',
                name: 'DeepSeek R1',
                description: 'Provider: Remote Bench'
            }
        ])
        expect(normalizeHermesCurrentModelId('custom:qwen-plus', modelsWithAcp!, filePath)).toBe('custom:local-lab:qwen-plus')

        // Also synthesizes the valid hyphenated ID when ACP lacks catalog rows.
        const synthesizedOnly = resolveHermesConfigModels(filePath, 'custom:qwen-plus', [])
        expect(synthesizedOnly?.map((m) => m.modelId)).toEqual([
            'custom:local-lab:qwen-plus',
            'custom:local-lab:llama-3.3',
            'custom:remote-bench:deepseek-r1'
        ])
    })

    it('matches model.provider persisted as custom:<slug> against human-readable provider keys', () => {
        const filePath = writeTempConfig(`
model:
  provider: custom:local-lab
  default: unlisted-default
providers:
  Local Lab:
    models:
      - qwen-plus
`)
        const models = resolveHermesConfigModels(filePath, 'custom:unlisted-default', [])
        expect(models).toEqual([
            {
                modelId: 'custom:local-lab:unlisted-default',
                name: 'unlisted-default',
                description: 'Provider: Local Lab • current'
            },
            {
                modelId: 'custom:local-lab:qwen-plus',
                name: 'qwen-plus',
                description: 'Provider: Local Lab'
            }
        ])
        expect(normalizeHermesCurrentModelId('custom:unlisted-default', [], filePath)).toBe('custom:local-lab:unlisted-default')
    })

    it('uses generic custom:<model> only when the provider itself is generic custom', () => {
        const filePath = writeTempConfig(`
model:
  provider: custom
providers:
  custom:
    models:
      - local-qwen
  backup:
    models:
      - local-qwen
`)
        const models = resolveHermesConfigModels(filePath, 'custom:local-qwen')
        expect(models).toEqual([
            {
                modelId: 'custom:local-qwen',
                name: 'local-qwen',
                description: 'Provider: custom'
            },
            {
                modelId: 'custom:backup:local-qwen',
                name: 'local-qwen',
                description: 'Provider: backup'
            }
        ])
    })

    it('preserves ACP-advertised model IDs when available and avoids duplicating bare custom:<model>', () => {
        const filePath = writeTempConfig(`
model:
  provider: magpie
providers:
  magpie:
    models:
      - qwen-plus
  backup:
    models:
      - qwen-plus
`)
        const models = resolveHermesConfigModels(filePath, 'custom:qwen-plus', [
            { modelId: 'custom:qwen-plus', name: 'qwen-plus' },
            { modelId: 'custom:backup:qwen-plus', name: 'Backup Qwen', description: 'ACP backup' },
            { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'claude-sonnet-4' }
        ])
        expect(models).toEqual([
            {
                modelId: 'custom:magpie:qwen-plus',
                name: 'qwen-plus',
                description: 'Provider: magpie'
            },
            {
                modelId: 'custom:backup:qwen-plus',
                name: 'Backup Qwen',
                description: 'ACP backup'
            },
            {
                modelId: 'openrouter:anthropic/claude-sonnet-4',
                name: 'claude-sonnet-4'
            }
        ])
    })

    it('returns null for built-in providers not defined under providers', () => {
        const filePath = writeTempConfig(`
model:
  provider: openrouter
`)
        expect(resolveHermesConfigModels(filePath, 'openrouter:anthropic/claude-sonnet-4')).toBeNull()
    })

    it('excludes disabled providers (enabled: false) from synthesized catalog rows', () => {
        const filePath = writeTempConfig(`
model:
  provider: magpie
providers:
  magpie:
    enabled: true
    models:
      qwen-plus: {}
      __discovered_model_catalog__: true
      __explicit_model_allowlist__: false
  disabled-secondary:
    enabled: false
    models:
      - unavailable-model
  quoted-disabled-secondary:
    enabled: "false"
    models:
      - quoted-unavailable-model
  active-secondary:
    models:
      - deepseek-v3
custom_providers:
  - name: Disabled Legacy
    base_url: http://127.0.0.1:9000/v1
    enabled: false
    models:
      - legacy-disabled-model
`)
        const models = resolveHermesConfigModels(filePath, 'custom:qwen-plus')
        expect(models).toEqual([
            {
                modelId: 'custom:magpie:qwen-plus',
                name: 'qwen-plus',
                description: 'Provider: magpie'
            },
            {
                modelId: 'custom:active-secondary:deepseek-v3',
                name: 'deepseek-v3',
                description: 'Provider: active-secondary'
            }
        ])
    })

    it('preserves ACP IDs for legacy custom_providers and ACP-advertised named providers when machine default points elsewhere', () => {
        const filePath = writeTempConfig(`
model:
  provider: magpie
  default: magpie-default
providers:
  magpie:
    models:
      - magpie-default
custom_providers:
  - name: Local Lab
    base_url: http://127.0.0.1:8080/v1
    model: qwen-plus
`)
        const acpModels = [
            { modelId: 'custom:local-lab:qwen-plus', name: 'qwen-plus', description: 'Provider: Local Lab • current' },
            { modelId: 'custom:auth-pool:llama-3.3', name: 'llama-3.3', description: 'Provider: auth-pool' }
        ]
        const resolved = resolveHermesConfigModels(filePath, 'custom:local-lab:qwen-plus', acpModels)
        expect(resolved?.map((m) => m.modelId)).toEqual([
            'custom:magpie:magpie-default',
            'custom:local-lab:qwen-plus',
            'custom:auth-pool:llama-3.3'
        ])
        expect(normalizeHermesCurrentModelId('custom:local-lab:qwen-plus', resolved!, filePath)).toBe('custom:local-lab:qwen-plus')
        expect(normalizeHermesCurrentModelId('custom:local-lab:qwen-plus', [], filePath)).toBe('custom:local-lab:qwen-plus')
        expect(normalizeHermesCurrentModelId('custom:auth-pool:llama-3.3', acpModels, filePath)).toBe('custom:auth-pool:llama-3.3')
    })

    it('prefers the live ACP catalog over discovered Ollama YAML model maps so removed models are not re-added', () => {
        const discoveredFlagPath = writeTempConfig(`
model:
  provider: ollama
  default: qwen2.5-coder:7b
providers:
  ollama:
    base_url: http://127.0.0.1:11434/v1
    models_discovered: true
    models:
      removed-llama3.1:8b:
        context_length: 8192
      qwen2.5-coder:7b:
        context_length: 32768
  backup-static:
    models:
      - deepseek-r1
`)
        const liveAcpModels = [
            {
                modelId: 'custom:ollama:qwen2.5-coder:7b',
                name: 'Ollama · qwen2.5-coder:7b',
                description: 'Provider: Ollama • current'
            }
        ]
        const resolved = resolveHermesConfigModels(discoveredFlagPath, 'custom:ollama:qwen2.5-coder:7b', liveAcpModels)
        expect(resolved).toEqual([
            {
                modelId: 'custom:backup-static:deepseek-r1',
                name: 'deepseek-r1',
                description: 'Provider: backup-static'
            },
            {
                modelId: 'custom:ollama:qwen2.5-coder:7b',
                name: 'Ollama · qwen2.5-coder:7b',
                description: 'Provider: Ollama • current'
            }
        ])

        // Legacy in-map `__discovered_model_catalog__: true` sentinel and wizard Ollama maps
        // also defer to the live ACP catalog instead of re-adding removed models.
        const legacyMapPath = writeTempConfig(`
model:
  provider: ollama
providers:
  ollama:
    base_url: http://127.0.0.1:11434/v1
    models:
      __discovered_model_catalog__: true
      removed-llama3.1:8b: {}
      qwen2.5-coder:7b: {}
`)
        expect(resolveHermesConfigModels(legacyMapPath, 'custom:ollama:qwen2.5-coder:7b', liveAcpModels)?.map((m) => m.modelId)).toEqual([
            'custom:ollama:qwen2.5-coder:7b'
        ])

        // Pinned dict (`discover_models: false`) still synthesizes configured models.
        const pinnedMapPath = writeTempConfig(`
model:
  provider: ollama
providers:
  ollama:
    discover_models: false
    models:
      pinned-a: {}
      pinned-b: {}
`)
        expect(resolveHermesConfigModels(pinnedMapPath, 'custom:ollama:pinned-a', [])?.map((m) => m.modelId)).toEqual([
            'custom:ollama:pinned-a',
            'custom:ollama:pinned-b'
        ])
    })
})
