// Golden outputs of the web's realtime voice *context* formatters, for the
// Android protocol module's parity test
// (android/core/protocol/src/test/kotlin/.../voice/VoiceContextGoldenTest.kt).
//
// The web is the source of truth: this script imports the web's own modules
// (`web/src/realtime/hooks/contextFormatters.ts`,
// `web/src/realtime/hooks/voiceContextPlan.ts`) and records what they return
// for a fixed set of messages, sessions and pending requests. Nothing here
// re-implements the formatting; the Kotlin port is held to these bytes.
//
//   bun android/scripts/voice-context-golden.ts           (re)writes the golden file
//   bun android/scripts/voice-context-golden.ts --check   only compares it with what is on disk
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
    extractLastAssistantSpeakable,
    formatHistory,
    formatMessage,
    formatNewMessages,
    formatPermissionRequest,
    formatReadyEvent,
    formatSessionFull,
} from '../../web/src/realtime/hooks/contextFormatters'
import { buildSessionVoiceContextPlan } from '../../web/src/realtime/hooks/voiceContextPlan'
import { getFlavorLabel, isKnownFlavor } from '../../shared/src/flavors'

const here = dirname(fileURLToPath(import.meta.url))
const goldenPath = join(here, '..', 'core', 'protocol', 'src', 'test', 'resources', 'voice', 'context-golden.json')

type RawMessage = { id: string; seq: number | null; content: unknown }

const message = (id: string, seq: number | null, content: unknown): RawMessage => ({ id, seq, content })

// The message shapes `formatMessage` distinguishes.
const messages: { id: string; note: string; message: RawMessage }[] = [
    {
        id: 'user text array',
        note: 'a user turn: the array of text parts the CLI stores',
        message: message('m-user-text', 1, { role: 'user', content: [{ type: 'text', text: 'Fix the failing tests' }] }),
    },
    {
        id: 'agent text array',
        note: 'an agent turn is prefixed with the session agent label',
        message: message('m-agent-text', 2, { role: 'agent', content: [{ type: 'text', text: 'Running the suite now.' }] }),
    },
    {
        id: 'assistant role alias',
        note: '`assistant` normalizes to the same role as `agent`',
        message: message('m-assistant', 3, { role: 'assistant', content: [{ type: 'text', text: 'All green.' }] }),
    },
    {
        id: 'plain string content',
        note: 'content that is just a string',
        message: message('m-string', 4, { role: 'agent', content: 'Plain string content' }),
    },
    {
        id: 'unwrapped text object',
        note: 'content that is a single text block, not an array',
        message: message('m-text-object', 5, { role: 'user', content: { type: 'text', text: 'One block only' } }),
    },
    {
        id: 'tool use only',
        note: 'LIMITED_TOOL_CALLS: the tool name, never its arguments',
        message: message('m-tool', 6, { role: 'agent', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'bun test' } }] }),
    },
    {
        id: 'tool use unnamed',
        note: 'a tool call without a name still reads',
        message: message('m-tool-unnamed', 7, { role: 'agent', content: [{ type: 'tool_use', input: {} }] }),
    },
    {
        id: 'text and tool use',
        note: 'both parts, in order, joined by a blank line',
        message: message('m-mixed', 8, {
            role: 'agent',
            content: [
                { type: 'text', text: 'Let me check.' },
                { type: 'tool_use', name: 'Read', input: { path: '/repo/x' } },
            ],
        }),
    },
    {
        id: 'codex message payload',
        note: 'codex/stream-json agent message',
        message: message('m-codex-message', 9, { type: 'codex', data: { type: 'message', message: 'Codex says hello' } }),
    },
    {
        id: 'codex ready payload',
        note: 'codex runtime events are not speakable',
        message: message('m-codex-ready', 10, { type: 'codex', data: { type: 'ready' } }),
    },
    {
        id: 'codex tool call payload',
        note: 'codex tool-call events are not speakable',
        message: message('m-codex-tool', 11, { type: 'codex', data: { type: 'tool-call' } }),
    },
    {
        id: 'output wrapper assistant',
        note: '{ type: output, data: { type: assistant, message: { content } } }',
        message: message('m-output-assistant', 12, {
            type: 'output',
            data: { type: 'assistant', message: { content: [{ type: 'text', text: 'Wrapped assistant text' }] } },
        }),
    },
    {
        id: 'output wrapper user',
        note: 'the output wrapper also carries user turns',
        message: message('m-output-user', 13, {
            type: 'output',
            data: { type: 'user', message: { content: [{ type: 'text', text: 'Wrapped user text' }] } },
        }),
    },
    {
        id: 'nested data message envelope',
        note: 'the role envelope hides under `data.message`',
        message: message('m-nested', 14, { data: { message: { role: 'agent', content: [{ type: 'text', text: 'Nested envelope' }] } } }),
    },
    {
        id: 'empty text',
        note: 'nothing to say',
        message: message('m-empty', 15, { role: 'user', content: [{ type: 'text', text: '' }] }),
    },
    {
        id: 'non message content',
        note: 'an object with no speakable shape',
        message: message('m-object', 16, { role: 'user', content: { type: 'image', source: 'x' } }),
    },
    {
        id: 'no role envelope',
        note: 'a bare content array has no role: text parts of more than one item read as the user',
        message: message('m-no-role', 17, [{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }]),
    },
]

