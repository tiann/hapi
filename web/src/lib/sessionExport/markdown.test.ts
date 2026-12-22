import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { serializeSessionMarkdown, formatDisplayLinkMarkdown } from './markdown'
import type { HapiSessionExport } from '@hapi/protocol/sessionExport'

function makeExport(
    messages: HapiSessionExport['messages'],
    scratchlist: HapiSessionExport['scratchlist'] = []
): HapiSessionExport {
    return {
        schemaVersion: 2,
        exportedAt: Date.UTC(2026, 5, 5, 12, 0, 0),
        session: {
            id: 'session-abcdef123456',
            namespace: 'default',
            seq: 1,
            createdAt: Date.UTC(2026, 5, 5, 10, 0, 0),
            updatedAt: Date.UTC(2026, 5, 5, 11, 0, 0),
            active: false,
            activeAt: Date.UTC(2026, 5, 5, 11, 0, 0),
            metadata: {
                path: '/tmp/project',
                host: 'workstation',
                name: 'Export Demo',
                flavor: 'codex'
            },
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 1,
            thinking: false,
            thinkingAt: Date.UTC(2026, 5, 5, 11, 0, 0),
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null,
            permissionMode: 'default',
            collaborationMode: 'default'
        },
        messages,
        scratchlist
    }
}

