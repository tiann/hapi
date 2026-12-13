// Design tokens for the native clients, taken from the web client. The web
// client is the source of truth: the built-in themes are read from its
// stylesheet, the color-theme presets are produced by its own
// `applyColorTheme()`, and the palette colors the web names by utility
// (`bg-amber-500`) are read from the Tailwind it has installed — nothing here
// re-implements web color math but the oklch → sRGB conversion, which a test
// pins to what Chrome paints.
//
// `bun run gen:tokens` (repo root) writes two files from one model:
//   shared/tokens/hapi-tokens.json                      every theme, tool-readable
//   android/.../ui/theme/HapiTokens.kt                  the built-in themes and the palette, as Compose colors
// `bun run gen:tokens --check` only compares them with what is on disk.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Scheme = 'light' | 'dark' | 'oled'
export type PresetScheme = 'light' | 'dark'
/** Token name (the CSS custom property without `--app-`) → `#rrggbb` or `#rrggbbaa`. */
export type TokenValues = Record<string, string>

export interface TokenModel {
    /** The built-in themes, as a browser resolves them outside Telegram. */
    default: Record<Scheme, TokenValues>
    /** What `applyColorTheme()` sets on top of the built-in theme, per color theme. */
    presets: Record<string, Record<PresetScheme, TokenValues>>
    /** Swatches of the color-theme picker. */
    previews: Record<string, { light: string; dark: string; accent: string }>
    /**
     * Tailwind palette colors the native clients paint where the web names a
     * palette color by utility instead of a theme token (`bg-amber-500`): the
     * utility's suffix → sRGB hex. The same in every theme.
     */
    palette: TokenValues
}

const TOKEN_PREFIX = '--app-'
export const DEFAULT_THEME = 'default'
const SCHEMES: readonly Scheme[] = ['light', 'dark', 'oled']
const PRESET_SCHEMES: readonly PresetScheme[] = ['light', 'dark']

type ColorThemeModule = typeof import('../../src/hooks/useColorTheme')

// ---------------------------------------------------------------- locations --

/** `web/`, the package this script belongs to. */
function webDir(): string {
    const candidates: string[] = []
    // A real file URL under Bun; Vitest's jsdom transform rewrites it, so
    // `process.cwd()` (the package root, as `src/chat/fixtures.test.ts` relies
    // on) is the fallback.
    if (import.meta.url.startsWith('file:')) candidates.push(resolve(dirname(fileURLToPath(import.meta.url)), '../..'))
    candidates.push(process.cwd())
    for (const dir of candidates) {
        if (existsSync(join(dir, 'src/index.css')) && existsSync(join(dir, 'src/hooks/useColorTheme.ts'))) return dir
    }
    throw new Error('run from the web package (repo root: `bun run gen:tokens`, or `cd web && bun scripts/generate-tokens.ts`)')
}

/** The stylesheet the built-in themes are read from. */
export function stylesheetPath(): string {
    return join(webDir(), 'src/index.css')
}

export function tokenPaths(): { json: string; kotlin: string } {
    const root = resolve(webDir(), '..')
    return {
        json: join(root, 'shared/tokens/hapi-tokens.json'),
        kotlin: join(root, 'android/app/src/main/kotlin/app/hapi/companion/ui/theme/HapiTokens.kt'),
    }
}

// -------------------------------------------------------------------- colors --

/** `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()` or `transparent` → `#rrggbb` / `#rrggbbaa`. */
export function normalizeColor(value: string): string {
    const v = value.trim().toLowerCase()
    if (v === 'transparent') return '#00000000'
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(v)
    if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`
    if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(v)) return v
    const functional = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v)
    if (functional) {
        const channel = (decimal: string): string => {
            const n = Number(decimal)
            if (n > 255) throw new Error(`color channel out of range: ${value}`)
            return n.toString(16).padStart(2, '0')
        }
        const alpha = functional[4] === undefined ? 255 : Math.round(Number(functional[4]) * 255)
        if (!(alpha >= 0 && alpha <= 255)) throw new Error(`alpha out of range: ${value}`)
        const rgb = channel(functional[1]!) + channel(functional[2]!) + channel(functional[3]!)
        // Opaque colors stay 6 digits; Compose quantizes float alpha the same way
        // (`(a * 255).roundToInt()`), so a Kotlin `copy(alpha = 0.1f)` equals `…1a` here.
        return `#${rgb}${alpha === 255 ? '' : alpha.toString(16).padStart(2, '0')}`
    }
    throw new Error(`not a color: ${value}`)
}

