import { describe, expect, it } from 'vitest'
import { unified, type PluggableList } from 'unified'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { toHtml } from 'hast-util-to-html'
import remarkBreaks from 'remark-breaks'
import remarkNonHttpsAutolink from '@/lib/remark-non-https-autolink'
import remarkStripCjkAutolink from '@/lib/remark-strip-cjk-autolink'
import remarkRepairTables from '@/lib/remark-repair-tables'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import {
    MARKDOWN_PLUGINS,
    MARKDOWN_PLUGINS_STANDALONE,
    MARKDOWN_PLUGINS_STANDALONE_WITH_BREAKS,
    MARKDOWN_PLUGINS_WITH_BREAKS,
    MARKDOWN_REHYPE_PLUGINS,
    isExternalHttpHref,
} from '@/components/assistant-ui/markdown-text'

describe('MARKDOWN_PLUGINS integration', () => {
    it('includes remarkNonHttpsAutolink', () => {
        expect(MARKDOWN_PLUGINS).toContain(remarkNonHttpsAutolink)
    })

    it('places remarkNonHttpsAutolink BEFORE remarkStripCjkAutolink so CJK strip sees new links', () => {
        const idxAutolink = MARKDOWN_PLUGINS.indexOf(remarkNonHttpsAutolink)
        const idxCjk = MARKDOWN_PLUGINS.indexOf(remarkStripCjkAutolink)
        expect(idxAutolink).toBeGreaterThan(0) // not first (remarkGfm is first)
        expect(idxAutolink).toBeLessThan(idxCjk) // autolink before CJK strip
    })

    it('keeps hard-break parsing scoped to opt-in user prompt rendering', () => {
        expect(MARKDOWN_PLUGINS).not.toContain(remarkBreaks)
        expect(MARKDOWN_PLUGINS_WITH_BREAKS).toContain(remarkBreaks)
    })

    it('places remarkCjkFriendly after remarkRepairTables, keeping remarkRepairTables immediately after remarkGfm', () => {
        const idxRepair = MARKDOWN_PLUGINS.indexOf(remarkRepairTables)
        const idxCjk = MARKDOWN_PLUGINS.indexOf(remarkCjkFriendly)
        expect(idxRepair).toBeGreaterThan(0) // not first (remarkGfm slot is first)
        expect(idxCjk).toBeGreaterThan(idxRepair)
    })

    it('renders bare filenames in prose and inline code without links', () => {
        expect(render('See report.py and `report.py`.')).toBe(
            '<p>See report.py and <code>report.py</code>.</p>'
        )
    })
})

