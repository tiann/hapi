import { afterEach, describe, expect, it, vi } from 'vitest'
import { SKILL_LOOKUP_INSTRUCTION } from './skillLookupInstruction'
import {
    CHANGE_TITLE_TOOL_DESCRIPTION,
    applyHubAutoTitlePerTurn,
    buildPerTurnTitleParagraph,
    buildTitleInstruction,
    getChangeTitleToolDescription,
    isAutoTitlePerTurnEnabled,
    resetAutoTitlePerTurnForTests
} from './titleInstruction'

describe('titleInstruction', () => {
    afterEach(() => {
        resetAutoTitlePerTurnForTests()
    })

    it('is disabled by default (upstream sparing steer stays)', () => {
        expect(isAutoTitlePerTurnEnabled({})).toBe(false)
        expect(isAutoTitlePerTurnEnabled({ HAPI_AUTO_TITLE_PER_TURN: '' })).toBe(false)
    })

    it('enables when hub preference is applied', () => {
        applyHubAutoTitlePerTurn(true)
        expect(isAutoTitlePerTurnEnabled({})).toBe(true)

        applyHubAutoTitlePerTurn(false)
        expect(isAutoTitlePerTurnEnabled({})).toBe(false)
    })

    it('lets explicit env override hub preference', () => {
        applyHubAutoTitlePerTurn(true)
        expect(isAutoTitlePerTurnEnabled({ HAPI_AUTO_TITLE_PER_TURN: '0' })).toBe(false)
        applyHubAutoTitlePerTurn(false)
        expect(isAutoTitlePerTurnEnabled({ HAPI_AUTO_TITLE_PER_TURN: '1' })).toBe(true)
        expect(isAutoTitlePerTurnEnabled({ HAPI_AUTO_TITLE_PER_TURN: 'true' })).toBe(true)
    })

    it('treats common falsy env spellings as off', () => {
        for (const value of ['0', 'false', 'off', 'no', 'FALSE', ' Off ']) {
            expect(isAutoTitlePerTurnEnabled({ HAPI_AUTO_TITLE_PER_TURN: value })).toBe(false)
        }
    })

    it('builds a per-turn paragraph naming the flavor tool id', () => {
        const paragraph = buildPerTurnTitleParagraph('mcp__hapi__change_title')
        expect(paragraph).toContain('"mcp__hapi__change_title"')
        expect(paragraph).toContain('before finishing each user turn')
        expect(paragraph).toContain('Rewrite the title every turn')
        expect(paragraph).not.toContain('sparingly')

        const codex = buildPerTurnTitleParagraph('functions.hapi__change_title')
        expect(codex).toContain('"functions.hapi__change_title"')
    })
})

describe('stock text stays byte-identical when off', () => {
    afterEach(() => {
        resetAutoTitlePerTurnForTests()
        delete process.env.HAPI_AUTO_TITLE_PER_TURN
    })

    it('keeps the MCP change_title description and prompt pointer unchanged', () => {
        const off = { HAPI_AUTO_TITLE_PER_TURN: '0' }
        expect(getChangeTitleToolDescription(off)).toBe(CHANGE_TITLE_TOOL_DESCRIPTION)
        expect(CHANGE_TITLE_TOOL_DESCRIPTION).toContain("Call once when the user's primary objective is clear")
        expect(buildTitleInstruction('mcp__hapi__change_title', off)).toBe(
            'Set the chat title once with mcp__hapi__change_title when the task is clear; rename only if the goal changes substantially.'
        )
    })

    it('switches the MCP description and the prompt pointer when enabled', () => {
        applyHubAutoTitlePerTurn(true)
        const description = getChangeTitleToolDescription({})
        expect(description).toContain('Per-turn mode is enabled')
        expect(description).toContain('at the end of every user turn')
        expect(description).not.toContain('Call once when')
        // The exported constant is the stock text; the getter is what servers register.
        expect(CHANGE_TITLE_TOOL_DESCRIPTION).not.toContain('Per-turn mode')
        expect(buildTitleInstruction('mcp__hapi__change_title', {})).toContain('Per-turn title updates are enabled for this hub')
        expect(buildTitleInstruction('mcp__hapi__change_title', {})).not.toContain('Set the chat title once')
    })
})