const sessionMetadata = (path: string | null, title: string | null) => ({
    id: 'sess_voice_1',
    metadata: {
        ...(path ? { path } : {}),
        ...(title ? { summary: { text: title } } : {}),
    },
})

const sessionCases = [
    {
        id: 'full session with title and path',
        raw: sessionMetadata('/repo', 'Ship P6d voice context'),
        messages: [
            message('m1', 1, { role: 'user', content: [{ type: 'text', text: 'Fix the failing tests' }] }),
            message('m2', 2, { role: 'agent', content: [{ type: 'text', text: 'Running the suite now.' }] }),
            message('m3', 3, { role: 'agent', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'bun test' } }] }),
        ],
    },
    {
        id: 'session without a title signal',
        raw: sessionMetadata('/repo', null),
        messages: [message('m1', 1, { role: 'user', content: [{ type: 'text', text: 'Hello' }] })],
    },
    {
        id: 'session without messages',
        raw: sessionMetadata('/repo', 'Empty so far'),
        messages: [],
    },
]

function agentLabelOf(raw: { metadata?: { flavor?: string } | null }): string {
    const flavor = raw.metadata?.flavor
    return isKnownFlavor(flavor) ? getFlavorLabel(flavor) : 'coding agent'
}

const permissions = [
    {
        id: 'with arguments',
        sessionId: 'sess_voice_1',
        requestId: 'req_allow_bash',
        toolName: 'Bash',
        arguments: { command: 'rm -rf build', cwd: '/repo' },
        agentLabel: 'Claude',
    },
    {
        id: 'without arguments',
        sessionId: 'sess_voice_1',
        requestId: 'req_unknown_tool',
        toolName: 'unknown',
        arguments: undefined,
        agentLabel: 'coding agent',
    },
]

const readyCases = [
    { id: 'with the agent last words', sessionId: 'sess_voice_1', lastAssistantText: 'All tests pass.' },
    { id: 'with untrimmed last words', sessionId: 'sess_voice_1', lastAssistantText: '  Padded.  ' },
    { id: 'without last words', sessionId: 'sess_voice_1', lastAssistantText: null },
]

const golden = {
    agentLabels: {
        claude: isKnownFlavor('claude') ? getFlavorLabel('claude') : 'coding agent',
        codex: isKnownFlavor('codex') ? getFlavorLabel('codex') : 'coding agent',
        unknown: isKnownFlavor('not-a-flavor') ? getFlavorLabel('not-a-flavor') : 'coding agent',
        missing: isKnownFlavor(null) ? getFlavorLabel(null) : 'coding agent',
    },
    messages: messages.map(({ id, note, message: raw }) => ({
        id,
        note,
        message: raw,
        expected: formatMessage(raw, 'Claude'),
    })),
    sessions: sessionCases.map(({ id, raw, messages: history }) => {
        const agentLabel = agentLabelOf(raw)
        return {
            id,
            session: {
                id: raw.id,
                projectPath: (raw.metadata as { path?: string }).path ?? null,
                title: (raw.metadata as { summary?: { text?: string } }).summary?.text ?? null,
            },
            agentLabel,
            messages: history,
            expected: {
                sessionFull: formatSessionFull(raw, history, agentLabel),
                history: formatHistory(raw.id, history, agentLabel),
                newMessages: formatNewMessages(raw.id, history, agentLabel),
                lastAssistantSpeakable: extractLastAssistantSpeakable(history),
                plan: buildSessionVoiceContextPlan(raw, history, agentLabel),
            },
        }
    }),
    permissions: permissions.map((entry) => ({
        id: entry.id,
        sessionId: entry.sessionId,
        requestId: entry.requestId,
        toolName: entry.toolName,
        arguments: entry.arguments,
        agentLabel: entry.agentLabel,
        expected: formatPermissionRequest(entry.sessionId, entry.requestId, entry.toolName, entry.arguments, entry.agentLabel),
    })),
    ready: readyCases.map((entry) => ({
        id: entry.id,
        sessionId: entry.sessionId,
        lastAssistantText: entry.lastAssistantText,
        expected: formatReadyEvent(entry.sessionId, entry.lastAssistantText),
    })),
}

const text = JSON.stringify(golden, null, 2) + '\n'

if (process.argv.includes('--check')) {
    const current = readFileSync(goldenPath, 'utf8')
    if (current !== text) {
        console.error('voice context golden is stale: re-run `bun android/scripts/voice-context-golden.ts`')
        process.exit(1)
    }
    console.log('voice context golden is up to date')
} else {
    writeFileSync(goldenPath, text)
    console.log(`wrote ${goldenPath}`)
}