describe('MARKDOWN_PLUGINS — CJK autolink boundaries', () => {
    it.each([
        [
            '预览：**http://192.168.20.187:58783/**（2026-11-29 前有效）',
            '<p>预览：<strong><a href="http://192.168.20.187:58783/">http://192.168.20.187:58783/</a></strong>（2026-11-29 前有效）</p>',
        ],
        [
            '预览 **http://a.b/x**，后续',
            '<p>预览 <strong><a href="http://a.b/x">http://a.b/x</a></strong>，后续</p>',
        ],
        [
            '见 http://a.b/x（说明）',
            '<p>见 <a href="http://a.b/x">http://a.b/x</a>（说明）</p>',
        ],
    ])('leaves punctuation and following prose outside the URL: %s', (markdown, expectedHtml) => {
        expect(render(markdown)).toBe(expectedHtml)
    })

    it('preserves balanced fullwidth brackets inside continuing paths', () => {
        const url = 'https://example.com/資料（改訂版）/索引'
        expect(render(url)).toBe(`<p><a href="${encodeURI(url)}">${url}</a></p>`)
    })

    it.each(['', '，後続'])('keeps a density suffix after balanced brackets before "%s"', (suffix) => {
        const url = 'https://example.com/images/ロゴ（白）@2x.png'
        expect(render(`${url}${suffix}`)).toBe(`<p><a href="${encodeURI(url)}">${url}</a>${suffix}</p>`)
    })

    it('closes emphasis before prose containing a query parameter', () => {
        const url = 'https://example.com/search?q=HAPI'
        expect(render(`**${url}**，可加&sort=new`)).toBe(
            `<p><strong><a href="${url}">${url}</a></strong>，可加&#x26;sort=new</p>`
        )
    })

    it('preserves punctuation in a query value before a terminal flag', () => {
        const url = 'https://example.com/download?file=売上，2026.pdf&download'
        expect(render(url)).toBe(
            `<p><a href="${encodeURI(url).replace('&', '&#x26;')}">${url.replace('&', '&#x26;')}</a></p>`
        )
    })

    it.each(['#details', '，後続', '#details，後続'])(
        'preserves a bare query flag before %s', (suffix) => {
            const url = 'https://example.com/download?file=売上，2026.pdf&download'
                + (suffix.startsWith('#') ? '#details' : '')
            const prose = suffix.endsWith('，後続') ? '，後続' : ''
            expect(render(`${url}${prose}`)).toBe(
                `<p><a href="${encodeURI(url).replaceAll('&', '&#x26;')}">${url.replaceAll('&', '&#x26;')}</a>${prose}</p>`
            )
        }
    )

    it.each([
        ['**', 'strong'], ['*', 'em'], ['__', 'strong'], ['_', 'em'], ['~~', 'del'],
    ])('preserves a bare query flag before closing %s', (marker, tag) => {
        const url = 'https://example.com/download?file=売上，2026.pdf&download'
        const link = `<a href="${encodeURI(url).replace('&', '&#x26;')}">${url.replace('&', '&#x26;')}</a>`
        for (const prose of ['', '，後続']) {
            expect(render(`${marker}${url}${marker}${prose}`)).toBe(`<p><${tag}>${link}</${tag}>${prose}</p>`)
        }
    })

    it('rejects an escaped closing run after a query flag', () => {
        const url = 'editor://open?file=売上'
        expect(render(String.raw`**${url}，2026.pdf&download\*\*，後続`)).toBe(
            `<p>**<a href="${encodeURI(url)}">${url}</a>，2026.pdf&#x26;download**，後続</p>`
        )
    })

    it('rejects a query flag ending in unpaired stars', () => {
        const url = 'https://example.com/download?file=売上'
        expect(render(`${url}，2026.pdf&download**，後続`)).toBe(
            `<p><a href="${encodeURI(url)}">${url}</a>，2026.pdf&#x26;download**，後続</p>`
        )
    })

    it.each(['', '，後続'])('keeps an encoded filename suffix before "%s"', (suffix) => {
        const url = 'https://example.com/images/ロゴ（白）%20final.png'
        const href = encodeURI(url).replace('%2520', '%20')
        expect(render(`${url}${suffix}`)).toBe(`<p><a href="${href}">${url}</a>${suffix}</p>`)
    })

    it('preserves balanced brackets before another query parameter', () => {
        const url = 'editor://open?file=資料（改訂版）&lang=ja'
        expect(render(`${url}，`)).toBe(
            `<p><a href="${encodeURI(url).replace('&', '&#x26;')}">${url.replace('&', '&#x26;')}</a>，</p>`
        )
    })

    it.each([
        'editor://open?file=売上，2026.md&line=12',
        'editor://open?file=売上。2026.md&line=12',
        'https://example.com/open?file=売上，2026.md&line=12',
        'editor://open?vault=Notes&file=売上，2026.md&line=12',
    ])('preserves punctuation in a query value before another parameter: %s', (url) => {
        const label = url.replaceAll('&', '&#x26;')
        const href = encodeURI(url).replaceAll('&', '&#x26;')
        expect(render(`${url}，後続`)).toBe(`<p><a href="${href}">${label}</a>，後続</p>`)
    })

    it.each([
        ['editor://open?file=売上，後続', 'editor://open?file=売上', '，後続'],
        ['editor://open?file=売上，後続#line&line=12', 'editor://open?file=売上', '，後続#line&line=12'],
        ['editor://open#file=売上，後続&line=12', 'editor://open#file=売上', '，後続&line=12'],
        ['https://example.com/売上，後続&line=12', 'https://example.com/売上', '，後続&line=12'],
    ])('keeps prose boundaries without a continuing query parameter: %s', (markdown, url, suffix) => {
        expect(render(markdown)).toBe(
            `<p><a href="${encodeURI(url)}">${url}</a>${suffix.replaceAll('&', '&#x26;')}</p>`
        )
    })

    it.each(['Note（第2版）', 'Note（第（2）版）'])(
        'preserves balanced brackets in a terminal query value: %s', (filename) => {
            const url = `editor://open?file=${filename}`
            const link = `<a href="${encodeURI(url)}">${url}</a>`
            expect(render(url)).toBe(`<p>${link}</p>`)
            expect(render(`${url}，`)).toBe(`<p>${link}，</p>`)
        }
    )

    it.each([
        ['**', 'strong'], ['__', 'strong'], ['*', 'em'], ['_', 'em'], ['~~', 'del'],
    ])('preserves balanced query brackets before closing %s markers', (delimiter, tag) => {
        for (const url of ['https://example.com/search?q=Note（第2版）', 'editor://open?file=Note（第2版）']) {
            expect(render(`${delimiter}${url}${delimiter}，`)).toBe(
                `<p><${tag}><a href="${encodeURI(url)}">${url}</a></${tag}>，</p>`
            )
        }
    })

    it.each([
        ['**', 'strong'], ['__', 'strong'], ['*', 'em'], ['_', 'em'], ['~~', 'del'],
    ])('preserves balanced path brackets before closing %s markers', (delimiter, tag) => {
        for (const url of ['https://example.com/releases/build（arm64）', 'http://example.com/releases/build（arm64）']) {
            expect(render(`${delimiter}${url}${delimiter}，`)).toBe(
                `<p><${tag}><a href="${encodeURI(url)}">${url}</a></${tag}>，</p>`
            )
        }
    })

    it.each(['）', '】'])('preserves a closing %s before sentence punctuation', (bracket) => {
        const url = `https://example.com/路径${bracket}`
        expect(render(`${url}，后续`)).toBe(`<p><a href="${encodeURI(url)}">${url}</a>，后续</p>`)
    })

    it('keeps a closing bracket outside a repaired emphasis wrapper', () => {
        const url = 'https://example.com/路径'
        expect(render(`**${url}**），后续`)).toBe(
            `<p><strong><a href="${encodeURI(url)}">${url}</a></strong>），后续</p>`
        )
    })

    it.each(['~', '~~'])('preserves unwrapped trailing %s in URL paths', (tildes) => {
        const url = `https://example.com/files/config${tildes}`
        expect(render(`${url}，`)).toBe(`<p><a href="${url}">${url}</a>，</p>`)
    })

    it('repairs matching strikethrough around a URL', () => {
        const url = 'https://example.com/files/config'
        expect(render(`~~${url}~~，后续`)).toBe(
            `<p><del><a href="${url}">${url}</a></del>，后续</p>`
        )
    })

    it.each(['。', '．', '｡'])('preserves %s between hostname labels', (separator) => {
        const url = `https://example${separator}com/docs`
        expect(render(url)).toBe(`<p><a href="${encodeURI(url)}">${url}</a></p>`)
        expect(render(`${url}，后续`)).toBe(`<p><a href="${encodeURI(url)}">${url}</a>，后续</p>`)
    })

    it.each(['。', '．', '｡'])('preserves a DNS name with an IPv4 prefix and %s', (separator) => {
        for (const suffix of ['社内.example/docs', '社内/docs', '社内?mode=1', '社内:443/docs']) {
            const url = `https://192.0.2.10${separator}${suffix}`
            expect(render(`${url}，`)).toBe(`<p><a href="${encodeURI(url)}">${url}</a>，</p>`)
        }
    })

    it.each(['。', '．', '｡'])('ends an IPv4 link before %s and following prose', (separator) => {
        for (const hostname of ['192.0.2.10', `192${separator}0${separator}2${separator}10`]) {
            const url = `http://${hostname}`
            expect(render(`预览 ${url}${separator}继续阅读`)).toBe(
                `<p>预览 <a href="${encodeURI(url)}">${url}</a>${separator}继续阅读</p>`
            )
            expect(render(`${url}/preview，`)).toBe(`<p><a href="${encodeURI(url)}/preview">${url}/preview</a>，</p>`)
        }
    })

    it.each(['。', '．', '｡'])('preserves hostname separator %s after a combining mark', (separator) => {
        const url = `https://cafe\u0301${separator}com/docs`
        expect(render(`${url}，`)).toBe(`<p><a href="${encodeURI(url)}">${url}</a>，</p>`)
    })

    it.each(['。', '．', '｡'])('preserves hostname separator %s after user information', (separator) => {
        for (const userinfo of ['alice', 'alice:secret', 'alice%40team']) {
            const url = `ssh://${userinfo}@dev${separator}example.com/repo`
            const href = `ssh://${userinfo}@dev${encodeURI(separator)}example.com/repo`
            expect(render(`${url}，`)).toBe(`<p><a href="${href}">${url}</a>，</p>`)
        }
    })

    it.each([
        'https://example.com/資料（改訂版）.pdf',
        'https://example.com/files/設計書（改訂版）（日本語）.pdf',
        'https://example.com/files/設計書（改訂版）【日本語】.pdf',
        'https://example.com/files/設計書（改訂版）【日本語】－最終.pdf',
        'https://example.com/資料（改訂版）-final.pdf',
        'https://example.com/files/資料（改訂版）－最終.pdf',
        'https://example.com/releases/build（arm64）－v2',
        'https://example.com/資料（改訂版）_v2.pdf',
        'https://example.com/releases/build（arm64）-v2',
        'https://example.com/releases/build（arm64）_v2',
        'https://example.com/releases/build（arm64）~rc1',
        'https://example.com/files/設計－改訂.pdf',
    ])('preserves filename punctuation in the complete destination: %s', (url) => {
        expect(render(url)).toBe(`<p><a href="${encodeURI(url)}">${url}</a></p>`)
        expect(render(`${url}，后续`)).toBe(`<p><a href="${encodeURI(url)}">${url}</a>，后续</p>`)
    })

    it.each([
        'https://example.com/reports/summary_',
        'http://example.com/reports/summary_',
        'editor://open?file=Summary_',
    ])('preserves a URL underscore before closing bold markers: %s', (url) => {
        expect(render(`**${url}**，后续`)).toBe(
            `<p><strong><a href="${url}">${url}</a></strong>，后续</p>`
        )
        expect(render(`**${url}**.，后续`)).toBe(
            `<p><strong><a href="${url}">${url}</a></strong>.，后续</p>`
        )
    })

    it('repairs emphasis after a table separator has been padded', () => {
        const markdown = '| A | B |\n| --- |\n| one | two |\n\n预览 **https://example.com/preview**，后续'
        expect(render(markdown)).toContain(
            '<p>预览 <strong><a href="https://example.com/preview">https://example.com/preview</a></strong>，后续</p>'
        )
    })

    it.each(['https://example.com/preview', 'editor://open?file=Note'])(
        'repairs emphasis after display math with an empty line: %s', (url) => {
            const markdown = ['\\[', 'a', '', '+ b', '\\]', '', `预览 **${url}**，后续`].join('\n')
            const html = render(markdown)
            expect(html).toContain('class="katex-display"')
            expect(html).toContain(`<p>预览 <strong><a href="${url}">${url}</a></strong>，后续</p>`)
        }
    )

    it('keeps escaped delimiters literal after display math with an empty line', () => {
        const markdown = ['\\[', 'a', '', '+ b', '\\]', '', String.raw`\*\*editor://open?file=Note**，后续`].join('\n')
        expect(render(markdown)).toContain(
            '<p>**<a href="editor://open?file=Note**">editor://open?file=Note**</a>，后续</p>'
        )
    })

    it.each(['https://example.com/notes', 'http://example.com/notes'])(
        'keeps intraword underscores literal around %s', (url) => {
            expect(render(`file__${url}__，`)).toBe(
                `<p>file__<a href="${url}__">${url}__</a>，</p>`
            )
        }
    )

    it('preserves trailing underscores in custom protocol destinations', () => {
        expect(render('editor://open?file=Notes_，')).toBe(
            '<p><a href="editor://open?file=Notes_">editor://open?file=Notes_</a>，</p>'
        )
    })

    it('keeps escaped opening delimiters literal', () => {
        expect(render(String.raw`\*\*editor://open?file=Note**，后续`)).toBe(
            '<p>**<a href="editor://open?file=Note**">editor://open?file=Note**</a>，后续</p>'
        )
    })

    it.each([
        String.raw`**editor://open?file=Note\*\*，`,
        '**editor://open?file=Note&#42;&#42;，',
    ])('keeps decoded closing markers literal: %s', (markdown) => {
        expect(render(markdown)).toBe(
            '<p>**<a href="editor://open?file=Note**">editor://open?file=Note**</a>，</p>'
        )
    })

    it('repairs unescaped custom protocol emphasis', () => {
        expect(render('**editor://open?file=Note**，后续')).toBe(
            '<p><strong><a href="editor://open?file=Note">editor://open?file=Note</a></strong>，后续</p>'
        )
    })

    it('repairs custom protocol emphasis when Markdown decodes an entity in the URI', () => {
        expect(render('**editor://open?vault=V&amp;file=Note**，后续')).toBe(
            '<p><strong><a href="editor://open?vault=V&#x26;file=Note">editor://open?vault=V&#x26;file=Note</a></strong>，后续</p>'
        )
    })

    it('repairs emphasis when a GFM label retains a raw entity', () => {
        expect(render('**https://example.com/search?q=R&amp;D**，')).toBe(
            '<p><strong><a href="https://example.com/search?q=R&#x26;amp;D">https://example.com/search?q=R&#x26;amp;D</a></strong>，</p>'
        )
    })

    it('keeps escaped delimiters literal when a custom URI contains an entity', () => {
        expect(render(String.raw`\*\*editor://open?vault=V&amp;file=Note**，后续`)).toBe(
            '<p>**<a href="editor://open?vault=V&#x26;file=Note**">editor://open?vault=V&#x26;file=Note**</a>，后续</p>'
        )
    })

    it('locates successive custom URIs with entities and escaped delimiters', () => {
        const markdown = String.raw`**editor://open?vault=V&amp;file=One**， \*\*editor://open?vault=V&amp;file=Two**，`
        expect(render(markdown)).toBe(
            '<p><strong><a href="editor://open?vault=V&#x26;file=One">editor://open?vault=V&#x26;file=One</a></strong>， **<a href="editor://open?vault=V&#x26;file=Two**">editor://open?vault=V&#x26;file=Two**</a>，</p>'
        )
    })

    it('locates the next URI after a repeated scheme and multiple entities', () => {
        const markdown = '**editor://open?label=AT&amp;T&amp;R&amp;D&amp;QA&amp;next=editor://copy**， **editor://open?file=Two**，'
        expect(render(markdown)).toBe(
            '<p><strong><a href="editor://open?label=AT&#x26;T&#x26;R&#x26;D&#x26;QA&#x26;next=editor://copy">editor://open?label=AT&#x26;T&#x26;R&#x26;D&#x26;QA&#x26;next=editor://copy</a></strong>， <strong><a href="editor://open?file=Two">editor://open?file=Two</a></strong>，</p>'
        )
    })

    it.each(['', 'AT&amp;T '])('repairs URI emphasis after inline math with prefix %s', (prefix) => {
        const html = render(String.raw`${prefix}\(x\) **editor://open?file=Note**，后续`)
        expect(html).toContain('class="katex"')
        expect(html).toContain(' <strong><a href="editor://open?file=Note">editor://open?file=Note</a></strong>，后续</p>')
    })

    it.each([
        String.raw`\(x\) \*\*editor://open?file=Note**，`,
        String.raw`\(x\) **editor://open?file=Note\*\*，`,
    ])('keeps escaped URI markers literal after inline math: %s', (markdown) => {
        expect(render(markdown)).toContain(
            ' **<a href="editor://open?file=Note**">editor://open?file=Note**</a>，</p>'
        )
    })

    it('leaves explicit links unchanged even when their label matches the URL', () => {
        expect(render('[http://a.b/x（说明）](http://a.b/x（说明）)')).toBe(
            '<p><a href="http://a.b/x%EF%BC%88%E8%AF%B4%E6%98%8E%EF%BC%89">http://a.b/x（说明）</a></p>'
        )
    })

    it('keeps CJK letters in bare URL paths linked', () => {
        expect(render('https://zh.wikipedia.org/wiki/中文')).toBe(
            '<p><a href="https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87">https://zh.wikipedia.org/wiki/中文</a></p>'
        )
    })
})

