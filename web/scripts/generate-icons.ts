// Regenerates the icons the native clients draw with from the web client's
// own JSX (the source of truth): `shared/icons/hapi-icons.json` and the
// Android `HapiIcons.kt`. Run from the repo root with `bun run gen:icons`;
// `bun run gen:icons --check` only compares the files on disk with a fresh
// generation and exits 1 on drift.
import { generateIcons } from './icons/generate'

generateIcons({ check: process.argv.includes('--check') })
