import { getToolPresentation } from '../../src/components/ToolCard/knownTools'

const cases: [Record<string, unknown>, string?, string?][] = [
    [{ command: 'git status --short' }],
    [{ command: 'bun test widgets', description: 'Check widgets' }],
    [{ command: 'ls -a', description: 'bash' }, 'Bash', 'List hidden files'],
    [{ command: 'pwd' }, 'pwd', 'pwd'],
    [{ cmd: 'cargo check', workdir: '/garden' }, 'exec_command'],
    [{ command: ['git', 'commit', '-m', "it's sunny; still", ''] }],
    [{ command: ['bash', '-lc', "echo 'hi'; git diff --stat"] }, 'CodexBash'],
    [{ command: `/bin/zsh -lc 'printf '"'"'green'"'"'; ls'` }, 'CodexBash'],
    [{ command: "sh -c 'echo one' two" }],
    [{ cmd: "bash -lc 'echo hi';ls", description: 'BaSh' }, 'functions.exec_command', 'Terminal'],
    [{ command: 'cat sky.md', command_actions: [{ type: 'read', path: '/sky.md', name: 'sky.md' }] }, 'CodexBash'],
    [{ command: 'bash -lc date', command_actions: [{ type: 'unknown', command: 'date -u' }] }, 'CodexBash'],
    [{ command: 'cd src && make test', cwd: '/other' }],
    [{ command: "cd 'blue sky'; ls", working_directory: '/garden' }],
    [{ command: 'cd /garden\ngit log', cwd: '/other' }],
    [{ command: 'cd "$ROOT" || exit; git status' }],
    [{ command: 'echo "$(printf "a;b")" && echo $((1 << 3)) # note\nls' }],
    [{ command: "python <<'END'\nimport math\nprint(math.pi)\nEND" }],
    [{ command: "echo 'unfinished\nls" }],
    [{ command: 'if test -e flag; then git push; fi; pwd; ls; cat notes; npm run build; git diff' }],
    [{ command: 'for x in 1234567890123456789🍐 orange yellow green blue indigo violet; do make "$x"; done' }],
    [{ command: 'for x in red orange yellow green blue indigo violet; do echo "$x"; done; git status' }],
    [{ command: 'ls; pwd; echo ready; git diff --stat; make test; timeout -k 9 5 git push; rm /tmp/leaf; git log' }],
    [{ command: 'set -e; ' + 'git diff --stat; '.repeat(10) + 'git reset --soft HEAD~1; bun test' }],
    [{ command: 'cat /garden/' + 'plants/'.repeat(16) + 'labels.txt; git status', description: 'Read labels' }],
    [{ command: 'cat ' + '🍐'.repeat(80) + '; git push' }],
    [{ command: 'echo a >log; cat log |\n sort; mkdir -p cache; cp log cache; git commit -am report; git push' }]
]

export function terminalCases() {
    const metadata = { path: '/garden', host: 'example' }
    return cases.map(([input, toolName = 'Bash', description = null]) => {
        function expected(narrowTerminal?: 'compact' | 'row') {
            const { title, subtitle, terminal } = getToolPresentation({
                input, toolName, description, metadata, narrowTerminal, result: null, childrenCount: 0
            })
            return { title, subtitle, directory: terminal!.directory }
        }
        return { input, toolName, description, basePath: metadata.path,
            wide: expected(), phone: expected('compact'), row: expected('row') }
    })
}
