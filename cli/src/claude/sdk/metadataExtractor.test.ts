import { describe, expect, it, vi } from 'vitest'
import {
    classifyClaudeSlashCatalog,
    extractSDKMetadata,
    filterCatalogAffectingClaudeArgs
} from './metadataExtractor'

const queryMock = vi.hoisted(() => vi.fn())
vi.mock('./query', () => ({ query: queryMock }))

describe('Claude skill catalog', () => {
    const discoveredSkills = [
        { name: 'hapi', description: 'Manage HAPI' },
        { name: 'ponytail', description: 'Keep code simple' },
        { name: 'scanner-only', description: 'Not loaded by Claude' }
    ]

    it('separates native skills from slash commands and keeps plugin namespaces', () => {
        expect(classifyClaudeSlashCatalog(
            ['help', 'hapi', 'url-plugin:url-skill', 'ponytail:ponytail', 'review'],
            discoveredSkills,
            ['hapi', 'url-plugin:url-skill', 'ponytail:ponytail']
        )).toEqual({
            commands: ['help', 'review'],
            skills: [
                { name: 'hapi', description: 'Manage HAPI' },
                { name: 'url-plugin:url-skill', description: undefined },
                { name: 'ponytail:ponytail', description: 'Keep code simple' }
            ]
        })
    })

    it('keeps only launch arguments that affect the command catalog', () => {
        expect(filterCatalogAffectingClaudeArgs([
            '--resume', 'session-id',
            '--plugin-dir', '/tmp/my plugin',
            '--settings=/tmp/settings.json',
            '--add-dir', '/tmp/one', '/tmp/two',
            '--disable-slash-commands',
            '--model', 'sonnet'
        ])).toEqual([
            '--plugin-dir', '/tmp/my plugin',
            '--settings=/tmp/settings.json',
            '--add-dir', '/tmp/one', '/tmp/two',
            '--disable-slash-commands'
        ])
    })

    it('gets the catalog without a model request, a transcript or a long wait for MCP servers', async () => {
        queryMock.mockImplementationOnce(async function* () {
            yield { type: 'system', subtype: 'init', tools: ['Bash'], skills: ['hapi'], slash_commands: ['help', 'hapi'] }
        })

        await expect(extractSDKMetadata({ cwd: '/work' })).resolves.toEqual({
            tools: ['Bash'], skills: ['hapi'], slashCommands: ['help', 'hapi']
        })
        const { prompt, options } = queryMock.mock.calls[0][0]
        expect(prompt).toBe('/help')
        expect(options.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY).toBe('1')
        expect(Number(options.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS)).toBeLessThan(8_000)
    })
})