describe('MARKDOWN_PLUGINS — CJK emphasis flanking', () => {
    // CommonMark fails to close `**` when the closing delimiter run's inner
    // neighbor is punctuation and its outer neighbor is a CJK letter
    // (commonmark/commonmark-spec#650). remark-cjk-friendly repairs exactly
    // that class at parse time. All sentences below are synthetic.
    const pluginVariants = [
        ['default', MARKDOWN_PLUGINS],
        ['standalone', MARKDOWN_PLUGINS_STANDALONE],
        ['with breaks', MARKDOWN_PLUGINS_WITH_BREAKS],
        ['standalone with breaks', MARKDOWN_PLUGINS_STANDALONE_WITH_BREAKS],
    ] as const

    it.each(pluginVariants)(
        'closes emphasis runs before CJK particles that directly follow punctuation (%s)',
        (_, plugins) => {
            const cases = [
                // Korean particle after a closing parenthesis
                ['**속도 제한(시속 30km)**은 지켜야 합니다', '<strong>속도 제한(시속 30km)</strong>은 지켜야 합니다'],
                // Korean particle after a closing double quote
                ['**"먼저 확인하세요"**를 누르세요', '<strong>"먼저 확인하세요"</strong>를 누르세요'],
                // Korean particle after a closing single quote
                ["**'조용히 진행하세요'**해 주세요", "<strong>'조용히 진행하세요'</strong>해 주세요"],
                // Korean particle right after sentence-ending punctuation
                ['**먼저 저장하세요.**그 다음에 실행하세요', '<strong>먼저 저장하세요.</strong>그 다음에 실행하세요'],
                // Chinese particle after a full-width quote
                ['**“示例”**的说明如下', '<strong>“示例”</strong>的说明如下'],
                // Japanese particle after a corner bracket
                ['**「注意事項」**を読んでください', '<strong>「注意事項」</strong>を読んでください'],
            ] as const
            for (const [markdown, expectedHtml] of cases) {
                expect(render(markdown, plugins)).toContain(expectedHtml)
            }
        }
    )

    it('keeps already-working space-separated CJK emphasis unchanged', () => {
        expect(render('**속도 제한(시속 30km)** 을 지키세요')).toContain(
            '<strong>속도 제한(시속 30km)</strong> 을 지키세요'
        )
    })
})