describe('every flavor resolves the title rule after session bootstrap', () => {
    afterEach(() => {
        resetAutoTitlePerTurnForTests()
        delete process.env.HAPI_AUTO_TITLE_PER_TURN
        vi.unstubAllEnvs()
        vi.resetModules()
    })

    const STOCK_POINTER = 'Set the chat title once with '
    const PER_TURN_POINTER = 'Per-turn title updates are enabled for this hub'

    it('Claude: getSystemPrompt follows the hub preference applied after the module loaded', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '')
        vi.stubEnv('HAPI_SESSION_SUMMARY_CONTRACT', 'off')
        const claude = await import('@/claude/utils/systemPrompt')
        // Module loaded while the preference was unset: stock text.
        expect(claude.getSystemPrompt({})).toContain(STOCK_POINTER + 'mcp__hapi__change_title')
        expect(claude.getSystemPrompt({})).not.toContain(PER_TURN_POINTER)
        // Bootstrap applies the hub setting afterwards; the next call must follow it.
        applyHubAutoTitlePerTurn(true)
        const on = claude.getSystemPrompt({})
        expect(on).toContain(PER_TURN_POINTER)
        expect(on).toContain('"mcp__hapi__change_title"')
        expect(on).not.toContain(STOCK_POINTER)
    })

    it('Codex: getCodexSystemPrompt follows the hub preference applied after the module loaded', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '')
        vi.stubEnv('HAPI_SESSION_SUMMARY_CONTRACT', 'off')
        const codex = await import('@/codex/utils/systemPrompt')
        expect(codex.getCodexSystemPrompt({})).toContain(STOCK_POINTER + 'functions.hapi__change_title')
        applyHubAutoTitlePerTurn(true)
        const on = codex.getCodexSystemPrompt({})
        expect(on).toContain(PER_TURN_POINTER)
        expect(on).toContain('"functions.hapi__change_title')
        expect(on).not.toContain(STOCK_POINTER)
    })

    it('OpenCode: both the local and the remote (native ACP) prompt follow the hub preference', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '')
        vi.stubEnv('HAPI_SESSION_SUMMARY_CONTRACT', 'off')
        const opencode = await import('@/opencode/utils/systemPrompt')
        expect(opencode.getTitleInstruction({})).toContain(STOCK_POINTER + 'hapi_change_title')
        expect(opencode.getOpencodeNativeToolInstruction({})).toContain(STOCK_POINTER + 'hapi_change_title')
        applyHubAutoTitlePerTurn(true)
        for (const prompt of [opencode.getTitleInstruction({}), opencode.getOpencodeNativeToolInstruction({})]) {
            expect(prompt).toContain(PER_TURN_POINTER)
            expect(prompt).toContain('"hapi_change_title"')
            expect(prompt).not.toContain(STOCK_POINTER)
            // Peer and skill guidance is unaffected by the title rule.
            expect(prompt).toContain('hapi_inspect_peer')
        }
    })

    it('Grok: the title line follows the hub preference and keeps its skill line', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '')
        vi.stubEnv('HAPI_SESSION_SUMMARY_CONTRACT', 'off')
        const grok = await import('@/grok/utils/systemPrompt')
        const stock = grok.getGrokTitleInstruction({})
        expect(stock).toContain('Use the tool "hapi_change_title" once after the initial request is clear')
        expect(stock).not.toContain(PER_TURN_POINTER)
        applyHubAutoTitlePerTurn(true)
        const on = grok.getGrokTitleInstruction({})
        expect(on).toContain(PER_TURN_POINTER)
        expect(on).toContain('"hapi_change_title"')
        expect(on).not.toContain('once after the initial request is clear')
        expect(on).toContain(SKILL_LOOKUP_INSTRUCTION)
    })
})
