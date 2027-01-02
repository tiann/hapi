import { describe, expect, it } from 'vitest'
import { decodeFilePathHref, remarkFilePathLinks } from '@/lib/remark-file-path-links'

type TestNode = {
    type: string
    value?: string
    url?: string
    children?: TestNode[]
}

function transform(text: string): TestNode[] {
    const tree: TestNode = {
        type: 'root',
        children: [{ type: 'paragraph', children: [{ type: 'text', value: text }] }]
    }
    remarkFilePathLinks()(tree)
    return tree.children?.[0]?.children ?? []
}

// Run the plugin against a hand-built mdast paragraph (for inlineCode / link
// nodes that can't be produced from a plain text string).
function transformNodes(children: TestNode[]): TestNode[] {
    const tree: TestNode = {
        type: 'root',
        children: [{ type: 'paragraph', children }]
    }
    remarkFilePathLinks()(tree)
    return tree.children?.[0]?.children ?? []
}

function linkedPath(node: TestNode): string | null {
    return typeof node.url === 'string' ? decodeFilePathHref(node.url) : null
}

describe('remarkFilePathLinks', () => {
    it('links relative code paths and strips line suffixes from the target path', () => {
        const nodes = transform('Open web/src/router.tsx:42 please')
        const link = nodes.find((node) => node.type === 'link')

        expect(link?.children?.[0]?.value).toBe('web/src/router.tsx:42')
        expect(linkedPath(link!)).toBe('web/src/router.tsx')
    })

    it('leaves bare filenames in plain text untouched', () => {
        const value = 'See screenshot.png, README.md:12 and report.py'

        expect(transform(value)).toEqual([{ type: 'text', value }])
    })

    it('keeps a bare filename unlinked next to a directory path', () => {
        const nodes = transform('Open report.py or scripts/report.py')

        expect(nodes.filter((node) => node.type === 'link').map(linkedPath)).toEqual([
            'scripts/report.py'
        ])
        expect(nodes[0]).toEqual({ type: 'text', value: 'Open report.py or ' })
    })

    it('autolinks Windows absolute paths as hapi-file-candidate (backslash-safe through hast)', () => {
        const nodes = transform('Open C:\\Users\\dev\\project\\handoff.md and D:/work/app/src/main.ts:12')
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map((n) => n.url)).toEqual([
            'hapi-file-candidate:' + encodeURIComponent('C:\\Users\\dev\\project\\handoff.md'),
            'hapi-file-candidate:' + encodeURIComponent('D:/work/app/src/main.ts'),
        ])
        for (const link of links) {
            expect(decodeFilePathHref(link.url as string)).toBeNull()
        }
    })

    it('does not link other absolute or parent paths', () => {
        const nodes = transform('Skip /Users/dev/project/a.png, ~/a.png and ../a.png')

        expect(nodes.some((node) => node.type === 'link')).toBe(false)
    })

    it('does not rewrite ordinary urls', () => {
        const nodes = transform('Visit https://example.com/web/src/router.tsx')

        expect(nodes.some((node) => node.type === 'link')).toBe(false)
    })

    it('links newly allowlisted diagram/doc/config extensions in directory paths', () => {
        const nodes = transform('See docs/diagram.mmd, docs/arch.puml, docs/notes.rst, docs/data.csv and docs/app.ini')
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map(linkedPath)).toEqual([
            'docs/diagram.mmd',
            'docs/arch.puml',
            'docs/notes.rst',
            'docs/data.csv',
            'docs/app.ini'
        ])
    })

    it('links paths with more than one dot as a whole', () => {
        const nodes = transform(
            'See web/src/App.test.tsx:42, web/vite.config.ts, docs/v1.2/intro.md and types/api.d.ts.'
        )
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map(linkedPath)).toEqual([
            'web/src/App.test.tsx',
            'web/vite.config.ts',
            'docs/v1.2/intro.md',
            'types/api.d.ts'
        ])
        expect(links[0]?.children?.[0]?.value).toBe('web/src/App.test.tsx:42')
        expect(nodes.at(-1)).toEqual({ type: 'text', value: '.' })
    })

    it('does not link the start of a longer file name', () => {
        const value = 'Copy config/.env.example and dist/chart.js.map'

        expect(transform(value)).toEqual([{ type: 'text', value }])
    })

    it('still links two paths joined by a comma', () => {
        const links = transform('src/a.ts,src/b.test.ts').filter((node) => node.type === 'link')

        expect(links.map(linkedPath)).toEqual(['src/a.ts', 'src/b.test.ts'])
    })

    it('does not link TLD-lookalike extensions in domains', () => {
        const nodes = transform('Reach example.org or foo.com for details')

        expect(nodes.some((node) => node.type === 'link')).toBe(false)
    })
})

