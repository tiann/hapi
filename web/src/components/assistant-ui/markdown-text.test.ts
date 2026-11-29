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
    const tree = processor.runSync(processor.parse(markdown), { value: markdown })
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

describe('user message Markdown — Windows paths', () => {
    it.each([
        String.raw`D:\Project\ai-analyse\.front`,
        String.raw`C:\.config`,
        String.raw`c:/work\.config\.local`,
        String.raw`D:\_work\.front`,
        String.raw`D:\-work\.front`,
        String.raw`--path=D:\work\.front`,
        String.raw`--path=D:\_work\.config\.front`,
        String.raw`查看（D:\项目\.配置）`,
        String.raw`路径：D:\项目\.配置`,
        String.raw`Path:D:\work\.front`,
        String.raw`请检查，D:\Projects\demo\.front`,
        String.raw`config,D:\Projects\demo\.front`,
        String.raw`PATH=%PATH%;D:\repo\.tools`,
        String.raw`D:\repo\.front|E:\repo\.cache`,
        'D:\\repo\\`cache\\.front',
        String.raw`D:\repo\.front;E:\_work\.tools`,
        String.raw`See (D:\repo\)draft\.front)`,
        String.raw`See (D:\repo\draft)backup\.front)`,
        String.raw`Open (D:\repo\draft)backup+old\.front)`,
        String.raw`Compare "D:\Projects\demo\.front and E:\repo\.cache".`,
        String.raw`Compare 「D:\Projects\demo\.front and E:\_repo\.cache」.`,
        String.raw`(D:\repo\.front),(E:\repo\.cache)`,
        String.raw`D:\work\_cache\.front`,
        String.raw`D:\.front\_cache`,
        String.raw`D:\work\.front\_cache and --path=E:\_next\.front`,
    ])('keeps the backslash before dotted segments: %s', (path) => {
        expect(render(path, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${path}</p>`)
    })

    it('keeps ordinary Markdown escapes and code spans unchanged', () => {
        const markdown = 'Use \\. and \\* or `D:\\work\\.config`'
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            '<p>Use . and * or <code>D:\\work\\.config</code></p>'
        )
    })

    it.each([
        String.raw`D:_work\.front`,
        String.raw`D:\_work on its own`,
        String.raw`D:\-work and a separate \.`,
        String.raw`D:\_work and a separate \.`,
    ])('does not infer or restore a root separator outside a dotted absolute path: %s', (markdown) => {
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(render(markdown))
    })

    it('leaves existing automatic and explicit file links intact', () => {
        const markdown = String.raw`D:\work\test.md [docs](D:\work\.config\readme.md)`
        const html = render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toContain(`hapi-file-candidate:${encodeURIComponent(String.raw`D:\work\test.md`)}`)
        expect(html).toBe(render(markdown))
    })

    it('keeps an ordinary file link after a comma-separated restored path', () => {
        const restored = String.raw`D:\repo\.front`
        const file = String.raw`D:\repo\README.md`
        expect(render(`${restored},${file}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>${restored},<a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}</a></p>`
        )
    })

    it('keeps an ordinary relative file link after a comma-separated restored path', () => {
        const restored = String.raw`D:\repo\.front`
        const file = 'docs/README.md'
        expect(render(`${restored},${file}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>${restored},<a href="hapi-file:${encodeURIComponent(file)}">${file}</a></p>`
        )
    })

    it('leaves an escaped sentence period outside a wrapped list of restored paths', () => {
        const list = String.raw`(D:\repo\.front,E:\repo\.cache)`
        expect(render(String.raw`${list}\.`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${list}.</p>`)
    })

    it('keeps an ordinary file link in an adjacent path assignment', () => {
        const restored = String.raw`D:\repo\.front`
        const file = String.raw`E:\repo\README.md`
        expect(render(`src=${restored};dest=${file}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>src=${restored};dest=<a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}</a></p>`
        )
    })

    it('restores separate drive paths in adjacent assignments', () => {
        const markdown = String.raw`src=D:\repo\.front;dest=E:\_repo\.cache`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('does not mistake a path followed by quoted instructions for a spaced path', () => {
        const markdown = String.raw`Use the config (D:\repo\.front, or pick "Default").`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it.each([',(', ';dest=(('])('preserves a file link before an adjacent wrapped path (%s)', (separator) => {
        const file = String.raw`D:\repo\README.md`
        const restored = String.raw`D:\repo\.front`
        const closer = ')'.repeat(separator.endsWith('((') ? 2 : 1)
        expect(render(`${file}${separator}${restored}${closer}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p><a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}</a>${separator}${restored}${closer}</p>`
        )
    })

    it('does not absorb a neighboring UNC path into a drive path', () => {
        const file = String.raw`D:\repo\README.md`
        const unc = String.raw`\\server\share\.cache\notes.md`
        const markdown = `${file};${unc}`
        const html = render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toContain(`<a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}</a>;`)
        expect(html).toBe(render(markdown))
    })

    it('restores a long compact list of independently rooted paths', () => {
        const paths = Array.from({ length: 512 }, (_, i) => String.raw`D:\repo\.item${i}`)
        const markdown = paths.join(',')
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('preserves a file link immediately before a wrapped drive path', () => {
        const file = String.raw`D:\repo\README.md`
        const restored = String.raw`E:\repo\.front`
        expect(render(`${file}(${restored})`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p><a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}</a>(${restored})</p>`
        )
    })

    it('restores many wrapped path groups on the same line', () => {
        const group = String.raw`(D:\repo\.front,E:\repo\.cache)`
        const markdown = Array.from({ length: 512 }, () => group).join(',')
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('keeps an original relative file link inside an immediately adjacent wrapper', () => {
        const path = String.raw`D:\repo\.front`
        const file = 'docs/README.md'
        expect(render(`${path}(${file})`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>${path}(<a href="hapi-file:${encodeURIComponent(file)}">${file}</a>)</p>`
        )
    })

    it('keeps a long consecutive run of literal opening wrappers intact', () => {
        const markdown = String.raw`D:\repo\.front` + '('.repeat(16384)
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('keeps an original session citation inside an adjacent wrapper', () => {
        const path = String.raw`D:\repo\.front`
        const session = '/sessions/abc-def'
        expect(render(`${path}(${session})`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>${path}(<a href="${session}">${session}</a>)</p>`
        )
    })

    it('keeps a long run of escaped opening wrappers before a drive label intact', () => {
        const markdown = String.raw`D:\repo\.front` + '\\{'.repeat(8192) + 'C:label'
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('keeps an original file link after an em dash', () => {
        const path = String.raw`D:\repo\.front`
        const file = String.raw`E:\repo\README.md`
        expect(render(`${path}—${file}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>${path}—<a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}</a></p>`
        )
    })

    it('preserves a long custom URI query that contains a drive path', () => {
        const markdown = String.raw`obsidian://open?path=D:\repo\.front&value=` + 'a'.repeat(12000)
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(render(markdown))
    })

    it.each(['', ':12', ':12:3'])('preserves a file reference followed by an escaped prose period (%s)', (suffix) => {
        const file = String.raw`D:\repo\README.md`
        expect(render(`See ${file}${suffix}\\.`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>See <a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}${suffix}</a>.</p>`
        )
    })

    it('keeps a bracketed file reference clickable before an escaped period', () => {
        const file = String.raw`D:\repo\README.md`
        expect(render(`[${file}:12:3\\.]`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>[<a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}:12:3</a>.]</p>`
        )
    })

    it('restores a path immediately after an inline-math placeholder', () => {
        const path = String.raw`D:\repo\.front`
        const html = render(String.raw`\(x+1\)${path}`, MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toContain('class="katex"')
        expect(html).toContain(`${path}</p>`)
        expect(html).not.toMatch(/[\uE000-\uF8FF]/u)
    })

    it('does not close a single-quoted path at an apostrophe inside a directory name', () => {
        const markdown = String.raw`Open 'D:\repo\O'Brien\.front'`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('does not close a quoted path at a typographic apostrophe inside a directory name', () => {
        const markdown = String.raw`Open ‘D:\repo\O’Brien\.front’`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('restores a drive path enclosed in literal angle brackets', () => {
        const path = String.raw`D:\Projects\demo\.front`
        expect(render(`Open <${path}>`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>Open &#x3C;${path}></p>`)
    })

    it('only protects the original URI before adjacent inline math and a path', () => {
        const uri = 'obsidian://open?note=demo'
        const path = String.raw`D:\repo\.front`
        const html = render(String.raw`${uri},\(x+1\),${path}`, MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toContain(`<a href="${uri}">${uri}</a>,`)
        expect(html).toContain('class="katex"')
        expect(html).toContain(`,${path}</p>`)
    })

    it.each(['。', '：', '！', '？'])('keeps an original file link after CJK punctuation (%s)', (punctuation) => {
        const path = String.raw`D:\repo\.front`
        const file = String.raw`D:\repo\README.md`
        expect(render(`${path}${punctuation}${file}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>${path}${punctuation}<a href="hapi-file-candidate:${encodeURIComponent(file)}">${file}</a></p>`
        )
        expect(render(`配置${punctuation}${path}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>配置${punctuation}${path}</p>`)
    })

    it('renders a restored path as plain text rather than introducing a file link', () => {
        const path = String.raw`D:\_work\_cache\.env`
        expect(render(path, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${path}</p>`)
    })

    it('does not link the restored first word of an unquoted spaced path', () => {
        const markdown = String.raw`Open D:\_repo\.env files\README.md`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it.each([
        String.raw`D:\_work\.env.local`,
        String.raw`D:\work\.env\notes.unknown`,
        String.raw`D:\_work\.env:stream`,
        String.raw`D:\_work\.env#backup.md`,
        String.raw`D:\_work\.env%23backup.md`,
        String.raw`D:\_work\.env]`,
    ])('does not autolink a prefix of a restored path: %s', (path) => {
        expect(render(path, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${path}</p>`)
    })

    it.each(['.', ': then continue'])('keeps prose punctuation after a restored path as plain text (%s)', (suffix) => {
        const path = String.raw`D:\_work\.env`
        expect(render(`Open ${path}${suffix}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>Open ${path}${suffix}</p>`
        )
    })

    it('renders bracket-delimited inline math immediately after a restored path', () => {
        const path = String.raw`D:\work\.front`
        const html = render(String.raw`${path},\(x+1\)`, MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toContain(`${path},<span class="katex">`)
        expect(html).not.toMatch(/[\uE000-\uF8FF]/u)
    })

    it('does not split a multiline TeX placeholder at a restored path', () => {
        const path = String.raw`D:\work\.front`
        const html = render([String.raw`${path},\[`, 'x+1', String.raw`\]`].join('\n'), MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toContain(`<p>${path},</p>`)
        expect(html).toContain('class="katex-display"')
        expect(html).not.toMatch(/[\uE000-\uF8FF]/u)
    })

    it.each([
        ['(', ')'],
        ['（', '）'],
        ['《', '》'],
        ['“', '”'],
    ])('preserves a wrapped path without restoring escapes after its closing %s %s', (open, close) => {
        const path = String.raw`D:\work\(example)\.front`
        expect(render(`See ${open}${path}${close}\\.`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>See ${open}${path}${close}.</p>`)
    })

    it('keeps a restored path and its line suffix as plain text after a newline', () => {
        const path = String.raw`D:\_work\.config\notes.md`
        const html = render(`Windows path:\n${path}:12:3`, MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toBe(`<p>Windows path:<br>\n${path}:12:3</p>`)
    })

    it('leaves an explicit Markdown link and its label unchanged', () => {
        const markdown = `[${String.raw`D:\_work\.env`}](https://example.com/)`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(render(markdown))
    })

    it('leaves a bare URI with a Windows path query intact', () => {
        const markdown = String.raw`obsidian://open?path=D:\work\.front`
        const html = render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)
        expect(html).toBe(render(markdown))
        expect(html).toContain('obsidian://open?path=D:%5Cwork.front')
    })

    it('keeps an adjacent bare URI outside the restored path span', () => {
        const path = String.raw`D:\work\.front`
        const uri = 'obsidian://open?note=demo'
        expect(render(`${path},${uri}`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>${path},<a href="${uri}">${uri}</a></p>`
        )
    })

    it.each([
        ['"', '"'],
        ["'", "'"],
        ['“', '”'],
        ['「', '」'],
        ['『', '』'],
        ['(', ')'],
        ['（', '）'],
    ])('does not autolink a prefix of a wrapped path containing spaces (%s %s)', (open, close) => {
        const markdown = `Open ${open}${String.raw`D:\repo\.env files\README.md`}${close}`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(render(markdown))
    })

    it('does not confuse a quoted drive label with the start of a spaced path', () => {
        const markdown = String.raw`The error says "C: is offline. Try D:\Projects\demo\.front".`
        expect(render(markdown, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>${markdown}</p>`)
    })

    it('restores a quoted path without spaces without introducing a link', () => {
        const path = String.raw`D:\_work\.env`
        expect(render(`Open "${path}"`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(
            `<p>Open "${path}"</p>`
        )
    })

    it('does not truncate a restored filename ending in a literal comma', () => {
        const path = String.raw`D:\repo\src\.env,`
        expect(render(`Open ${path} then continue`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p>Open ${path} then continue</p>`)
    })

    it('keeps the existing Markdown structure around the path', () => {
        const path = String.raw`D:\work\.front`
        expect(render(`**${path}**`, MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(`<p><strong>${path}</strong></p>`)
        expect(render('```\n' + path + '\n```', MARKDOWN_PLUGINS_WITH_BREAKS)).toBe(render('```\n' + path + '\n```'))
    })

    it('does not change the assistant or standalone Markdown parse', () => {
        const markdown = String.raw`D:\work\.front`
        expect(render(markdown)).toBe(String.raw`<p>D:\work.front</p>`)
        expect(render(markdown, MARKDOWN_PLUGINS_STANDALONE_WITH_BREAKS)).toBe(render(markdown))
    })
})