describe('MARKDOWN_PLUGINS — Latin emphasis regressions', () => {
    // remark-cjk-friendly only alters runs adjacent to CJK text; Latin and
    // intraword emphasis must render exactly as before the plugin.
    it.each([
        ['plain **english emphasis** text', '<p>plain <strong>english emphasis</strong> text</p>'],
        ['foo**bar**baz', '<p>foo<strong>bar</strong>baz</p>'],
        ['**a**b', '<p><strong>a</strong>b</p>'],
        ['snake_case_name', '<p>snake_case_name</p>'],
        ['2*3*4', '<p>2<em>3</em>4</p>'],
    ])('renders %s unchanged', (markdown, expectedHtml) => {
        expect(render(markdown)).toBe(expectedHtml)
    })
})

function render(markdown: string, plugins: PluggableList = MARKDOWN_PLUGINS): string {
    const processor = unified()
        .use(remarkParse)
        .use(plugins)
        .use(remarkRehype)
        .use(MARKDOWN_REHYPE_PLUGINS)
    const tree = processor.runSync(processor.parse(markdown), markdown)
    return toHtml(tree as never)
}

describe('MARKDOWN_PLUGINS — GFM strikethrough', () => {
    const pluginVariants = [
        ['default', MARKDOWN_PLUGINS],
        ['standalone', MARKDOWN_PLUGINS_STANDALONE],
        ['with breaks', MARKDOWN_PLUGINS_WITH_BREAKS],
        ['standalone with breaks', MARKDOWN_PLUGINS_STANDALONE_WITH_BREAKS],
    ] as const

    it.each(pluginVariants)(
        'keeps a single tilde literal in terminal prompts (%s)',
        (_, plugins) => {
            const terminalPrompt = 'ims@ims-dev-1:~$ ls\ndev\nims@ims-dev-1:~$'
            const html = render(terminalPrompt, plugins)

            expect(html).not.toContain('<del>')
            expect(html).toContain('ims@ims-dev-1:~$ ls')
            expect(html).toContain('ims@ims-dev-1:~$')
            expect(render('status: ~~removed~~', plugins)).toContain('<del>removed</del>')
        }
    )
})

