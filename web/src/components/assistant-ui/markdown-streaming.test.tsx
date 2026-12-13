import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { I18nProvider } from '@/lib/i18n-context'
import {
    NARROW_MOBILE_VIEWPORT_MAX_PX,
    SMOOTH_STREAMING_MAX_CHARS,
    shouldEnableSmoothStreaming,
    splitStreamingMarkdownBlocks,
} from '@/components/assistant-ui/markdown-text'
import { preprocessMarkdownSource } from '@/lib/remark-repair-tables'

const mermaidMocks = vi.hoisted(() => ({
    initializeMock: vi.fn(),
    parseMock: vi.fn(),
    renderMock: vi.fn(),
    setParseErrorHandlerMock: vi.fn(),
}))

const diffLinesSpy = vi.hoisted(() => vi.fn())

vi.mock('mermaid', () => ({
    default: {
        initialize: mermaidMocks.initializeMock,
        parse: mermaidMocks.parseMock,
        render: mermaidMocks.renderMock,
        setParseErrorHandler: mermaidMocks.setParseErrorHandlerMock,
    },
}))

vi.mock('diff', async (importOriginal) => {
    const actual = await importOriginal<typeof import('diff')>()
    return {
        ...actual,
        diffLines: (...args: Parameters<typeof actual.diffLines>) => {
            diffLinesSpy(...args)
            return actual.diffLines(...args)
        },
    }
})

import {
    MERMAID_RENDER_DEBOUNCE_MS,
    MermaidDiagram,
    MermaidStreamingContext,
} from '@/components/assistant-ui/mermaid-diagram'
import { DiffView } from '@/components/DiffView'

const stubCodeComponents = {
    Pre: (props: ComponentProps<'pre'>) => <pre {...props} />,
    Code: (props: ComponentProps<'code'>) => <code {...props} />,
}

describe('splitStreamingMarkdownBlocks', () => {
    it('splits completed paragraphs from the active streaming tail on blank lines', () => {
        const result = splitStreamingMarkdownBlocks('First paragraph\n\nSecond paragraph\n\nStreaming tail')
        expect(result).toEqual({
            completedBlocks: ['First paragraph', 'Second paragraph'],
            tailBlock: 'Streaming tail',
            hasUnclosedFence: false,
        })
    })

    it('keeps unclosed backtick and tilde code fences intact across internal blank lines', () => {
        const backtick = splitStreamingMarkdownBlocks('Intro\n\n```ts\nconst a = 1\n\nconst b = 2')
        expect(backtick).toEqual({
            completedBlocks: ['Intro'],
            tailBlock: '```ts\nconst a = 1\n\nconst b = 2',
            hasUnclosedFence: true,
        })

        const tilde = splitStreamingMarkdownBlocks('Intro\n\n~~~py\na = 1\n\nb = 2')
        expect(tilde).toEqual({
            completedBlocks: ['Intro'],
            tailBlock: '~~~py\na = 1\n\nb = 2',
            hasUnclosedFence: true,
        })
    })

    it('moves a fenced code block into completedBlocks once closed and followed by a blank line', () => {
        const result = splitStreamingMarkdownBlocks('Intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nSummary')
        expect(result).toEqual({
            completedBlocks: ['Intro', '```ts\nconst a = 1\n\nconst b = 2\n```'],
            tailBlock: 'Summary',
            hasUnclosedFence: false,
        })
    })

    it('keeps unclosed $$ math blocks intact across internal blank lines and splits once closed', () => {
        const openMath = splitStreamingMarkdownBlocks('Before\n\n$$\nx = 1\n\ny = 2')
        expect(openMath).toEqual({
            completedBlocks: ['Before'],
            tailBlock: '$$\nx = 1\n\ny = 2',
            hasUnclosedFence: false,
        })

        const closedMath = splitStreamingMarkdownBlocks('Before\n\n$$\nx = 1\n\ny = 2\n$$\n\nAfter')
        expect(closedMath).toEqual({
            completedBlocks: ['Before', '$$\nx = 1\n\ny = 2\n$$'],
            tailBlock: 'After',
            hasUnclosedFence: false,
        })
    })
})

