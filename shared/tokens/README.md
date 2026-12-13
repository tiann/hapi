# Design tokens (generated)

The native clients' theme values, taken from the web client. The **web client
is the source of truth**: this directory is generated from its theme sources
and nothing in it is edited by hand.

| File | Content | Web source of truth |
|------|---------|---------------------|
| `hapi-tokens.json` | the built-in light / dark / OLED themes, what each color theme overrides, and the picker's swatches | `web/src/index.css`, `web/src/hooks/useColorTheme.ts` |

A token is named after the web client's CSS custom property without its
`--app-` prefix (`--app-chat-user-bg` is `chat-user-bg`). A value is what a
browser resolves **outside Telegram**: a `--tg-theme-*` reference falls back
to its second argument. Colors are `#rrggbb`, or `#rrggbbaa` when translucent.
The file follows the W3C Design Tokens Community Group notation (`$value`,
`$type`) but has not been run through a DTCG validator.

## Regenerate

```sh
bun run gen:tokens            # from the repo root: rewrites this file and HapiTokens.kt
bun run gen:tokens --check    # exits 1 if either is stale
```

The generator is `web/scripts/generate-tokens.ts`. It reads the three theme
blocks of `index.css` and asks the web client's own `applyColorTheme()` what
each color theme sets, so the derived tones are the web's arithmetic, not a
port of it.

## What keeps it in step

- **Web**: `web/src/hooks/designTokens.test.ts` compares both generated files
  with a fresh generation on every `bun run test:web`.
- **Android**: `android/.../ui/theme/HapiTokens.kt` is generated from the same
  model, and `HapiTokensParityTest` checks the colors the app paints with —
  the built-in themes, every color theme, the picker swatches — against this
  file.

## Consumers

- **Android** (`android/`): `HapiTokens.kt` holds the built-in themes as
  `HapiTokenSet`; read them in a composable through `MaterialTheme.hapiTokens`.
- **iOS / HarmonyOS**: not yet. They can read this file the way
  `HapiTokensParityTest` does (resolve the repo checkout from the test file
  and parse the JSON).