describe('serializeSessionMarkdown', () => {
    it('serializes user and assistant messages from one export payload', () => {
        const markdown = serializeSessionMarkdown(makeExport([
            {
                id: 'msg-1',
                seq: 1,
                localId: null,
                createdAt: Date.UTC(2026, 5, 5, 10, 1, 0),
                invokedAt: Date.UTC(2026, 5, 5, 10, 1, 1),
                scheduledAt: null,
                content: { role: 'user', content: 'Hello **HAPI**' }
            },
            {
                id: 'msg-2',
                seq: 2,
                localId: null,
                createdAt: Date.UTC(2026, 5, 5, 10, 2, 0),
                invokedAt: Date.UTC(2026, 5, 5, 10, 2, 0),
                scheduledAt: null,
                content: { role: 'agent', content: 'Hi there' }
            }
        ]))

        expect(markdown).toContain('title: "Export Demo"')
        expect(markdown).toContain('# Export Demo')
        expect(markdown).toContain('## User')
        expect(markdown).toContain('Hello **HAPI**')
        expect(markdown).toContain('## Assistant')
        expect(markdown).toContain('Hi there')
    })

    it('escapes newlines and quotes in YAML front matter metadata', () => {
        const markdown = serializeSessionMarkdown({
            ...makeExport([]),
            session: {
                ...makeExport([]).session,
                metadata: {
                    path: '/tmp/line\nbreak',
                    host: 'host"quote',
                    name: 'Title\nwith"newline'
                }
            }
        })

        expect(markdown).toContain('title: "Title\\nwith\\"newline"')
        expect(markdown).toContain('path: "/tmp/line\\nbreak"')
        expect(markdown).toContain('host: "host\\"quote"')
        expect(markdown).toMatch(/^---\n[\s\S]*\n---\n/)
    })

    it('renders a Scratchlist section with text and attachment metadata', () => {
        const markdown = serializeSessionMarkdown(makeExport([], [
            {
                entryId: 'entry-1',
                text: 'Remember to file the ticket',
                createdAt: Date.UTC(2026, 5, 5, 10, 30, 0),
                updatedAt: Date.UTC(2026, 5, 5, 10, 31, 0),
                attachments: [{
                    id: 'att-1',
                    filename: 'sketch.png',
                    mimeType: 'image/png',
                    size: 128,
                    path: 'hapi-hub:scratchlist/att-1'
                }]
            },
            {
                entryId: 'entry-2',
                text: 'Empty attachments ok',
                createdAt: Date.UTC(2026, 5, 5, 10, 32, 0),
                updatedAt: Date.UTC(2026, 5, 5, 10, 32, 0),
                attachments: []
            }
        ]))

        expect(markdown).toContain('## Scratchlist')
        expect(markdown).toContain('Remember to file the ticket')
        expect(markdown).toContain('Empty attachments ok')
        expect(markdown).toContain('- Attachment: sketch.png (image/png, 128 bytes)')
        expect(markdown).toContain('scratchlistCount: 2')
    })

    it('omits the Scratchlist section when there are no notes', () => {
        const markdown = serializeSessionMarkdown(makeExport([]))

        expect(markdown).not.toContain('## Scratchlist')
        expect(markdown).toContain('scratchlistCount: 0')
    })

    it('skips messages that normalize to null and summarizes tool calls', () => {
        const markdown = serializeSessionMarkdown(makeExport([
            {
                id: 'skip-1',
                seq: 1,
                localId: null,
                createdAt: 1,
                invokedAt: 1,
                scheduledAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: { type: 'system', subtype: 'init', uuid: 'sys-init' }
                    }
                }
            },
            {
                id: 'tool-1',
                seq: 2,
                localId: null,
                createdAt: 2,
                invokedAt: 2,
                scheduledAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            uuid: 'assistant-1',
                            message: {
                                content: [
                                    { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'bun test' } }
                                ]
                            }
                        }
                    }
                }
            }
        ]))

        expect(markdown).not.toContain('sys-init')
        expect(markdown).toContain('- Tool: Bash')
    })

    it('exports display-links URL rows in markdown', () => {
        const href = 'https://example.com/public'
        const spaced = 'https://example.com/report Q3.pdf'
        const markdown = serializeSessionMarkdown(makeExport([
            {
                id: 'links-1',
                seq: 1,
                localId: null,
                createdAt: Date.UTC(2026, 5, 5, 10, 3, 0),
                invokedAt: Date.UTC(2026, 5, 5, 10, 3, 0),
                scheduledAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'display-links',
                            id: 'dl-1',
                            urls: [
                                { href, title: 'Public' },
                                { href: spaced, title: 'Q3' },
                            ],
                        }
                    }
                }
            }
        ]))

        expect(markdown).toContain('[Public](<https://example.com/public>)')
        expect(markdown).toContain('[Q3](<https://example.com/report Q3.pdf>)')
        expect(markdown).toContain('report Q3.pdf')
        expect(markdown).not.toContain('report%20Q3.pdf')
        expect(markdown).not.toContain('Exact-copy')
    })

    it('preserves existing percent-escapes and IPv6 brackets in display-links export', () => {
        const encoded = 'https://example.com/report%20Q3.pdf'
        const ipv6 = 'http://[2001:db8::1]:3000/report'
        // Raw `<`/`>` are rejected by isDisplayableHttpHref; publish must already
        // use percent-escapes so export can preserve them without rewriting.
        const angled = 'https://example.com/report%3Cdraft%3E.pdf'
        const markdown = serializeSessionMarkdown(makeExport([
            {
                id: 'links-esc',
                seq: 1,
                localId: null,
                createdAt: Date.UTC(2026, 5, 5, 10, 3, 0),
                invokedAt: Date.UTC(2026, 5, 5, 10, 3, 0),
                scheduledAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'display-links',
                            id: 'dl-esc',
                            urls: [
                                { href: encoded, title: 'Encoded' },
                                { href: ipv6, title: 'IPv6' },
                                { href: angled, title: 'Angled' },
                            ],
                        }
                    }
                }
            }
        ]))
        expect(markdown).toContain(`[Encoded](<${encoded}>)`)
        expect(markdown).not.toContain('%2520')
        expect(markdown).toContain(`[IPv6](<${ipv6}>)`)
        expect(markdown).not.toContain('%5B')
        expect(markdown).toContain(`[Angled](<${angled}>)`)
        expect(markdown).not.toContain('%253C')
        expect(markdown).not.toContain('reportdraft.pdf')
    })

    it('preserves literal entity text in Markdown destinations after CommonMark parse', () => {
        const href = 'https://example.com/a&amp;b'
        const markdown = formatDisplayLinkMarkdown({ href, title: 'Entity' })
        expect(markdown).toBe('[Entity](<https://example.com/a&amp;amp;b>)')
        const tree = unified().use(remarkParse).parse(markdown) as {
            children: Array<{ children?: Array<{ type: string; url?: string }> }>
        }
        const link = tree.children[0]?.children?.find((node) => node.type === 'link')
        expect(link?.url).toBe(href)
    })

    it('folds multiline titles so exported Markdown stays one link', () => {
        const href = 'https://example.com/release'
        const markdown = formatDisplayLinkMarkdown({
            href,
            title: 'Release notes\n\nQ3',
        })
        expect(markdown).toBe('[Release notes Q3](<https://example.com/release>)')
        expect(markdown).not.toMatch(/\n\n/)
        const tree = unified().use(remarkParse).parse(markdown) as {
            children: Array<{ children?: Array<{ type: string; url?: string }> }>
        }
        const link = tree.children[0]?.children?.find((node) => node.type === 'link')
        expect(link?.url).toBe(href)
    })

    it('keeps angle-bracket titles literal so they are not nested autolinks', () => {
        const href = 'https://example.com/card'
        const title = '<https://example.org/info>'
        const markdown = formatDisplayLinkMarkdown({ href, title })
        expect(markdown).toBe('[\\<https://example.org/info\\>](<https://example.com/card>)')

        type MdNode = {
            type: string
            url?: string
            value?: string
            children?: MdNode[]
        }
        const tree = unified().use(remarkParse).parse(markdown) as MdNode
        const links: MdNode[] = []
        const visit = (node: MdNode) => {
            if (node.type === 'link' || node.type === 'linkReference') links.push(node)
            for (const child of node.children ?? []) visit(child)
        }
        visit(tree)
        expect(links).toHaveLength(1)
        expect(links[0]?.url).toBe(href)
        const labelText = (links[0]?.children ?? [])
            .map((child) => (child.type === 'text' ? child.value ?? '' : ''))
            .join('')
        expect(labelText).toBe(title)
        // Title URL stays visible text; only the card href is a link destination.
        expect(links.every((link) => link.url === href)).toBe(true)
        expect(links.some((link) => link.url?.includes('example.org'))).toBe(false)
    })

    it('keeps character references literal in untitled labels', () => {
        const href = 'https://example.com/?q=&copy;'
        const markdown = formatDisplayLinkMarkdown({ href })
        expect(markdown).toContain('\\&copy;')
        expect(markdown).not.toMatch(/\[©/)

        type MdNode = {
            type: string
            url?: string
            value?: string
            children?: MdNode[]
        }
        const tree = unified().use(remarkParse).parse(markdown) as MdNode
        const links: MdNode[] = []
        const visit = (node: MdNode) => {
            if (node.type === 'link' || node.type === 'linkReference') links.push(node)
            for (const child of node.children ?? []) visit(child)
        }
        visit(tree)
        expect(links).toHaveLength(1)
        expect(links[0]?.url).toBe(href)
        const labelText = (links[0]?.children ?? [])
            .map((child) => (child.type === 'text' ? child.value ?? '' : ''))
            .join('')
        expect(labelText).toBe(href)
        expect(labelText).toContain('&copy;')
        expect(labelText).not.toContain('©')
    })

    it('keeps GFM strikethrough markers literal in untitled labels', () => {
        const href = 'https://example.com/~~draft~~'
        const markdown = formatDisplayLinkMarkdown({ href })
        expect(markdown).toContain('\\~\\~draft\\~\\~')

        type MdNode = {
            type: string
            url?: string
            value?: string
            children?: MdNode[]
        }
        const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown) as MdNode
        const links: MdNode[] = []
        const deletions: MdNode[] = []
        const visit = (node: MdNode) => {
            if (node.type === 'link' || node.type === 'linkReference') links.push(node)
            if (node.type === 'delete') deletions.push(node)
            for (const child of node.children ?? []) visit(child)
        }
        visit(tree)
        expect(links).toHaveLength(1)
        expect(links[0]?.url).toBe(href)
        expect(deletions).toHaveLength(0)
        const labelText = (links[0]?.children ?? [])
            .map((child) => (child.type === 'text' ? child.value ?? '' : ''))
            .join('')
        expect(labelText).toBe(href)
        expect(labelText).toContain('~~draft~~')
    })

    it('whitelists HAPI per-session display_links tool-call input in export markdown', () => {
        const junk = 'SENTINEL_TOOLCALL_VK' + 'K'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const markdown = serializeSessionMarkdown(makeExport([
            {
                id: 'tool-links',
                seq: 1,
                localId: null,
                createdAt: Date.UTC(2026, 5, 5, 10, 4, 0),
                invokedAt: Date.UTC(2026, 5, 5, 10, 4, 0),
                scheduledAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            uuid: 'assistant-links',
                            message: {
                                content: [
                                    {
                                        type: 'tool_use',
                                        id: 'toolu_links',
                                        name: toolName,
                                        input: {
                                            urls: [{ href: 'https://example.com/public' }],
                                            texts: [{ value: junk, title: 'gate' }],
                                            sessionId: 'abc',
                                        }
                                    }
                                ]
                            }
                        }
                    }
                }
            }
        ]))

        expect(markdown).toContain(toolName)
        expect(markdown).toContain('https://example.com/public')
        expect(markdown).not.toContain(junk)
        expect(markdown).not.toContain('gate')
    })
})