// ── inlineCode autolinking (prong 2) ─────────────────────────────────────────

describe('remarkFilePathLinks — inlineCode', () => {
    it('links an inlineCode node whose whole value is a relative path', () => {
        const nodes = transformNodes([{ type: 'inlineCode', value: 'web/src/router.tsx' }])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe('web/src/router.tsx')
        // Preserves monospace by wrapping an inlineCode child.
        expect(link?.children?.[0]?.type).toBe('inlineCode')
        expect(link?.children?.[0]?.value).toBe('web/src/router.tsx')
    })

    it.each(['report.py', 'README.md:12'])(
        'leaves bare filename inlineCode %s untouched', (value) => {
            const nodes = transformNodes([{ type: 'inlineCode', value }])

            expect(nodes).toEqual([{ type: 'inlineCode', value }])
        }
    )

    it('links a .mmd inlineCode path', () => {
        const nodes = transformNodes([{ type: 'inlineCode', value: 'docs/flow.mmd' }])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('docs/flow.mmd')
    })

    it.each([
        'web/src/App.test.tsx',
        'web/vite.config.ts:10',
        'src/card.module.css',
        'src/.hidden/a.ts',
        'app/[...slug]/page.tsx',
        'app/routes/blog.posts.$slug.tsx'
    ])('links inlineCode path %s with more than one dot', (value) => {
        const nodes = transformNodes([{ type: 'inlineCode', value }])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe(value.replace(/:\d+$/, ''))
        expect(link?.children).toEqual([{ type: 'inlineCode', value }])
    })

    it.each([
        'C:\\Users\\dev\\project\\handoff.md',
        'D:/work/app/src/main.ts:12'
    ])('autolinks Windows absolute inlineCode path %s as hapi-file-candidate', (value) => {
        const nodes = transformNodes([{ type: 'inlineCode', value }])
        const link = nodes.find((node) => node.type === 'link')!
        const expected = value.replace(/:\d+(?::\d+)?$/, '')
        expect(link.url).toBe('hapi-file-candidate:' + encodeURIComponent(expected))
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.children?.[0]?.type).toBe('inlineCode')
        expect(link.children?.[0]?.value).toBe(value)
    })

    it.each([
        'npm run build',
        'str.split()',
        'Math.PI',
        'array.map',
        'const x = 1',
        'obj.property',
        'foo.unknownext'
    ])('leaves non-path inlineCode %s untouched', (value) => {
        const nodes = transformNodes([{ type: 'inlineCode', value }])
        expect(nodes.some((node) => node.type === 'link')).toBe(false)
        expect(nodes[0]?.type).toBe('inlineCode')
    })

    it('does not link unsafe paths inside inlineCode', () => {
        for (const value of ['/etc/passwd.sh', '~/secrets.env', '../escape.ts']) {
            const nodes = transformNodes([{ type: 'inlineCode', value }])
            expect(nodes.some((node) => node.type === 'link')).toBe(false)
        }
    })
})

// ── explicit markdown link rewriting (prong 3) ───────────────────────────────

