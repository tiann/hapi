import { describe, expect, it } from 'vitest'
import { MarkdownBlockSplitter } from './markdown-block-splitter'

const SOURCE = 'Intro line\ncontinued\n\n- one\n\n- two\n\nCode:\n```ts\nconst a = 1\n\nconst b = 2\n```\nAfter\n\n$$\nx\n\ny\n$$\n\n1. first\n\n   nested\n\nLast'

describe('MarkdownBlockSplitter', () => {
    it('gives the same finished blocks for any chunking and never cuts a fence, list or formula', () => {
        for (const size of [1, 7, SOURCE.length]) {
            const splitter = new MarkdownBlockSplitter()
            for (let i = 0; i < SOURCE.length; i += size) splitter.append(SOURCE.slice(i, i + size))
            expect([...splitter.blocks, splitter.open].join('')).toBe(SOURCE)
            expect(splitter.blocks.map((block) => block.trim())).toEqual([
                'Intro line\ncontinued', '- one\n\n- two', 'Code:',
                '```ts\nconst a = 1\n\nconst b = 2\n```', 'After', '$$\nx\n\ny\n$$'
            ])
        }
    })

    it('collects definitions, also with the destination on the next line, but not from code', () => {
        const splitter = new MarkdownBlockSplitter()
        splitter.append('[a]: /one\n\n[b]:\n  /two\n\n[x]:\n```\n[c]: /three\n```\ntext\n[^d]: note\n')
        expect(splitter.definitions).toBe('[a]: /one\n[b]: /two\n')
    })

    it('joins the blocks when a footnote needs them in one document', () => {
        const splitter = new MarkdownBlockSplitter()
        const text = 'One[^1].\n\nTwo.\n\n[^1]: Note\n\nThree.\n'
        for (const char of text) splitter.append(char)
        expect(splitter.blocks).toEqual([])
        expect(splitter.open).toBe(text)
    })

    it('reports an unfinished fence', () => {
        const splitter = new MarkdownBlockSplitter()
        splitter.append('Hi\n```js\nlet a')
        expect(splitter.inFence).toBe(true)
        expect(splitter.open).toBe('```js\nlet a')
    })
})
