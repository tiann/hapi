# Icons (generated)

The native clients' icons, taken from the web client. The **web client is the
source of truth**: this directory is generated from its JSX and nothing in it
is edited by hand.

| File | Content | Web source of truth |
|------|---------|---------------------|
| `hapi-icons.json` | every icon as SVG path data, with the stroke or fill its shapes are painted with | `web/src/components/icons.tsx`, and the icon functions of the surfaces a phone shows (the list of files and functions is `ICONS` in `web/scripts/icons/generate.ts`) |

An icon is named in kebab case (`sort-filter`); the Android property is the
same in Pascal case (`HapiIcons.SortFilter`). Each entry says where it comes
from (`$source`), its `viewBox`, and how its shapes are painted unless a shape
says otherwise: `fill` (painted with the icon color as a fill), `strokeWidth`
(a width in viewBox units, `null` when the icon is not stroked),
`strokeLinecap`, `strokeLinejoin`. A shape is `d`, the SVG path data — circles,
rects, lines and polygons are written as paths — plus only what differs from
its icon: its own `fill` / `stroke`, `strokeWidth`, caps, `opacity`
(`fillOpacity`, `strokeOpacity`) or `evenOdd`.

The color is whatever draws the icon (`currentColor` on the web).

## Regenerate

```sh
bun run gen:icons            # from the repo root: rewrites this file and HapiIcons.kt
bun run gen:icons --check    # exits 1 if either is stale
```

To give the native clients another icon, add it under its surface in `ICONS`
and regenerate. The generator refuses an icon whose SVG does something it
does not carry (a gradient, a transform, a shape chosen at run time).

## What keeps it in step

- **Web**: `web/src/hooks/designIcons.test.ts` compares both generated files
  with a fresh generation on every `bun run test:web`.
- **Android**: `android/.../ui/components/HapiIcons.kt` is generated from the
  same model, and `HapiIconsParityTest` checks every path it holds — the
  nodes, the paint, the stroke — against this file.

## Consumers

- **Android** (`android/`): `HapiIcons.kt` holds the icons as
  `ImageVector`s, built by `WebIcon.kt`; draw one with
  `Icon(HapiIcons.Search, …)`.
- **iOS / HarmonyOS**: not yet. They can read this file the way
  `HapiIconsParityTest` does (resolve the repo checkout from the test file
  and parse the JSON).