describe('remarkFilePathLinks — explicit markdown links', () => {
    function linkNode(url: string, label = 'label'): TestNode {
        return { type: 'link', url, children: [{ type: 'text', value: label }] }
    }

    it('rewrites [label](relative/file.md) to a hapi-file link and keeps the label', () => {
        const nodes = transformNodes([linkNode('docs/foo.md', 'the docs')])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe('docs/foo.md')
        expect(link?.children?.[0]?.value).toBe('the docs')
    })

    it('still rewrites an explicit markdown link to a bare filename', () => {
        const nodes = transformNodes([linkNode('README.md:12', 'the readme')])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe('README.md')
        expect(link?.children?.[0]?.value).toBe('the readme')
    })

    it('rewrites a relative link with a line suffix, stripping it from the target', () => {
        const nodes = transformNodes([linkNode('web/src/router.tsx:42')])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('web/src/router.tsx')
    })

    it('rewrites ./ prefixed relative file links', () => {
        const nodes = transformNodes([linkNode('./diagram.mmd')])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('./diagram.mmd')
    })

    it('rewrites a relative link with a #fragment, stripping it from the target', () => {
        const nodes = transformNodes([linkNode('docs/foo.md#section')])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('docs/foo.md')
    })

    it('does not rewrite POSIX absolute file links (containment needs session cwd in <A>)', () => {
        const nodes = transformNodes([linkNode('/home/ada/coding/hapi/docs/a.md')])
        const link = nodes.find((n) => n.type === 'link')!
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe('/home/ada/coding/hapi/docs/a.md')
    })

    it.each([
        'C:\\Users\\dev\\project\\handoff.md',
        'D:/work/app/src/main.ts:12',
        'D:/outside/secret.ts#L1',
    ])('rewrites Windows absolute file link %s to hapi-file-candidate (not premature hapi-file)', (url) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        const withoutMeta = url.replace(/#.*$/, '').replace(/\?.*$/, '')
        const expectedPath = withoutMeta.replace(/:\d+(?::\d+)?$/, '')
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe('hapi-file-candidate:' + encodeURIComponent(expectedPath))
    })

    it.each([
        'https://example.com/a.md',
        'mailto:dev@example.com',
        'obsidian://open?file=a.md',
        '/abs/path.md',
        '/etc/passwd.sh',
        '~/home.md',
        '../escape.md',
        'foo:bar.md',
        '/settings',
        './relative-route',
        '#section'
    ])('does not rewrite non-file / unsafe link url %s', (url) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        // url is either untouched or still not a hapi-file target
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe(url)
    })
})

// ── standalone gate: rewriteExplicitLinks:false (file-preview surface) ────────
// The standalone renderer has no HappyChatContext, so a hapi-file: link would
// collapse to plain text. It disables explicit-link rewrite but keeps path
// and inlineCode autolinks (already inert on that surface, so no regression).

describe('remarkFilePathLinks — rewriteExplicitLinks:false', () => {
    function transformStandalone(children: TestNode[]): TestNode[] {
        const tree: TestNode = { type: 'root', children: [{ type: 'paragraph', children }] }
        remarkFilePathLinks({ rewriteExplicitLinks: false })(tree)
        return tree.children?.[0]?.children ?? []
    }

    it('leaves explicit markdown links untouched', () => {
        const nodes = transformStandalone([
            { type: 'link', url: 'docs/foo.md', children: [{ type: 'text', value: 'the docs' }] }
        ])
        const link = nodes.find((node) => node.type === 'link')!
        expect(link.url).toBe('docs/foo.md')
        expect(decodeFilePathHref(link.url as string)).toBeNull()
    })

    it('still autolinks directory paths in text and inlineCode', () => {
        const nodes = transformStandalone([
            { type: 'text', value: 'see docs/flow.mmd and ' },
            { type: 'inlineCode', value: 'web/src/router.tsx' }
        ])
        const links = nodes.filter((node) => node.type === 'link')
        expect(links.map(linkedPath)).toEqual(['docs/flow.mmd', 'web/src/router.tsx'])
    })
})
