// Golden outputs of the web's voice personality prompt composition, for the
// Android protocol module's parity tests
// (android/core/protocol/src/test/kotlin/.../voice/VoicePersonalityGoldenTest.kt).
//
// The web is the source of truth: this script imports the web's own modules
// (`shared/src/voicePersonality.ts`, `voicePromptLayers.ts`, `voice.ts` and
// `web/src/lib/voicePersonalitySession.ts`) and records what they return for a
// fixed set of preferences, languages and backends. Nothing here re-implements
// the composition; the Kotlin port is held to these bytes.
//
//   bun android/scripts/voice-personality-golden.ts           (re)writes the golden file
//   bun android/scripts/voice-personality-golden.ts --check   only compares it with what is on disk
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import {
    VOICE_PERSONALITY_PRESETS,
    getDefaultVoiceSystemPrompt,
    isDefaultVoicePersonality,
    parseVoicePersonalityPreferences,
    resolveComposedVoiceSystemPrompt,
    truncateUtf8ByteLength,
    utf8ByteLength,
    type VoiceBackendKind,
    type VoicePersonalityPreferences,
} from '../../shared/src/voicePersonality'
import { VOICE_PLATFORM_FIXTURES, getVoicePlatformFixturesPreview } from '../../shared/src/voicePromptLayers'
import { VOICE_SYSTEM_PROMPT, buildVoiceLanguageBlock } from '../../shared/src/voice'
import {
    encodeVoiceSystemPromptForProxy,
    truncatePromptForProxy,
} from '../../web/src/lib/voicePersonalitySession'

type Json = Record<string, unknown> | null | undefined

export interface GoldenComposeCase {
    id: string
    prefs: Json
    language?: string
    backend?: VoiceBackendKind
    expected: {
        isDefault: boolean
        prompt: string
        truncated: boolean
        wireBytes: number
        proxyEncoded: string
    }
}

export interface GoldenModel {
    /** The backend ids the web's `VoiceBackendKind` names. */
    backendIds: VoiceBackendKind[]
    cases: GoldenComposeCase[]
    bundledSystemPrompt: string
    defaultVoiceSystemPrompt: Record<string, string>
    languageBlocks: Record<string, string>
    presets: Record<string, { labelKey: string; descriptionKey: string; promptAddition: string }>
    utf8ByteLength: Record<string, number>
    truncateUtf8ByteLength: { id: string; text: string; maxBytes: number; expected: string }[]
    truncatePromptForProxy: { id: string; text: string; expected: string; expectedBytes: number }[]
    parse: { id: string; raw: Json; expected: VoicePersonalityPreferences }[]
    fixturesPreview: Record<string, string>
    fixturesPrefix: string
}

const backendIds: VoiceBackendKind[] = ['elevenlabs', 'gemini-live', 'qwen-realtime']

function prefs(overrides: Json): VoicePersonalityPreferences {
    return parseVoicePersonalityPreferences(overrides)
}

function composeCase(id: string, raw: Json, language?: string, backend?: VoiceBackendKind): GoldenComposeCase {
    const resolved = prefs(raw)
    const composed = resolveComposedVoiceSystemPrompt(resolved, { language, backend })
    return {
        id,
        prefs: raw ?? null,
        language,
        backend,
        expected: {
            isDefault: isDefaultVoicePersonality(resolved),
            prompt: composed.prompt,
            truncated: composed.truncated,
            wireBytes: composed.wireBytes,
            proxyEncoded: encodeVoiceSystemPromptForProxy(truncatePromptForProxy(composed.prompt)),
        },
    }
}