function isColor(value: string): boolean {
    return /^(#[0-9a-f]{3}([0-9a-f]{3})?([0-9a-f]{2})?|rgba?\(|transparent$)/i.test(value.trim())
}

// ------------------------------------------------------- built-in theme blocks --

/** Yields the body of every `{ … }` that follows `selector` in `css`. */
function* blocksAfter(css: string, selector: string): Generator<string> {
    let from = 0
    while (true) {
        const at = css.indexOf(selector, from)
        if (at < 0) return
        from = at + selector.length
        let i = from
        while (i < css.length && /\s/.test(css[i]!)) i++
        if (css[i] !== '{') continue
        let depth = 1
        const start = i + 1
        for (i = start; depth > 0 && i < css.length; i++) {
            if (css[i] === '{') depth++
            else if (css[i] === '}') depth--
        }
        if (depth !== 0) throw new Error(`unbalanced block after ${selector}`)
        yield css.slice(start, i - 1)
    }
}

/**
 * Reads one theme block of `index.css`. The largest block wins, so a later
 * rule that happens to start with the same selector cannot shadow the tokens.
 */
export function readThemeBlock(css: string, selector: string): { raw: Map<string, string>; resolved: Map<string, string> } {
    let best: { raw: Map<string, string>; resolved: Map<string, string> } | null = null
    for (const body of blocksAfter(css, selector)) {
        const raw = new Map<string, string>()
        for (const match of body.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
            raw.set(match[1]!, match[2]!.trim())
        }
        if (best && countTokens(raw) <= countTokens(best.raw)) continue
        const resolved = new Map<string, string>()
        for (const name of raw.keys()) resolved.set(name, resolveValue(name, raw, new Set()))
        best = { raw, resolved }
    }
    if (!best) throw new Error(`no block for ${selector} in index.css`)
    return best
}

function countTokens(dec: Map<string, string>): number {
    let n = 0
    for (const name of dec.keys()) if (name.startsWith(TOKEN_PREFIX)) n++
    return n
}

/**
 * What a browser outside Telegram computes for `name`: the `--tg-theme-*`
 * bridge falls back to its second argument, and an `--app-*` alias resolves
 * to the token it points at in the same block.
 */
function resolveValue(name: string, declarations: Map<string, string>, seen: Set<string>): string {
    if (seen.has(name)) throw new Error(`alias cycle at ${name}`)
    const declared = declarations.get(name)
    if (declared === undefined) throw new Error(`${name} is referenced but not declared in the same block`)
    const value = declared.replace(/var\(--tg-theme-[\w-]+\s*,\s*([^()]+)\)/g, '$1').trim()
    const alias = /^var\((--[\w-]+)\)$/.exec(value)
    if (!alias) return value
    const next = new Set(seen)
    next.add(name)
    return resolveValue(alias[1]!, declarations, next)
}

/** Token name → normalized color for every color token in a resolved block. */
function colorTokens(resolved: Map<string, string>, where: string): TokenValues {
    const out: TokenValues = {}
    for (const [property, value] of resolved) {
        if (!property.startsWith(TOKEN_PREFIX) || !isColor(value)) continue
        out[property.slice(TOKEN_PREFIX.length)] = normalizeColor(value)
    }
    if (Object.keys(out).length === 0) throw new Error(`no color tokens in ${where}`)
    return out
}

/** `--app-*` properties of a block that are not colors (font metrics today). */
export function nonColorTokens(resolved: Map<string, string>): string[] {
    const out: string[] = []
    for (const [property, value] of resolved) {
        if (property.startsWith(TOKEN_PREFIX) && !isColor(value)) out.push(property.slice(TOKEN_PREFIX.length))
    }
    return out
}

export function readDefaultThemes(css: string): { themes: Record<Scheme, TokenValues>; nonColor: string[] } {
    const light = readThemeBlock(css, ':root')
    const dark = readThemeBlock(css, '[data-theme="dark"]')
    const oled = readThemeBlock(css, '[data-theme="oled"]')
    return {
        themes: {
            light: colorTokens(light.resolved, ':root'),
            dark: colorTokens(dark.resolved, '[data-theme="dark"]'),
            oled: colorTokens(oled.resolved, '[data-theme="oled"]'),
        },
        nonColor: [...new Set([...nonColorTokens(light.resolved), ...nonColorTokens(dark.resolved), ...nonColorTokens(oled.resolved)])].sort(),
    }
}

// ------------------------------------------------------------------- palette --

/**
 * The palette colors the native clients paint, each with where the web uses
 * it. An `@theme` override in `index.css` wins over the Tailwind default, as
 * in the web's own build. Keyed by the utility's suffix (`amber-500`).
 */
export const PALETTE_ENTRIES = {
    'blue-500': 'StatusBar.tsx: an informational permission mode',
    'red-500': 'StatusBar.tsx: a dangerous permission mode and 90% of the context used; usage.tsx: 5% or less of a quota left',
    'amber-500': 'StatusBar.tsx: a warning permission mode and 70% of the context used; SessionRowSummary.tsx: a model error; usage.tsx: 20% or less of a quota left',
    'red-600': 'ToolCard.tsx: a tool that failed',
    'red-400': 'machines.tsx: a rename the hub refused, in a dark theme (`dark:text-red-400`)',
    'amber-600': 'ToolCard.tsx: a tool waiting for the model',
    'emerald-600': 'ToolCard.tsx: a tool that finished',
    'emerald-500': 'ModelErrorBanner.tsx: a recovered model error (its border at 40%, its ground at a tenth); WorkflowView.tsx, PluginManagerView.tsx: a completed count (ground at a tenth); GoalView.tsx: a complete goal (ground at a tenth)',
    'emerald-700': 'ModelErrorBanner.tsx: the title of a recovered model error, in a light theme; WorkflowView.tsx, PluginManagerView.tsx: a completed count; GoalView.tsx: a complete goal',
    'emerald-400': 'ModelErrorBanner.tsx: the title of a recovered model error, in a dark theme',
    'emerald-300': 'WorkflowView.tsx, PluginManagerView.tsx: a completed count, in a dark theme; GoalView.tsx: a complete goal, in a dark theme',
    'amber-400': 'ModelErrorBanner.tsx: the title of an unrecovered model error, in a dark theme',
    'amber-300': 'ModelErrorBanner.tsx: the bridge words, in a dark theme; PluginManagerView.tsx: a restart-required change; GoalView.tsx: a paused or limited goal, in a dark theme',
    'blue-700': 'GoalView.tsx: an active goal',
    'blue-300': 'GoalView.tsx: an active goal, in a dark theme',
    'green-500': 'MessageActions.tsx: the check after copying',
    'sky-500': "ToolGroupCard.tsx: the background of a group's \"running\" badges, at a tenth",
    'sky-600': "ToolGroupCard.tsx: a group's \"running\" badges",
    'amber-700': "ToolGroupCard.tsx: a group's \"pending\" badges",
    'red-50': 'ConfirmDialog.tsx, RenameSessionDialog.tsx: the background of what a dialog says of a confirm that failed, in a light theme',
    'red-900': 'ConfirmDialog.tsx, RenameSessionDialog.tsx: the background of what a dialog says of a confirm that failed, in a dark theme, at a fifth',
    'red-300': 'HappyComposer.tsx: the border of the action on the composer\'s line about a send it could not make',
    'red-700': 'HappyComposer.tsx: that action\'s label',
} as const

/** The palette of the Tailwind the web package has installed. */
export function tailwindThemePath(): string {
    return createRequire(join(webDir(), 'package.json')).resolve('tailwindcss/theme.css')
}

/**
 * `oklch(L C H)` → `#rrggbb`: the CSS Color 4 conversion to sRGB, a channel
 * outside the gamut clipped — how Chrome paints Tailwind's palette in sRGB.
 * `designTokens.test.ts` pins every palette color to a value read back from
 * Chrome, so a Tailwind whose palette this does not hold for fails there.
 */
export function oklchToSrgb(value: string): string {
    const match = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)$/i.exec(value)
    if (!match) throw new Error(`not an oklch color: ${value}`)
    const L = Number(match[1]) / 100
    const C = Number(match[2])
    const hue = (Number(match[3]) * Math.PI) / 180
    const a = C * Math.cos(hue)
    const b = C * Math.sin(hue)
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
    const linear = [
        +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ]
    const channel = (n: number): string => {
        const c = Math.min(1, Math.max(0, n))
        return Math.round((c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055) * 255).toString(16).padStart(2, '0')
    }
    return '#' + linear.map(channel).join('')
}

