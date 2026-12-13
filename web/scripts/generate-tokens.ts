// Regenerates the design tokens the native clients consume from the web
// client's theme sources (the source of truth):
// `shared/tokens/hapi-tokens.json` and the Android `HapiTokens.kt`. Run from
// the repo root with `bun run gen:tokens`; `bun run gen:tokens --check` only
// compares the files on disk with a fresh generation and exits 1 on drift.
import { generateTokens } from './tokens/generate'

await generateTokens({ check: process.argv.includes('--check') })
