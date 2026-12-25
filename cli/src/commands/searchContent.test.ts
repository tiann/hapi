import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SearchContentError } from '@/modules/searchContent/searchContent'

const { searchSessionContent, formatSearchContentMatches, initializeToken } = vi.hoisted(() => ({
    searchSessionContent: vi.fn(),
    formatSearchContentMatches: vi.fn((_result: unknown, _opts: unknown) => 'formatted'),
    initializeToken: vi.fn(async () => undefined),
}))

vi.mock('@/ui/tokenInit', () => ({
    initializeToken,
}))

vi.mock('@/modules/searchContent/searchContent', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/modules/searchContent/searchContent')>()
    return {
        ...actual,
        searchSessionContent,
        formatSearchContentMatches,
    }
})

import { handleSearchContentCommand, parseSearchContentArgs, searchContentCommand } from './searchContent'

describe('parseSearchContentArgs', () => {
    it('parses query, limit, and session-id', () => {
        expect(parseSearchContentArgs(['orphanReap', '--limit', '20', '--session-id', 'abc-123'])).toEqual({
            help: false,
            query: 'orphanReap',
            limit: 20,
            sessionId: 'abc-123'
        })
    })

    it('joins multi-word query args', () => {
        expect(parseSearchContentArgs(['build', 'ran', 'clean'])).toEqual({
            help: false,
            query: 'build ran clean'
        })
    })

    it('rejects a bad limit', () => {
        expect(() => parseSearchContentArgs(['q', '--limit', '0'])).toThrow(SearchContentError)
    })

    it('rejects an unexpected flag', () => {
        expect(() => parseSearchContentArgs(['--dry-run'])).toThrow(SearchContentError)
    })

    it('allows a dash-prefixed query after --', () => {
        expect(parseSearchContentArgs(['--', '-1'])).toEqual({
            help: false,
            query: '-1'
        })
        expect(parseSearchContentArgs(['--', '--not-a-flag', 'literally'])).toEqual({
            help: false,
            query: '--not-a-flag literally'
        })
    })

    it('still rejects a dash-prefixed token before --', () => {
        expect(() => parseSearchContentArgs(['--not-a-flag'])).toThrow(SearchContentError)
    })

    it('rejects --limit followed by another flag instead of swallowing it as the value', () => {
        // Without the startsWith('-') guard this would silently set limit = NaN
        // from Number('--session-id') and consume the flag as a limit value.
        expect(() => parseSearchContentArgs(['q', '--limit', '--session-id', 'abc'])).toThrow(SearchContentError)
        expect(() => parseSearchContentArgs(['q', '--limit', '--session-id', 'abc'])).toThrow('--limit requires a number')
    })

    it('rejects a trailing --limit with nothing after it', () => {
        expect(() => parseSearchContentArgs(['q', '--limit'])).toThrow('--limit requires a number')
    })

    it('rejects --session-id followed by another flag instead of swallowing it as the value', () => {
        // Without the startsWith('-') guard this would silently set
        // sessionId = '--limit' and consume the real limit value as sessionId's arg.
        expect(() => parseSearchContentArgs(['q', '--session-id', '--limit', '10'])).toThrow(SearchContentError)
        expect(() => parseSearchContentArgs(['q', '--session-id', '--limit', '10'])).toThrow('--session-id requires a uuid')
    })

    it('rejects a trailing --session-id with nothing after it', () => {
        expect(() => parseSearchContentArgs(['q', '--session-id'])).toThrow('--session-id requires a uuid')
    })
})

describe('handleSearchContentCommand', () => {
    beforeEach(() => {
        searchSessionContent.mockReset()
        formatSearchContentMatches.mockReset()
        formatSearchContentMatches.mockReturnValue('formatted')
        initializeToken.mockClear()
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    it('rejects a missing query before initializeToken', async () => {
        await expect(handleSearchContentCommand([])).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringContaining('missing query'),
        })
        expect(initializeToken).not.toHaveBeenCalled()
        expect(searchSessionContent).not.toHaveBeenCalled()
    })

    it('refuses HAPI_DISABLE_PEER_TOOLS before initializeToken', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        await expect(handleSearchContentCommand(['orphanReap'])).rejects.toMatchObject({
            code: 'disabled',
            message: expect.stringContaining('HAPI_DISABLE_PEER_TOOLS'),
        })
        expect(initializeToken).not.toHaveBeenCalled()
        expect(searchSessionContent).not.toHaveBeenCalled()
    })

    it('calls searchSessionContent with the parsed query/limit/sessionId and prints the formatted result', async () => {
        searchSessionContent.mockResolvedValue({ matches: [], total: 0, hasPotentiallyIncompleteResults: false })

        await handleSearchContentCommand(['orphanReap', '--limit', '10', '--session-id', 'abc-123'])

        expect(initializeToken).toHaveBeenCalledOnce()
        expect(searchSessionContent).toHaveBeenCalledWith({
            query: 'orphanReap',
            limit: 10,
            sessionId: 'abc-123',
        })
        expect(formatSearchContentMatches).toHaveBeenCalledWith(
            { matches: [], total: 0, hasPotentiallyIncompleteResults: false },
            { query: 'orphanReap', maxRows: 10 }
        )
    })

    it('defaults limit to 50 when not provided', async () => {
        searchSessionContent.mockResolvedValue({ matches: [], total: 0, hasPotentiallyIncompleteResults: false })

        await handleSearchContentCommand(['orphanReap'])

        expect(searchSessionContent).toHaveBeenCalledWith({
            query: 'orphanReap',
            limit: 50,
            sessionId: undefined,
        })
    })
})

describe('searchContentCommand.run error path', () => {
    beforeEach(() => {
        searchSessionContent.mockReset()
        initializeToken.mockClear()
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    })

    it('strips terminal controls from hub-provided error text before printing to stderr', async () => {
        // A backend error whose text carries a raw ESC sequence — e.g. echoed
        // from a response body that isn't guaranteed to be clean.
        searchSessionContent.mockRejectedValue(
            new SearchContentError('backend_failed', 'content search failed: before\x1b[2Jafter')
        )

        await searchContentCommand.run({ commandArgs: ['orphanReap'] } as never)

        const errorCalls = vi.mocked(console.error).mock.calls
        const printed = errorCalls.map((call) => call.join(' ')).join('\n')
        expect(printed).not.toContain('\x1b')
    })
})