/** `--color-<name>` → `#rrggbb`, from the web's stylesheet or Tailwind's theme. */
export function readPalette(indexCss: string, themeCss: string): TokenValues {
    const out: TokenValues = {}
    for (const name of Object.keys(PALETTE_ENTRIES)) {
        const pattern = new RegExp(`--color-${name}:\\s*([^;]+);`)
        const declared = pattern.exec(indexCss) ?? pattern.exec(themeCss)
        if (!declared) throw new Error(`neither web/src/index.css nor Tailwind's theme.css declares --color-${name}`)
        const value = declared[1]!.trim()
        out[name] = /^oklch\(/i.test(value) ? oklchToSrgb(value) : normalizeColor(value)
    }
    return out
}

// ------------------------------------------------------------------- presets --

interface FakeRoot {
    attributes: Map<string, string>
    applied: Map<string, string>
}

/**
 * Runs `run` with the globals `applyColorTheme()` needs pointed at a recording
 * stand-in for `<html>`, and restores whatever was there (nothing under Bun,
 * jsdom under Vitest).
 */
async function withRecordingRoot<T>(run: (root: FakeRoot) => T | Promise<T>): Promise<T> {
    const root: FakeRoot = { attributes: new Map(), applied: new Map() }
    const fakeDocument = {
        documentElement: {
            setAttribute: (name: string, value: string) => { root.attributes.set(name, value) },
            getAttribute: (name: string) => root.attributes.get(name) ?? null,
            style: {
                setProperty: (name: string, value: string) => { root.applied.set(name, value) },
                removeProperty: (name: string) => { root.applied.delete(name) },
            },
        },
    }
    const memoryStorage = { getItem: () => null, setItem() {}, removeItem() {} }
    const globals = globalThis as unknown as Record<string, unknown>
    const saved = new Map<string, PropertyDescriptor | undefined>()
    for (const [name, value] of [['window', globalThis], ['document', fakeDocument], ['localStorage', memoryStorage]] as const) {
        saved.set(name, Object.getOwnPropertyDescriptor(globals, name))
        Object.defineProperty(globals, name, { value, configurable: true, writable: true })
    }
    try {
        return await run(root)
    } finally {
        for (const [name, descriptor] of saved) {
            if (descriptor) Object.defineProperty(globals, name, descriptor)
            else delete globals[name]
        }
    }
}

function recordedTokens(applied: Map<string, string>, where: string): TokenValues {
    const out: TokenValues = {}
    for (const [property, value] of applied) {
        if (!property.startsWith(TOKEN_PREFIX)) throw new Error(`${where} sets ${property}, which is not a ${TOKEN_PREFIX}* token`)
        out[property.slice(TOKEN_PREFIX.length)] = normalizeColor(value)
    }
    if (Object.keys(out).length === 0) throw new Error(`${where} sets no tokens`)
    return out
}

/** Asks the web client's own `applyColorTheme()` what each color theme overrides. */
export async function readColorThemes(): Promise<Pick<TokenModel, 'presets' | 'previews'>> {
    return withRecordingRoot(async (root) => {
        const theme: ColorThemeModule = await import('../../src/hooks/useColorTheme')
        const presets: TokenModel['presets'] = {}
        const previews: TokenModel['previews'] = {}
        for (const option of theme.getColorThemeOptions()) {
            const name = option.value
            previews[name] = {
                light: normalizeColor(option.preview.light),
                dark: normalizeColor(option.preview.dark),
                accent: normalizeColor(option.preview.accent),
            }
            if (name === DEFAULT_THEME) continue
            presets[name] = { light: {}, dark: {} }
            for (const scheme of PRESET_SCHEMES) {
                root.applied.clear()
                root.attributes.clear()
                theme.applyColorTheme(name, scheme)
                if (root.attributes.get('data-color-theme') !== name) throw new Error(`applyColorTheme('${name}') did not mark <html>`)
                presets[name][scheme] = recordedTokens(root.applied, `color theme '${name}' (${scheme})`)
            }
        }
        if (Object.keys(presets).length === 0) throw new Error('the web client lists no color themes besides the default')
        return { presets, previews }
    })
}

// --------------------------------------------------------------------- model --

export async function buildTokenModel(
    css = readFileSync(stylesheetPath(), 'utf8'),
    themeCss = readFileSync(tailwindThemePath(), 'utf8'),
): Promise<TokenModel> {
    const { themes } = readDefaultThemes(css)
    const palette = readPalette(css, themeCss)
    const names = Object.keys(themes.light)
    for (const scheme of SCHEMES) {
        if (Object.keys(themes[scheme]).join() !== names.join()) {
            throw new Error(`the ${scheme} theme does not declare the same color tokens, in the same order, as :root`)
        }
    }
    for (const name of names) {
        if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) throw new Error(`token name is not kebab-case: ${name}`)
    }
    const { presets, previews } = await readColorThemes()
    const known = new Set(names)
    for (const [preset, schemes] of Object.entries(presets)) {
        const light = Object.keys(schemes.light).sort().join()
        const dark = Object.keys(schemes.dark).sort().join()
        if (light !== dark) throw new Error(`color theme '${preset}' overrides different tokens in light and dark`)
        for (const token of Object.keys(schemes.light)) {
            if (!known.has(token)) throw new Error(`color theme '${preset}' overrides '${token}', which the built-in themes do not define`)
        }
    }
    return { default: themes, presets, previews, palette }
}

