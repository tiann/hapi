import { describe, expect, it } from 'vitest'
import { formatTerminalCommandTitle } from './terminalCommand'

function format(command: string, described = false) {
    return formatTerminalCommandTitle(command, described ? 72 : 144).text
}

describe('terminal command titles', () => {
    const setup = 'echo ' + 'starting '.repeat(20)

    it('keeps short commands, quoting and connectors intact', () => {
        expect(format('echo "a;b" &&\nls |& head & wait')).toBe('echo "a;b" && ls |& head & wait')
    })

    it('prefers important steps, keeping gaps, source order and the non-setup count', () => {
        expect(format('ls; bun test; rm /tmp/cache; git push; ' + setup, true)).toBe('bun test · git push +1')
    })

    it('ranks a whole loop by its body and shortens a long list', () => {
        const command = 'for x in ' + 'red blue '.repeat(20) + '; do\nrm "$x"; done && ls; pwd; bun test'
        expect(format(command, true)).toMatch(/^for x in .*…; do rm "\$x"; done · bun test \+1$/)
    })

    it('treats a loop that only prints as setup', () => {
        expect(format('for x in a b; do echo "$x"; done; ls; bun test; ' + setup, true)).toBe('ls; bun test')
    })

    it('ranks a hostile wrapper prefix in linear time', () => {
        expect(format('timeout ' + '-k '.repeat(5000)).length).toBeLessThanOrEqual(144)
    })

    it('never cuts an emoji in half when shortening a list', () => {
        const command = 'for x in ' + 'a'.repeat(19) + '🍐 more pears; do rm "$x"; done; ls; bun test; ' + setup
        expect(format(command)).toContain('a🍐…; do rm')
    })

    it('keeps function declarations together', () => {
        expect(format('f(){\nls; pwd; }; f')).toBe('f(){ ls; pwd; }; f')
    })

    it('hints at a lone heredoc but never splits its body into commands', () => {
        const script = "python <<'END'\nimport sys\nprint('a;b')\nEND"
        expect(format(script)).toBe("python <<'END' print('a;b') …")
        expect(format(script + '\nls')).toBe("python <<'END' …; ls")
    })

    it('requires an exact heredoc terminator', () => {
        expect(format('cat <<END\nEND \nbun test\nEND\nls')).toBe('cat <<END …; ls')
    })

    it('handles quotes inside substitutions and a heredoc ending at EOF', () => {
        const step = 'sed -n "$(rg -n "route(\'/fruit\'" api.ts | cut -d: -f1),+3p" api.ts'
        expect(format(step + '; cat <<END\n# notes\nmore')).toBe(step + '; cat <<END …')
    })

    it('keeps commit and push ahead of staging when only two steps fit', () => {
        expect(format('git add -A && git commit -m "Fruit" && git push; ' + setup, true))
            .toBe('git commit -m "Fruit" && git push +1')
    })

    it.each([
        ['echo ok;# git push\nls', 'echo ok; ls'],
        ['echo do\ngit push', 'echo do; git push'],
        ['echo $((1 << 2))\ngit push', 'echo $((1 << 2)); git push'],
        ['cat <&3; ls', 'cat <&3; ls'],
        ['cat <<\\END\nbun test\nEND\nls', 'cat <<\\END …; ls']
    ])('splits %j at real step boundaries', (script, title) => {
        expect(format(script)).toBe(title)
    })

    it('never treats a path that climbs out of /tmp as temporary', () => {
        expect(format('rm -rf /tmp/../fruit; ls; bun test; ' + setup, true)).toBe('rm -rf /tmp/../fruit · bun test +1')
    })

    it('looks through any order of wrappers and assignments', () => {
        expect(format('ls; timeout -k 9 5 env A=1 git push; bun test; ' + setup, true)).toBe('timeout -k 9 5 env A=1 git push; bun test +1')
    })

    it('falls back to the original prefix for broken quotes', () => {
        const script = 'ls && "unterminated; ' + setup
        expect(format(script)).toBe(script.slice(0, 144))
    })
})