describe('MARKDOWN_PLUGINS — currency prose vs KaTeX', () => {
    // Regression: prose with multiple "$N" amounts must NOT be eaten by KaTeX.
    // remarkMath is configured with `singleDollarTextMath: false` so single
    // dollar signs are treated as literal text, matching GitHub markdown.

    it('does not render single-$ currency amounts as KaTeX math', () => {
        const md = "The plan is $200/mo and the bill is $80 — total $400 saved."
        const html = render(md)
        expect(html).not.toContain('class="katex"')
        expect(html).not.toContain('<math')
        expect(html).toContain('$200')
        expect(html).toContain('$80')
        expect(html).toContain('$400')
    })

    it('does not render the reported real-world prose as KaTeX', () => {
        // Lifted (paraphrased) from the bug report: paragraph with multiple
        // "$N" amounts and apostrophes that previously collapsed into a single
        // KaTeX block and stripped whitespace from the running text.
        const md = "Cursor's UI quotes the ratio: at least $400 of API usage on a $200 plan. That's 2:1."
        const html = render(md)
        expect(html).not.toContain('class="katex"')
        expect(html).not.toContain('<math')
        expect(html).toContain('$400')
        expect(html).toContain('$200')
    })

    it('still renders block math with $$...$$ on its own lines', () => {
        const md = "Before\n\n$$\nE = mc^2\n$$\n\nAfter"
        const html = render(md)
        expect(html).toContain('class="katex"')
    })
})