// ------------------------------------------------------------------ rendering --

function tokenObjects(values: TokenValues): Record<string, { $value: string }> {
    const out: Record<string, { $value: string }> = {}
    for (const [name, value] of Object.entries(values)) out[name] = { $value: value }
    return out
}

/** DTCG-shaped (`$value` / `$type`) JSON; byte-deterministic. */
export function renderTokensJson(model: TokenModel): string {
    const presets: Record<string, unknown> = {}
    for (const [name, schemes] of Object.entries(model.presets)) {
        presets[name] = { light: tokenObjects(schemes.light), dark: tokenObjects(schemes.dark) }
    }
    const previews: Record<string, Record<'light' | 'dark' | 'accent', { $value: string }>> = {}
    for (const [name, swatches] of Object.entries(model.previews)) {
        previews[name] = {
            light: { $value: swatches.light },
            dark: { $value: swatches.dark },
            accent: { $value: swatches.accent },
        }
    }
    return JSON.stringify({
        $description: 'hapi design tokens, generated from the web client. Do not edit: run `bun run gen:tokens` (web/scripts/generate-tokens.ts).',
        default: {
            $type: 'color',
            $description: 'The built-in themes. A token is the web client\'s CSS custom property without its --app- prefix; a value is what a browser resolves outside Telegram. Alpha is the last hex pair.',
            light: tokenObjects(model.default.light),
            dark: tokenObjects(model.default.dark),
            oled: tokenObjects(model.default.oled),
        },
        presets: {
            $type: 'color',
            $description: 'What applyColorTheme() in web/src/hooks/useColorTheme.ts sets on top of the built-in theme. OLED takes the dark set, as on the web client.',
            ...presets,
        },
        previews: {
            $type: 'color',
            $description: 'Swatches of the color-theme picker, one group per color theme.',
            ...previews,
        },
        palette: {
            $type: 'color',
            $description: 'Tailwind palette colors the native clients paint where the web names one by utility (bg-amber-500): the utility\'s suffix → --color-<name> of the installed Tailwind\'s theme.css (an @theme override in index.css wins), as sRGB. The same in every theme.',
            ...tokenObjects(model.palette),
        },
    }, null, 4) + '\n'
}