function buildModel(): GoldenModel {
    const cases: GoldenComposeCase[] = [
        composeCase('defaults-gemini-auto'),
        composeCase('defaults-gemini-en', {}, 'en'),
        composeCase('defaults-gemini-zh', {}, 'zh', 'gemini-live'),
        composeCase('defaults-qwen-zh-CN', {}, 'zh-CN', 'qwen-realtime'),
        composeCase('defaults-elevenlabs-pt-br', {}, 'pt-br', 'elevenlabs'),
        composeCase('defaults-elevenlabs-auto', {}, undefined, 'elevenlabs'),
        composeCase('defaults-gemini-en-US-unknown-code', {}, 'en-US'),
        composeCase('defaults-gemini-ru', {}, 'ru'),
        composeCase('pirate-character', { character: 'You are a pirate. Arr.' }, 'en'),
        composeCase(
            'identity-and-character-nbsp-padded',
            {
                identity: '\u00A0# Identity\n\nYou are the overseer.\u00A0',
                character: '  Calm and terse.\u00A0 ',
            },
            'en',
        ),
        composeCase('preset-warm-empty-character', { preset: 'warm' }, 'en'),
        composeCase('preset-warm-explicit-character', { preset: 'warm', character: 'Speak like a navigator.' }, 'en'),
        composeCase('preset-calm-zh', { preset: 'calm' }, 'zh'),
        composeCase('preset-direct-brief-ja', { preset: 'direct', responseLength: 'brief' }, 'ja'),
        composeCase('preset-custom-detailed', { preset: 'custom', responseLength: 'detailed' }, 'en'),
        composeCase('response-length-detailed-defaults', { responseLength: 'detailed' }),
        composeCase('legacy-monolith-en', { systemPrompt: `  ${VOICE_SYSTEM_PROMPT}  ` }, 'en'),
        composeCase('legacy-monolith-zh', { systemPrompt: VOICE_SYSTEM_PROMPT }, 'zh'),
        composeCase('legacy-override-with-identity', {
            systemPrompt: `${VOICE_SYSTEM_PROMPT}\n\n# Extra rule\n\nBe brief.`,
            identity: '# Identity\n\nYou are Ada.',
        }, 'en'),
        composeCase('legacy-override-with-character', {
            systemPrompt: `${VOICE_SYSTEM_PROMPT}\n\n# Extra rule`,
            character: 'You are a pirate.',
        }, 'zh'),
        composeCase('huge-identity-eleven-truncated', { identity: `${'é'.repeat(9_000)}x` }, 'en', 'elevenlabs'),
        composeCase('huge-character-emoji-eleven-truncated', { character: '🎙️'.repeat(3_000) }, undefined, 'elevenlabs'),
        composeCase('huge-character-emoji-gemini-untruncated', { character: '🎙️'.repeat(3_000) }, undefined, 'gemini-live'),
        composeCase('lone-surrogate-identity', { identity: '\uD83D You are Ada \uDC00' }, 'en'),
        composeCase('crlf-and-tabs-in-character', { character: 'Line one.\r\n\tLine two.\r\n' }, 'en'),
    ]

    const parseCases: { id: string; raw: Json }[] = [
        { id: 'null', raw: null },
        { id: 'empty', raw: {} },
        { id: 'legacy-customPrompt', raw: { customPrompt: 'Call me G.' } },
        { id: 'legacy-customPrompt-with-character', raw: { customPrompt: 'Call me G.', character: 'Pirate.' } },
        { id: 'legacy-note-systemPrompt', raw: { systemPrompt: 'You are a pirate. Arr.' } },
        { id: 'legacy-monolith-systemPrompt', raw: { systemPrompt: VOICE_SYSTEM_PROMPT } },
        { id: 'legacy-partial-monolith', raw: { systemPrompt: `${VOICE_SYSTEM_PROMPT.slice(0, 200)}\n\n# More` } },
        { id: 'legacy-override-kept', raw: { systemPrompt: `${VOICE_SYSTEM_PROMPT}\n\n# Extra`, identity: '', character: '' } },
        { id: 'unknown-preset', raw: { preset: 'nope' } },
        { id: 'unknown-response-length', raw: { responseLength: 'epic' } },
        { id: 'identity-capped', raw: { identity: 'x'.repeat(9_000) } },
        { id: 'character-capped', raw: { character: 'y'.repeat(17_000) } },
        { id: 'sliders-clamped', raw: { preset: 'custom', elevenLabs: { stability: 1.5, similarity_boost: -0.2, style: 0.25, speed: 0.1, use_speaker_boost: true } } },
        { id: 'sliders-camelCase-and-junk', raw: { elevenLabs: { stability: 'abc', similarityBoost: '0.9', style: null, speed: 2, useSpeakerBoost: 1 } } },
        { id: 'gemini-affective-false', raw: { gemini: { affective_dialog: false } } },
        { id: 'gemini-affective-camelCase-false', raw: { gemini: { affectiveDialog: false } } },
        { id: 'gemini-affective-string-false', raw: { gemini: { affective_dialog: 'false' } } },
        { id: 'gemini-affective-true', raw: { gemini: { affective_dialog: true } } },
        { id: 'non-object-fields', raw: { identity: 5, character: ['a'], systemPrompt: { x: 1 }, elevenLabs: 'x', gemini: 3 } },
        { id: 'full', raw: { preset: 'warm', identity: 'Ada', character: 'Terse.', responseLength: 'brief', gemini: { affective_dialog: false } } },
    ]

    const truncateUtf8Cases = [
        { id: 'emoji-within-budget', text: 'hello 🎙️ world', maxBytes: 4_000 },
        { id: 'ascii-huge-100', text: 'z'.repeat(50_000), maxBytes: 100 },
        { id: 'chinese-budget-smaller-than-suffix', text: '中'.repeat(100), maxBytes: 10 },
        { id: 'zero-budget', text: 'abc', maxBytes: 0 },
        { id: 'negative-budget', text: 'abc', maxBytes: -5 },
        { id: 'chinese-cut', text: '中'.repeat(1_000), maxBytes: 1_000 },
        { id: 'mixed-cut', text: 'ab🎙️cd中'.repeat(300), maxBytes: 2_000 },
    ]

    const proxyCases = [
        { id: 'short', text: 'Hello, 世界' },
        { id: 'exactly-9000-ascii', text: 'z'.repeat(9_000) },
        { id: '9001-ascii', text: 'z'.repeat(9_001) },
        { id: 'aligned-chinese', text: '中'.repeat(4_000) },
        { id: 'mid-character-cut', text: `z${'中'.repeat(4_499)}` },
        { id: 'emoji-cut', text: '🎙️'.repeat(4_000) },
        { id: 'lone-surrogate', text: '\uD83Dabc' },
    ]

    const presets = Object.fromEntries(
        VOICE_PERSONALITY_PRESETS.map((p) => [p.id, { labelKey: p.labelKey, descriptionKey: p.descriptionKey, promptAddition: p.promptAddition }])
    )

    return {
        backendIds,
        cases,
        bundledSystemPrompt: VOICE_SYSTEM_PROMPT,
        defaultVoiceSystemPrompt: {
            none: getDefaultVoiceSystemPrompt(),
            en: getDefaultVoiceSystemPrompt('en'),
            zh: getDefaultVoiceSystemPrompt('zh'),
        },
        languageBlocks: {
            auto: buildVoiceLanguageBlock(undefined),
            en: buildVoiceLanguageBlock('en'),
            zh: buildVoiceLanguageBlock('zh'),
            'zh-TW': buildVoiceLanguageBlock('zh-TW'),
            'pt-br': buildVoiceLanguageBlock('pt-br'),
            xx: buildVoiceLanguageBlock('xx'),
        },
        presets,
        utf8ByteLength: Object.fromEntries(
            Object.entries({
                empty: '',
                ascii: 'hello',
                'two-byte': 'é',
                'three-byte': '中',
                'emoji-pair': '🎙️',
                'lone-high-surrogate': '\uD83D',
                'lone-low-surrogate': '\uDE00',
                'two-lone-surrogates': '\uD83D\uDE00'.split('').join('\u0000'),
                mixed: 'hello 🎙️ world',
            }).map(([id, text]) => [id, utf8ByteLength(text)])
        ),
        truncateUtf8ByteLength: truncateUtf8Cases.map((c) => ({ ...c, expected: truncateUtf8ByteLength(c.text, c.maxBytes) })),
        truncatePromptForProxy: proxyCases.map((c) => ({
            ...c,
            expected: truncatePromptForProxy(c.text),
            expectedBytes: utf8ByteLength(truncatePromptForProxy(c.text)),
        })),
        parse: parseCases.map((c) => ({ ...c, expected: parseVoicePersonalityPreferences(c.raw) })),
        fixturesPreview: {
            full: getVoicePlatformFixturesPreview(),
            forty: getVoicePlatformFixturesPreview(40),
            zero: getVoicePlatformFixturesPreview(0),
            beyond: getVoicePlatformFixturesPreview(1_000_000),
        },
        fixturesPrefix: VOICE_PLATFORM_FIXTURES.slice(0, 40),
    }
}

const here = dirname(fileURLToPath(import.meta.url))
const target = resolve(here, '../core/protocol/src/test/resources/voice/personality-golden.json')
const model = buildModel()
const text = `${JSON.stringify(model, null, 2)}\n`

if (process.argv.includes('--check')) {
    if (!existsSync(target)) {
        console.error(`voice personality golden missing: ${target}`)
        process.exit(1)
    }
    const current = readFileSync(target, 'utf8')
    if (current !== text) {
        console.error('voice personality golden is stale: run `bun android/scripts/voice-personality-golden.ts`')
        process.exit(1)
    }
    console.log('voice personality golden is up to date')
} else {
    writeFileSync(target, text)
    console.log(`wrote ${target} (${model.cases.length} compose cases)`)
}
