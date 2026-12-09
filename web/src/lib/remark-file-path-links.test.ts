import { describe, expect, it } from 'vitest'
import { decodeFilePathCandidateHref, decodeFilePathHref, remarkFilePathLinks } from '@/lib/remark-file-path-links'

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

    it('links image and markdown filenames for preview', () => {
        const nodes = transform('See screenshot.png and README.md')
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map(linkedPath)).toEqual(['screenshot.png', 'README.md'])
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

    it('links newly allowlisted diagram/doc/config extensions', () => {
        const nodes = transform('See docs/diagram.mmd, arch.puml, notes.rst, data.csv and app.ini')
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map(linkedPath)).toEqual([
            'docs/diagram.mmd',
            'arch.puml',
            'notes.rst',
            'data.csv',
            'app.ini'
        ])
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

    it('links a bare filename inlineCode and strips line suffix from target', () => {
        const nodes = transformNodes([{ type: 'inlineCode', value: 'README.md:12' }])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe('README.md')
        expect(link?.children?.[0]?.value).toBe('README.md:12')
    })

    it('links a .mmd inlineCode path', () => {
        const nodes = transformNodes([{ type: 'inlineCode', value: 'docs/flow.mmd' }])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('docs/flow.mmd')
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
        'D:/3d/foo%20bar.md',
    ])('rewrites Windows absolute file link %s to hapi-file-candidate (not premature hapi-file)', (url) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        const withoutMeta = url.replace(/#.*$/, '').replace(/\?.*$/, '')
        const expectedPath = decodeURIComponent(withoutMeta).replace(/:\d+(?::\d+)?$/, '')
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe('hapi-file-candidate:' + encodeURIComponent(expectedPath))
    })

    it.each([
        ['file:///D:/3d/result.json', 'D:/3d/result.json'],
        ['file:///D:/3d/foo%20bar/preview.png#L10', 'D:/3d/foo bar/preview.png'],
        ['file://localhost/C:/Users/dev/docs/handoff.md:12:4', 'C:/Users/dev/docs/handoff.md'],
        ['file:///D:/3d/report%2520draft.md', 'D:/3d/report%20draft.md'],
    ])('rewrites local Windows file URI %s to hapi-file-candidate', (url, expectedPath) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe('hapi-file-candidate:' + encodeURIComponent(expectedPath))
    })

    it('decodes hapi-file-candidate payloads exactly once while normalizing scheme bypasses', () => {
        expect(
            decodeFilePathCandidateHref('hapi-file-candidate:' + encodeURIComponent('D:/3d/report%20draft.md'))
        ).toBe('D:/3d/report%20draft.md')
        expect(
            decodeFilePathCandidateHref('hapi%2Dfile%2Dcandidate:' + encodeURIComponent('D:/3d/report%20draft.md'))
        ).toBe('D:/3d/report%20draft.md')
        expect(decodeFilePathCandidateHref('hapi-file-candidate:')).toBeNull()
        expect(decodeFilePathCandidateHref('hapi-file-candidate:D:/3d/%ZZbad.md')).toBeNull()
    })

    it('marks local POSIX file URIs as candidates for workspace checks', () => {
        const nodes = transformNodes([linkNode('file:///home/ada/coding/hapi/docs/a.md#section')])
        const link = nodes.find((node) => node.type === 'link')!
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(decodeFilePathCandidateHref(link.url as string)).toBe('/home/ada/coding/hapi/docs/a.md')
    })

    it.each([
        ['file:///home/ada/coding/hapi/docs/report%23draft.md', '/home/ada/coding/hapi/docs/report%23draft.md'],
        ['file:///home/ada/coding/hapi/docs/report%3Fdraft.md', '/home/ada/coding/hapi/docs/report%3Fdraft.md'],
        ['file:///home/ada/coding/hapi/docs/report%25draft.md', '/home/ada/coding/hapi/docs/report%25draft.md'],
        ['file:///home/ada/coding/hapi/docs/report%23draft.md#section', '/home/ada/coding/hapi/docs/report%23draft.md'],
    ])('preserves encoded delimiters when unwrapping local POSIX file URI %s', (url, expectedHref) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(decodeFilePathCandidateHref(link.url as string)).toBe(decodeURIComponent(expectedHref))
    })

    it.each([
        'file://remote-server/share/a.md',
        'file:///D:/3d/unknown.bin',
        'file:///D:/3d/%ZZbad.md',
    ])('leaves unsafe or non-allowlisted file URI %s untouched', (url) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        expect(link.url).toBe(url)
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
// collapse to plain text. It disables explicit-link rewrite but keeps bare-path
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

    it('still autolinks bare paths and inlineCode', () => {
        const nodes = transformStandalone([
            { type: 'text', value: 'see docs/flow.mmd and ' },
            { type: 'inlineCode', value: 'web/src/router.tsx' }
        ])
        const links = nodes.filter((node) => node.type === 'link')
        expect(links.map(linkedPath)).toEqual(['docs/flow.mmd', 'web/src/router.tsx'])
    })
})