describe('isExternalHttpHref', () => {
    it('is true for http/https links', () => {
        expect(isExternalHttpHref('https://example.com')).toBe(true)
        expect(isExternalHttpHref('http://example.com/path?q=1#frag')).toBe(true)
        expect(isExternalHttpHref('HTTPS://Example.com')).toBe(true)
    })

    it('is false for relative/SPA hrefs', () => {
        expect(isExternalHttpHref('/settings')).toBe(false)
        expect(isExternalHttpHref('./foo')).toBe(false)
        expect(isExternalHttpHref('#section')).toBe(false)
        expect(isExternalHttpHref('?q=1')).toBe(false)
        expect(isExternalHttpHref('/path:colon')).toBe(false)
    })

    it('is false for non-http(s) schemes', () => {
        expect(isExternalHttpHref('mailto:a@b.com')).toBe(false)
        expect(isExternalHttpHref('vscode://file/foo')).toBe(false)
        expect(isExternalHttpHref('javascript:alert(1)')).toBe(false)
    })

    it('is false for Windows drive paths (single-letter scheme, not http/https)', () => {
        expect(isExternalHttpHref('C:\\Users\\ian\\file.txt')).toBe(false)
    })

    it('is false for empty/nullish input', () => {
        expect(isExternalHttpHref('')).toBe(false)
        expect(isExternalHttpHref(null)).toBe(false)
        expect(isExternalHttpHref(undefined)).toBe(false)
    })
})