function kotlinName(token: string): string {
    const parts = token.split('-')
    return parts[0]! + parts.slice(1).map((part) => part[0]!.toUpperCase() + part.slice(1)).join('')
}

/** `#rrggbb` / `#rrggbbaa` → `0xAARRGGBB`. */
function argbLiteral(hex: string): string {
    const digits = hex.slice(1)
    return '0x' + (digits.length === 8 ? digits.slice(6) + digits.slice(0, 6) : 'ff' + digits).toUpperCase()
}

/** One built-in theme as a `HapiTokenSet(...)` call, continuation lines indented. */
function tokenSetCall(model: TokenModel, scheme: Scheme): string {
    const fields = Object.keys(model.default.light).map((token) => `    ${kotlinName(token)} = Color(${argbLiteral(model.default[scheme][token]!)}),`)
    return ['HapiTokenSet(', `    isDark = ${scheme !== 'light'},`, ...fields, ')'].join('\n')
}

/** The palette as the properties of `HapiPalette`, a blank line between two. */
function paletteProperties(model: TokenModel): string[] {
    const entries = Object.entries(model.palette).map(([name, hex]) => {
        const where = PALETTE_ENTRIES[name as keyof typeof PALETTE_ENTRIES]!
        return `    /** The web's \`${name}\`: ${where}. */\n    val ${kotlinName(name)} = Color(${argbLiteral(hex)})`
    })
    return entries.join('\n\n').split('\n')
}