describe('shouldEnableSmoothStreaming & preprocessMarkdownSource', () => {
    it('disables smooth streaming for long text (>2048 chars) and narrow mobile viewports', () => {
        expect(shouldEnableSmoothStreaming(true, 100, 1024)).toBe(true)
        expect(shouldEnableSmoothStreaming(true, SMOOTH_STREAMING_MAX_CHARS, 1024)).toBe(true)
        expect(shouldEnableSmoothStreaming(true, SMOOTH_STREAMING_MAX_CHARS + 1, 1024)).toBe(false)
        expect(shouldEnableSmoothStreaming(true, 100, NARROW_MOBILE_VIEWPORT_MAX_PX - 1)).toBe(false)
        expect(shouldEnableSmoothStreaming(false, 100, 1024)).toBe(false)
    })

    it('short-circuits preprocessMarkdownSource without scanning when no |, \\[, or \\( appear', () => {
        const plain = 'Just a regular streaming paragraph with **bold** and `code`.'
        expect(preprocessMarkdownSource(plain)).toBe(plain)

        const brokenTable = '| A | B | C |\n| --- |\n| 1 | 2 | 3 |'
        expect(preprocessMarkdownSource(brokenTable)).toBe('| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |')
    })
})

describe('MermaidDiagram streaming guard & debounce', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        mermaidMocks.initializeMock.mockClear()
        mermaidMocks.setParseErrorHandlerMock.mockClear()
        mermaidMocks.parseMock.mockReset()
        mermaidMocks.parseMock.mockResolvedValue({ diagramType: 'flowchart-v2' })
        mermaidMocks.renderMock.mockReset()
        mermaidMocks.renderMock.mockResolvedValue({ svg: '<svg data-testid="debounced-svg"></svg>' })
    })

    afterEach(() => {
        cleanup()
        vi.useRealTimers()
    })

    it('does not parse Mermaid while the streaming fence is unclosed, then debounces by 450ms', async () => {
        const view = render(
            <I18nProvider>
                <MermaidStreamingContext.Provider value={{ isStreaming: true, hasUnclosedFence: true }}>
                    <MermaidDiagram code={'graph TD\nA -->'} language="mermaid" components={stubCodeComponents} />
                </MermaidStreamingContext.Provider>
            </I18nProvider>
        )

        await act(async () => {
            vi.advanceTimersByTime(1_000)
        })
        expect(mermaidMocks.parseMock).not.toHaveBeenCalled()

        // Close the fence while still streaming: should debounce 450ms across rapid updates.
        view.rerender(
            <I18nProvider>
                <MermaidStreamingContext.Provider value={{ isStreaming: true, hasUnclosedFence: false }}>
                    <MermaidDiagram code={'graph TD\nA --> B'} language="mermaid" components={stubCodeComponents} />
                </MermaidStreamingContext.Provider>
            </I18nProvider>
        )
        await act(async () => {
            vi.advanceTimersByTime(200)
        })
        expect(mermaidMocks.parseMock).not.toHaveBeenCalled()

        view.rerender(
            <I18nProvider>
                <MermaidStreamingContext.Provider value={{ isStreaming: true, hasUnclosedFence: false }}>
                    <MermaidDiagram code={'graph TD\nA --> B\nB --> C'} language="mermaid" components={stubCodeComponents} />
                </MermaidStreamingContext.Provider>
            </I18nProvider>
        )
        await act(async () => {
            vi.advanceTimersByTime(MERMAID_RENDER_DEBOUNCE_MS - 50)
        })
        expect(mermaidMocks.parseMock).not.toHaveBeenCalled()

        await act(async () => {
            vi.advanceTimersByTime(60)
            await Promise.resolve()
        })
        expect(mermaidMocks.parseMock).toHaveBeenCalledTimes(1)
        expect(mermaidMocks.parseMock).toHaveBeenCalledWith('graph TD\nA --> B\nB --> C', { suppressErrors: true })
    })
})

describe('DiffView single diffLines pass', () => {
    beforeEach(() => {
        diffLinesSpy.mockClear()
    })

    afterEach(() => {
        cleanup()
    })

    it('computes diffLines only once when rendering the preview variant', () => {
        render(
            <I18nProvider>
                <DiffView
                    oldString={'const a = 1\nconst b = 2\n'}
                    newString={'const a = 1\nconst b = 3\nconst c = 4\n'}
                    filePath="src/example.ts"
                    variant="preview"
                />
            </I18nProvider>
        )

        expect(diffLinesSpy).toHaveBeenCalledTimes(1)
    })
})