/** The built-in themes as Compose `Color` constants for `HapiTokenSet`. */
export function renderKotlin(model: TokenModel): string {
    return [
        '// GENERATED FILE — DO NOT EDIT.',
        '//',
        '// The web client\'s built-in themes, read from web/src/index.css (:root,',
        '// [data-theme="dark"], [data-theme="oled"]). Regenerate from the repo root with',
        '// `bun run gen:tokens`, which also appends the palette colors of the installed',
        '// Tailwind. Two suites go red when this file drifts from the web:',
        '// web `src/hooks/designTokens.test.ts`, and `HapiTokensParityTest`, which checks',
        '// every value below against shared/tokens/hapi-tokens.json. Where the web',
        '// uses each palette color is in the comment above it.',
        '//',
        '// Each property is the CSS custom property without its --app- prefix, in camel',
        '// case: --app-chat-user-bg is `chatUserBg`. Values are what a browser resolves',
        '// outside Telegram (a --tg-theme-* reference falls back to its second argument).',
        'package app.hapi.companion.ui.theme',
        '',
        'import androidx.compose.ui.graphics.Color',
        '',
        '/** `:root` — the light theme. */',
        `internal val HapiTokensLight: HapiTokenSet = ${tokenSetCall(model, 'light')}`,
        '',
        '/** `[data-theme="dark"]`. */',
        `internal val HapiTokensDark: HapiTokenSet = ${tokenSetCall(model, 'dark')}`,
        '',
        '/** `[data-theme="oled"]` — the pure-black canvas. */',
        `internal val HapiTokensOled: HapiTokenSet = ${tokenSetCall(model, 'oled')}`,
        '',
        '/**',
        ' * Tailwind palette colors the web names by utility (`bg-amber-500`), the same',
        ' * in every theme: --color-<name> of the installed Tailwind\'s theme.css, as sRGB.',
        ' */',
        'internal object HapiPalette {',
        ...paletteProperties(model),
        '}',
        '',
    ].join('\n')
}

// ------------------------------------------------------------------ CLI entry --

export interface GenerateOptions {
    /** Compare with the files on disk instead of writing them. */
    check?: boolean
}

export async function generateTokens(options: GenerateOptions = {}): Promise<void> {
    const model = await buildTokenModel()
    const paths = tokenPaths()
    const outputs: [string, string][] = [
        [paths.json, renderTokensJson(model)],
        [paths.kotlin, renderKotlin(model)],
    ]
    const stale: string[] = []
    for (const [file, content] of outputs) {
        if (options.check) {
            if (existsSync(file) && readFileSync(file, 'utf8') === content) continue
            stale.push(file)
            continue
        }
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content)
    }
    const tokenCount = Object.keys(model.default.light).length
    const presetNames = Object.keys(model.presets)
    const tokensPerPreset = Object.keys(model.presets[presetNames[0]!]!.light).length
    console.log(
        `tokens: ${tokenCount} per built-in theme (light / dark / oled); `
        + `${presetNames.length} color themes × light/dark × ${tokensPerPreset} tokens overridden by the web's applyColorTheme(); `
        + `${Object.keys(model.palette).length} palette colors from Tailwind`,
    )
    if (stale.length > 0) {
        for (const file of stale) console.error(`stale: ${file}`)
        console.error('the web client\'s theme changed — run `bun run gen:tokens` and commit the result')
        process.exitCode = 1
        return
    }
    console.log(options.check ? 'up to date' : `wrote ${outputs.map(([file]) => file).join(', ')}`)
}
