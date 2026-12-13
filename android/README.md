# HAPI Android

Native Android client (Kotlin + Jetpack Compose) for the HAPI hub. Fully
independent from the web app; shares the
[client contract](../docs/api/client-contract/index.md) and the web-generated
golden fixtures (`shared/fixtures/`).

End users: install HAPI from [Google Play](https://play.google.com/store/apps/details?id=run.hapi.companion).
This README covers development builds.

- **applicationId**: `run.hapi.companion` · **minSdk** 26 · **target/compileSdk** 36
- **Toolchain**: Gradle 8.14.2 (wrapper) · AGP 8.11.1 · Kotlin 2.1.21 · Compose BOM 2025.05.00 · JDK 17+ (CI uses 21)

## Current capabilities

The app provides sessions/chat (with the session's terminal, and fork, rewind,
branch and JSON or Markdown export), approvals and questions, new sessions with
the local history import, attachments, files/Git, Scratchlist, scheduled sends
and repeat/queue tasks, dictation (standard upload or a realtime take) with the
voice assistant, inline Markdown images, usage/storage, settings in English,
Simplified Chinese, Russian and Japanese, and encrypted-relay or direct-FCM
notifications. Model and permission controls follow agent/session capabilities;
usage/storage require the owner namespace. See the
[native app guide](../docs/guide/native-apps.md) for platform differences,
pairing and what each platform leaves to the web.

- **Session actions:** pin/archive plus Rename, Delete and explicit Reopen
  from the list/chat actions. Delete requires an inactive session. Resume or
  Reopen can return another session ID: seed its window, move the draft and
  replace navigation with the returned ID.
- **Composer:** optimistic send, queue/steer where supported, drafts and
  attachments uploaded on selection. Slash suggestions combine session
  metadata and the slash-command RPC; the `$` skills menu ranks the hub's
  skills as the web does, seeded by the ones used last.
- **Incoming shares:** Android Share → HAPI accepts single/multiple files,
  captions, text and links. Choose a session on the current or another paired
  hub; stopped sessions require explicit restore before upload. Content is
  added to the existing composer for manual sending. Private, no-backup
  staging survives pairing and process recreation until handoff, with a
  24-hour pending-content lifetime. Once imported, attachments follow the
  ordinary composer lifecycle (they are not persisted as attachment drafts).
- **Dictation:** provider discovery on chat entry resolves the stored provider
  and mode against what the hub offers — the standard upload, or a realtime
  take for a provider this build can drive (Deepgram, ElevenLabs). The
  microphone stays hidden until one is available. First use requests
  `RECORD_AUDIO`; `MediaRecorder` records
  m4a/AAC, multipart transcription inserts text into the draft without sending.
  `DictationController` is tested with recorder/API fakes. The composer's
  primary block is the web's `UnifiedButton` (`ComposerButtons.tsx`): the
  microphone with an empty draft, Stop while a take records, a spinner while
  it starts or transcribes (Send waits, web `transcribingRef`). While a take
  records and no chip, schedule or scratchlist mode stands in the way
  (`dictationDirectSendEligible`), a small Send sits beside it: that one ends
  the take and sends draft + transcript as one message through
  `sendVoiceMessage` (web `stopAndSend`, `DictationEvent.SendTranscript`); a
  take that fails hands the draft back into a composer that stayed empty.
  Both are **capsules** (P7c), not the web's fills and discs: the primary is
  64×48dp — the web stretches it over the card's whole height
  (`h-full min-h-14 w-16 rounded-none rounded-r-[20px]`), so a six-line draft
  or the expanded editor turned the send key into a 64×300 slab — and the
  second Send is 56×48dp, where the web's is a 32dp disc under the platform's
  48dp tap target. Both round on the composer card's own 20dp
  (`ComposerCornerRadius`), so the pair reads as one control cluster in the
  surface they sit in; a disc said "status", which is what the Stop beside it
  already is. They share the card's bottom edge, 8dp in, level with the
  toolbar row.
- **Background actions:** FCM permission Allow/Deny and inline Reply enqueue
  WorkManager jobs. Workers resolve paired hubs using stored credentials,
  without requiring a foreground `HubGraph`. Firebase-free builds skip push.

## Building

Native chat scrolling architecture and acceptance checklist:
[Native transcript scrolling](../docs/native-chat-scrolling.md).

Requires an Android SDK for `:app`/`:core:data` (set `ANDROID_HOME` or
`android/local.properties` with `sdk.dir=...`). `:core:protocol` alone needs
only a JDK.

```sh
cd android
./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest
./gradlew :app:assembleDebug :app:lintDebug
./gradlew :app:installDebug                  # connected device
./gradlew :app:connectedDebugAndroidTest     # emulator/device instrumentation
```

Without an Android SDK you can still run the protocol suite by configuring
only the needed projects:

```sh
./gradlew --no-configuration-cache --configure-on-demand :core:protocol:test
```

CI (`.github/workflows/android.yml`) runs protocol/data/app unit tests,
`:app:assembleDebug`, `:app:lintDebug`, and Compose instrumentation on API 29
and API 36 for PRs touching `android/**` or `shared/fixtures/**`.

### Local chat preview APK

To test changes on a phone without replacing the installed app, build the
opt-in `candidate` variant from `android/`. It installs as **HAPI Chat Preview**
(`run.hapi.companion.candidate`) alongside `run.hapi.companion` and uses a local
Android debug signature. It is not an official upgrade or a release benchmark
for R8. It has separate app storage, no Firebase configuration, and no in-app
release updater. Open it directly and pair via its in-app QR or manual pairing;
the normal `hapicompanion://bind` link remains with the regular app.

```sh
./gradlew -PhapiLocalCandidate=true -PberryVersionName=0.1.0-chat-perf-rc1 \
  -PhapiTestBuildType=candidate :app:assembleCandidate :app:assembleCandidateAndroidTest
adb install app/build/outputs/apk/candidate/app-candidate.apk
```

Smoke-test a cold conversation, three-line send and acknowledgement, and
scrolling older history before requesting a separately signed release. The
candidate variant is not registered by default and is incompatible with
`hapiOfficialBuild=true`.

### Protocol conformance fixtures

`:core:protocol` is the porting target for `web/src/chat/` and is verified
against golden fixtures generated from the web implementation.
The test task already passes the fixtures location as a system property:

```kotlin
// core/protocol/build.gradle.kts
tasks.test {
    systemProperty("hapi.fixtures.dir", rootDir.parentFile.resolve("shared/fixtures").absolutePath)
}
```

Fixture-driven tests read `System.getProperty("hapi.fixtures.dir")` from the
checked-in golden fixture set. CI re-runs this suite whenever `android/**`
or `shared/fixtures/**` change.

Fixtures pin protocol/state semantics, not identical web/native presentation.
When changing fixture inputs or generation, run `bun run gen:fixtures` at the
repo root and include generated changes; never hand-edit fixtures. See the
[fixture guidance](../shared/fixtures/README.md).

### Voice personality golden

`:core:protocol`'s `app.hapi.protocol.voice` package ports the web's voice
prompt composition (`shared/src/voicePersonality.ts`, `voicePromptLayers.ts`,
`voice.ts` and `web/src/lib/voicePersonalitySession.ts`). `VoicePersonalityGoldenTest`
holds it to the web's own output, recorded in
`core/protocol/src/test/resources/voice/personality-golden.json`: composed
prompts for a fixed set of layers, languages and backends (truncation and the
proxy encoding included), the language blocks, the preset table, and the
preference parser. Regenerate after a change on the web side with
`bun android/scripts/voice-personality-golden.ts` (`--check` only compares);
never hand-edit the golden.

## Pairing

HAPI is self-hosted: the app talks to a hub **you** run. Pairing = giving the
app a hub URL plus that hub's access token; the app verifies the hub
(`GET /health`, requiring the supported protocol version exactly), exchanges
the token for a JWT
(`POST /api/auth`), stores the credentials in `EncryptedSharedPreferences`
(keyed per hub — multiple hubs can be paired, one active at a time), and
lands on the session UI. Three entry points:

1. **QR scan** — the hub prints two QR codes when started with `--relay`
   (also under web Settings → Companion pairing). The in-app scanner accepts
   both: the companion deeplink (`hapicompanion://bind?hub=…&code=…`) and the
   web direct-access URL (`…?hub=…&token=…`).
2. **Deep link** — scanning the companion QR with the system camera opens the
   app directly with a confirm screen (`hapicompanion://bind` intent filter).
3. **Manual entry** — hub URL + access token, for hubs started without
   `--relay`.

### Pairing against a development hub

```sh
# Start a hub with the built-in HTTPS relay (prints the access token + QR codes).
hapi hub --relay

# Use the printed https:// URL. For a source-tree `bun run dev` hub, put an
# HTTPS reverse proxy or tunnel in front of localhost:3006 first.
adb shell am start -a android.intent.action.VIEW \
  -d "hapicompanion://bind?hub=https%3A%2F%2Fhub.example.com&code=<accessToken>"  # optional: exercises the deep link
```

The app rejects plain-`http` hub URLs in manual entry, deep links, QR codes,
and restored hub state. The manifest also sets
`android:usesCleartextTraffic="false"`; there is no debug or LAN exemption.
Sign-out (home → Hubs and settings → Sign out) deletes the stored credentials
for that hub and drops it from the roster.

Temporary authentication refresh failures (network/5xx) keep paired
credentials. A rejected access token or a second 401 after a successful
refresh requires re-pairing. See the [auth contract](../docs/api/client-contract/auth.md#silent-re-auth-401-handling).

### Passkeys

After pairing with the access token, **Settings → Passkeys** registers a
passkey for the active hub through Credential Manager
(`androidx.credentials` + `credentials-play-services-auth`). On another
device, **Sign in with a passkey** on the pairing screen takes one system
passkey sheet and no Hub address (see [single-ceremony sign-in](#single-ceremony-passkey-sign-in)):
the hub returns a JWT plus a `passkeySession`, which is stored in
`EncryptedSharedPreferences` instead of an access token and exchanged by the
normal silent re-auth loop (`POST /api/auth {"passkeySession": …}`; a 401
there signs the device out with a "sign in again" notice). App passkeys use
the fixed RP ID `auth.hapi.run`; the app refuses registration options for any
other RP ID, and passkeys created through the web authentication page also sign
in to the app. Registration validates the connected Hub, operation/channel and
user handle before opening Credential Manager. Set the Hub’s `HAPI_PUBLIC_URL`
to its canonical HTTPS origin.
See the [native passkey contract](../docs/api/client-contract/auth.md#passkeys-native).

Ceremonies only work when two things match the APK's **signing
certificate**:

1. `https://auth.hapi.run/.well-known/assetlinks.json`
   (`web/passkey-site/.well-known/assetlinks.json`) lists package
   `run.hapi.companion` with the certificate's SHA-256 fingerprint
   (colon-separated hex). Otherwise Credential Manager rejects the `auth.hapi.run`
   request before the hub is involved.
2. The hub accepts the origin `android:apk-key-hash:<hash>`, where `<hash>` is
   the same SHA-256 digest as **base64url without padding**. Official hashes
   live in `OFFICIAL_ANDROID_PASSKEY_ORIGINS` (`hub/src/web/routes/passkey.ts`);
   other builds need `HAPI_PASSKEY_NATIVE_ORIGINS=android:apk-key-hash:<hash>`
   on the hub.

To compute both values for a keystore (debug: `~/.android/debug.keystore`,
alias `androiddebugkey`, password `android`; `./gradlew :app:signingReport`
prints the same SHA-256):

```sh
keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey \
  -storepass android | grep 'SHA256:'
# SHA256: AB:CD:…  → assetlinks.json sha256_cert_fingerprints
echo 'AB:CD:…' | tr -d ':' | xxd -r -p | base64 | tr '+/' '-_' | tr -d '='
# → android:apk-key-hash:<output>
```

Play-distributed builds are re-signed by **Play App Signing**: use the *app
signing key* certificate SHA-256 from Play Console → Test and release → App
integrity, not the upload key. That fingerprint goes into `assetlinks.json`
and its base64url form into `OFFICIAL_ANDROID_PASSKEY_ORIGINS`. Debug builds
and self-signed release builds each have their own certificate, so a passkey
ceremony from a debug build only works if its fingerprint is also published
in an `assetlinks.json` served from the RP ID — for local testing, that means
a fork with its own shared RP constant, static authentication site, and matching
app build. Only the auth.hapi.run maintainers can change the official file;
per-Hub RP overrides are not supported.

## Firebase / push

**Official Firebase builds:** pair an updated hub and allow
notifications. The official Firebase client configuration is bundled in the
app. Hubs without a private `FCM_SERVICE_ACCOUNT_PATH` use the official push
relay automatically; users do not create Firebase projects or configure
service-account keys. Google Play services and FCM connectivity are needed.
The push relay also works with hubs accessed through Tailscale or other HTTPS
setups; it is independent of `hapi hub --relay`.

**Private builds:** create a Firebase project for your application ID,
download `google-services.json` into `android/app/`, and configure the hub's
`FCM_SERVICE_ACCOUNT_PATH` for that same project. Existing configured hubs
keep direct delivery under the default `HAPI_ANDROID_PUSH=auto`. Use
`relay`, `fcm`, or `off` to select explicitly. `HAPI_PUSH_RELAY_URL` overrides
the shared Android/iOS relay URL. One hub cannot mix private-project builds
and official-project builds.

**Builds without Firebase:** the Google services plugin stays conditional.
Without `app/google-services.json`, Firebase does not initialize and push
paths no-op; ordinary PR builds require no credentials. Official builds use
a separate mandatory configuration check (below).

**Encrypted relay:** the app registers its FCM token, install ID and random
32-byte `pushKey` with every paired hub. The ID/key are persisted together in
Keystore-encrypted preferences excluded from cloud backup and device
transfer. First upgrade replaces the old DataStore identity through the
hub's token deduplication; later token rotations reuse the ID/key. On start,
pairing, token rotation and worker retries, registrations refresh
automatically. Sign-out unregisters before wiping that hub's credentials.

Relay messages carry only `hapi_v`/`hapi_e`. AES-256-GCM decryption uses the
same golden vector as iOS; notification content is unavailable to the relay
and Google. Failed decrypts are dropped. Direct private FCM retains its
existing unwrapped data payload. Rendering, foreground-chat suppression,
Allow/Deny and Reply workers use the same decoded `PushPayload` in both paths.
`input-request` notifications instead preview the first question, remaining
question count and session name, using the HIGH-importance `input_requests`
channel. They offer no Allow/Deny or message Reply: tap to open the session and
answer in the question form.
The notification contract still does not name the sending hub: action
workers try the active hub first, then other paired hubs on session miss;
tapping opens the session against the active hub.

See [native companion contract](../docs/api/native-companion-contract.md)
for wire details and [relay deployment](../relay/README.md) for maintainer setup.

### Official APK/AAB builds

The [Android Official Build workflow](../.github/workflows/android-release.yml)
is manually dispatched on `main`.
It tests and uploads signed APK/AAB workflow artifacts. It does not publish to
Google Play itself; the maintainer uploads the AAB to the Play Console.
Provide the desired `version_name`; `versionCode` is the git commit count of the
dispatched commit (artifact `hapi-android-<versionCode>`).

Repository configuration, set once by the maintainer:

| Setting | Value |
|---|---|
| Variable `ANDROID_FIREBASE_PROJECT_ID` | Project used by the deployed relay's FCM service account |
| Secret `ANDROID_GOOGLE_SERVICES_JSON` | Firebase **client** config for `run.hapi.companion` in that project |
| Secret `HAPI_UPLOAD_KEYSTORE_BASE64` | Base64-encoded release keystore |
| Secret `HAPI_UPLOAD_KEYSTORE_PASSWORD` | Keystore password |
| Secret `HAPI_UPLOAD_KEY_ALIAS` | Optional, defaults to `upload` |
| Secret `HAPI_UPLOAD_KEY_PASSWORD` | Optional, defaults to store password |

`-PhapiOfficialBuild=true -PhapiFirebaseProjectId=<project>` requires a
matching Firebase project/package and release signing configuration.
Missing or mismatched settings fail the build instead of shipping a package
without working push. `versionCode` is derived automatically from the git
commit count (`git rev-list --count HEAD`), so official builds need full
history (the workflow checks out with `fetch-depth: 0`; shallow clones are
rejected) and must come from `main`. Builds without git fall back to `1`.
`hapiVersionName` overrides the default `versionName`. The Firebase service-account private key belongs
only on the relay and must never enter Android build artifacts.

Roll out relay support/credentials first, then the hub, then the app. Verify
real background, lock-screen and cold-process notifications using a hub with
no Firebase settings; test Allow/Deny/Reply and an iOS push before publishing.

## Release signing

Builds do not require signing secrets. `:app:bundleRelease` produces an **unsigned** AAB unless an
upload key is configured via gradle properties (user-global
`~/.gradle/gradle.properties`), environment variables (CI secrets), or
`android/local.properties` (gitignored; same property names — the
conventional machine-local home, loaded explicitly since it is not part
of gradle's own property chain):

| gradle property | env | meaning |
|---|---|---|
| `hapiUploadKeystore` | `HAPI_UPLOAD_KEYSTORE` | keystore path (`~` ok) |
| `hapiUploadKeystorePassword` | `HAPI_UPLOAD_KEYSTORE_PASSWORD` | store password |
| `hapiUploadKeyAlias` | `HAPI_UPLOAD_KEY_ALIAS` | default `upload` |
| `hapiUploadKeyPassword` | `HAPI_UPLOAD_KEY_PASSWORD` | default: store password |

This is an **upload key** for Play App Signing (Google holds the actual
distribution key, so a lost upload key is resettable in Play Console).
Generate one with:

```bash
keytool -genkeypair -v -keystore ~/.hapi/upload.keystore -alias upload \
  -keyalg RSA -keysize 2048 -validity 10950
```

Keystores never live in the repo (`*.keystore` / `*.jks` are gitignored).

## Modules

| Module | Type | Responsibility |
|---|---|---|
| `:core:protocol` | **pure Kotlin/JVM** (no Android) | Hub wire types, chat pipeline, message pagination, versioned patches, agent/mode catalogs, git parsers, pairing links, and golden-fixture conformance tests. |
| `:core:data` | Android library | OkHttp API/SSE transport, per-hub authentication, secure credentials, StateFlow stores and disk snapshots, encrypted push registration/decoding, and background notification actions. |
| `:app` | Android application | Compose screens for pairing, sessions/chat, approvals, new sessions, files, Scratchlist, dictation, usage/storage, and settings; navigation, localization, FCM service, and WorkManager wiring. |

Dependency direction: `:app` → `:core:data` → `:core:protocol`.

## Internationalization

The app ships English (default), Simplified Chinese, Russian and Japanese
(`app/src/main/res/values-zh-rCN/strings.xml`). App UI strings
live in resources; both files carry the **same key set** (lint
`MissingTranslation` is the gate).

**Adding a string**

1. Add it to `app/src/main/res/values/strings.xml` with a feature-prefixed
   key matching the existing convention (`chat_`, `sessions_`, `files_`,
   `scratchlist_`, `pairing_`, `settings_`, `new_session_`, `notif_`,
   `tool_` for tool-card titles). Dynamic values use positional format args
   (`%1$s`, `%2$d`); count-dependent copy uses explicit `_one`/`_many` keys
   (the deliberate house style — no `<plurals>`).
2. Add the zh-CN twin to `values-zh-rCN/strings.xml`. **Terminology source of
   truth is the web corpus** `web/src/lib/locales/zh-CN.ts` — reuse its
   product terms (会话 session, 机器 machine, 权限模式 permission mode,
   工作树 worktree, 草稿夹 scratchlist, 语音输入 dictation, 用量 usage,
   智能体/代理 agent). Technical identifiers (model ids, flavor names like
   Claude/Codex, permission-mode catalog labels, CLI flags) stay
   untranslated, matching the web's choices. The same goes for what the web
   client spells out in English whatever the language — the tool-card titles
   (`tool_todo_list`, `tool_plan`, `tool_plan_proposal`, `tool_question`,
   `tool_message_agent`: *Todo list*, *Plan*, *Plan proposal*, *Question*,
   *Send Message*), the tool group's badges, the checklist's "3 items" — so
   those keys hold the web's own words in all four `strings.xml` files (the
   web translates the review card's title into Japanese, and so does
   `values-ja`). Before translating one, look at the web's source: a card
   that says something else is not "the same style".
3. Reference it: composables via `stringResource(R.string...)`. ViewModels
   stay string-free — transient notices are **semantic sealed types**
   (`ChatNotice`, `ScratchlistNotice`, `PairingError`, `DictationErrorKind`)
   resolved at the UI layer; where a ViewModel genuinely composes display
   text it takes a small Strings seam (`FilesStrings`, `FileViewerStrings`,
   `NewSessionStrings`) whose defaults are the English values (JVM tests
   construct without arguments) and whose production instance is
   resource-resolved in the Navigation holders. Server-provided error text
   passes through verbatim.

**Language switching**

`Settings → App language` offers Follow system (default) / English /
简体中文 / Русский / 日本語. The choice persists in `LanguagePrefs` (DataStore)
and applies immediately via `AppCompatDelegate.setApplicationLocales`:

- `MainActivity` extends `AppCompatActivity` (theme parent
  `Theme.AppCompat.DayNight.NoActionBar`) so per-app locales work back to
  API 26; on API 33+ the framework `LocaleManager` takes over (the app also
  declares `android:localeConfig` for the system App-languages screen).
- The manifest opts into appcompat's `autoStoreLocales`
  (`AppLocalesMetadataHolderService` meta-data), which re-applies the stored
  choice synchronously on cold start.
- Surfaces that resolve strings from the **application** context — FCM
  notifications, WorkManager result updates, notification-action receivers —
  wrap their context with `localizedForAppLanguage(AppGraph.appLanguage)`
  (`di/LocaleContexts.kt`), since per-app locales only retarget activity
  contexts below API 33.

Out of scope on purpose: `:core:protocol` presentation strings
(`getEventPresentation`, tool-group activity titles) stay English — the web
does not translate them either, and terminology parity with the web wins.

## Tool previews

Ordinary chat tools stay compact summaries. Tap a tool to open a native
Navigation Compose page; Back returns one level, Close returns to the chat.
Groups start at their latest tool, retain their position when returning from
details, and never follow streaming updates automatically. The **Latest tool**
toolbar action scrolls explicitly.

In the conversation a group is the web's `ToolGroupCard`
(`blocks/ToolGroupBlockView.kt`). Its header says what the tools did — the
title is chosen as the web's `groupedPresentation.ts` chooses it
(`blocks/ToolGroupPresentation.kt`): a tool's own description, else *Inspect
package.json* / *Search "tailRevision"* / *Run bun test* from what the tools
were, else what the category does (*Search project content*), and never
anything that looks like a secret — with how long the group took, a badge for
how many actions there are, and badges for the ones running, waiting, failed
or touching files. Tapping the header unfolds the group in place: one bordered
row per tool, and a row opens that tool's inspector. Which calls group is the
web's default (`groupingMode = "grouped"` from the app): every eligible tool
joins an ordinary group, Codex's exploration commands included; `"classified"`
keeps those apart and `"legacy"` — the protocol module's default, for other
callers — is the older scheme. Agent processes have their own page with
lazy child rows. Approvals remain in the conversation or a live process page;
ordinary tool detail pages are read-only.

Plan proposals (`ExitPlanMode` / `exit_plan_mode`) start fully expanded in the
conversation, rendering the complete `input.plan` Markdown before approval
controls. Tapping the header opens the proposal's details, as the web's card
does (its source and any errors are there); with Chat → **Collapse tool cards
by default** on, the header folds and unfolds the card instead. Plan documents
are prewarmed in the chat Markdown cache and do not use the ordinary
tool-output paging budget; raw input/result remains under Source in the
details. A plan that is a checklist (`update_plan`, and TodoWrite's list) is
drawn in the card itself — 14/20 lines 4dp apart, done ones green and struck
through, the current one in the link color — under a count line (*3 steps*,
*3 items*).
Shared Codex proposals also show **Implement plan** and **Continue planning**
when the active session's `agentState.codexPlanProposalId` matches the tool-call
id. Implementation uses the dedicated plan endpoint, not permission approval;
continue hides that proposal’s action menu locally and focuses the composer,
preserving its draft and plan mode without sending a message. The plan document
remains readable, and a new proposal gets a fresh menu. The menu stays visible
when the document is folded; pending/error state survives row recycling.
Withdrawn, historical and child proposals remain read-only (an outstanding
operation/error can still be shown).

Details recognize namespaced command/script/patch calls, unwrap common
nested result envelopes, and keep command exit/status metadata visible. File
reads use source-language highlighting; web/agent prose uses Markdown. **Source**
reveals the original input/result, including fields omitted from the preview.
Mixed text/media results stay JSON instead of dropping non-text blocks.

Question details show recorded selections, custom answers and notes with
Markdown questions/options. Codex choice questions with `isOther: true` add
**None of the above** and focus optional notes when selected; empty notes are
valid. Translations never change the submitted `None of the above` wire value.
Pi/MCP forms without `isOther` keep their existing choices. Recorded other
answers and notes are also shown in question details.
`request_user_input` also restores answers from
historical results; live permission answers take precedence. Answered cards
avoid duplicate results, but retain errors and the full input/result/answers
under **Source**. Pending questions are answered in the conversation.

Tool inputs/outputs display one part at a time, up to 20,000 Unicode graphemes
or 400 source lines. Previous/Next replace the mounted part; visited parts do
not accumulate. Large diffs/Markdown use paged source. JSON formatting and
output preparation run off the UI thread. File mutation details also offer
**View current file**, distinct from the recorded tool input/result.

Inspectors share the conversation's pipeline and SSE subscription. Opening one
freezes tail following, cancels hidden history loading and recording, and hides
the keyboard. Returning retains the transcript anchor. Trimmed selections remain
readable as labeled snapshots; an epoch reset closes obsolete inspectors.

## Long messages and reading layout

User prompts remain inline through 8,000 graphemes and 120 source lines. Larger
prompts show a 2,000-grapheme / 24-line preview and **View full message** opens a
reader with one 4,000-grapheme / 80-line part mounted. Pagination preserves
whitespace, CRLF, emoji and combining sequences exactly; character counts refer
to Unicode graphemes, not UTF-16 offsets.

**Copy full content** uses the clipboard up to 64 Ki UTF-16 code units. Larger
content, or a failed clipboard operation, offers UTF-8 file export through
FileProvider and Android's sharesheet; Binder receives a URI, not the text.
Exports older than 24 hours are cleaned on the next export.

Reading metrics are the web client's (`ui/theme/HapiTypography.kt`):
body/composer/user text 15sp/28sp (`--app-chat-font-size` / `--app-chat-line-height`)
with zero tracking, strict CJK line breaking and line boxes kept whole as a
browser keeps them for a `line-height` (the first line keeps the half-leading
above it and the last the half-leading below: two lines are exactly 56dp);
code/diff/terminal 14sp/20sp in bundled JetBrains Mono NL (SIL OFL, no
ligatures); inline code monospace at 0.88em in a rounded box of its own
(6dp corners, 0.38em of padding on either side, 14.8px above its line's
baseline and 5.9px below — measured on the web); captions 12sp/16sp; markdown
headings 16.8/16/15.2/14.7/14.4/14.1sp semibold as the web's
`markdown-text.tsx`, the second on a 24sp line and the rest on the body's 28sp.
`HapiTypography.wholeLines(style)` gives any style such whole line boxes.
How a line keeps its height when a glyph of it comes from another font —
Chinese, an arrow, an emoji — is under **Text** below.
Markdown blocks sit as the web's margins leave them (`Markdown.kt`, the larger
of two neighbours' margins wins): paragraphs 10dp apart, 16dp above an h1/h2
and 12dp above an h3/h4, lists 10dp, quotes and tables 12dp, a rule 16dp, list
items 6dp; a number ends 5dp short of its text, a disc 12dp. The thread is
divided as the web's `HappyThread` divides it (`messageLayout` in
`ChatTranscript.kt`): the web joins consecutive blocks of one role into a
single message, so the parts of one message touch — a tool part brings 4dp
above and below itself — and only messages are 12dp apart (the web's
`happy-thread-messages gap-3`). An assistant message made of nothing but tool
parts has 4dp above and below it as a whole and no side inset; every other
message has no vertical padding. A 1dp empty row keeps the thread's top
anchor. The thread's own padding is 12dp above the first and below the last;
a short conversation starts at the top. A stopped session shows the web's notice under the header
(`InactiveSessionBanner.kt`): a full-width strip of the subtle background with
12dp around one centered 14/20 line and no button — Reopen is a row of the
header's menu. Content and composer share a centered reading column (`ReadingColumn`,
752dp at most) whose margins are the web's: the composer strip is `px-3`
(12dp), and the thread's `p-3` box adds 4dp inside every row of an assistant
message that is not made of tool parts alone (the web's `px-1`), so reading
text sits 16dp in while the user's bubble, tool-only messages and the composer
run out to 12dp. Bubble widths use actual container constraints, including
split-screen; Android font scaling remains enabled.

The line above the composer is the web's `StatusBar`
(`feature/chat/composer/ComposerStatusBar.kt`): an 8px dot and a word on the
left — green *online*, gray *offline*, blue and pulsing while the session
thinks or runs background tasks, amber when a request waits, green *restoring*
while a reopen is in flight — then the context meter (40×4) with `ctx 73k /
190k` at 10/16, amber from 70% used and red from 90%; the reasoning effort,
`fast`, a mode and the permission mode on the right, all at 12/16. Everything
hangs from one text baseline, with the connection 1px lower, as measured on the
web. Tapping the meter or the permission mode opens the config sheet.

The composer's toolbar is the web's row: 32dp round buttons 4dp apart, the
first 8dp in from the card's edge and hung from the row's top — attach, the
session's settings, the scratchlist-mode switch (amber while on, a count on its
corner), schedule (blue once a time is picked), abort (always there, at half
opacity while nothing runs) — and, at the row's end, dictation with the web's
waveform glyph. A Ready image chip in the tray taps into the shared
`ZoomableImageViewerDialog` (web `AttachmentItem` → `ImagePreview`), showing
the chip's own ≤512px preview; uploading chips and other files stay inert.

The conversation header (`ChatHeader` in `ChatScreen.kt`) is the web's phone
header: a 20dp back chevron in a 32dp button, the title block 52dp in with one
metadata line — the agent's 14dp glyph and name, then the one item that comes
first in the web's order among those switched on in Display → Session header
(project, machine, active time, model, effort, fast, created, updated,
worktree; `ChatHeaderMetadata.kt`) — and 32dp buttons 8dp apart ending 12dp
from the edge: the session's files and ⋮. The session's settings gear is in the
composer's toolbar, where the web keeps it.

The row under a message (`MessageActionsRow`) is the web's `MessageActions`:
20dp tall, 4dp between its items, each a 20dp button with 4dp corners and a
14dp glyph in the hint color. An agent response's row is copy, the history
actions (rewind, fork), share-a-turn, details and the time, drawn once under
the response's last part; a user message's is the same read right to left.
Every message's row carries the share button, a thinking block's and a lone
tool card's too; a system event's line has none. A tool card's title line ends
with how long the tool took (`blocks/ToolTiming.kt`: `18.4s`, moving once a
second while the tool runs or a question waits). The thinking block is the
web's `ReasoningGroup` card and a system event its `SystemStatusLine`: the
event's emoji (⚠️, ⏳, 📦 — 11sp in a 15dp box, since the emoji font draws
larger than the web's at one size), its text and its time, centered at 12/16
and 80% opacity. The three sit in a `FlexRow` (`ui/components/FlexRow.kt`),
which measures a row as CSS flex does — every item starts at its max-content
width, the shrinkable ones give way in proportion down to their longest word,
the rest keep theirs, and the whole is centered — so a long status wraps its
own text instead of squeezing the time into a column.

The conversation's other cards are the web's too, measured on its screenshots
(`ChatCardsSpecimenTest` pins the numbers). A tool card has 20dp corners, a
title that wraps (`break-words`), a detail line in monospace 12/16 (`font-mono
text-xs`) with 8dp under it when there is one and 12dp when there is not, and
its trailing group 2dp higher while the detail line is there. A compaction is
the web's `CompactSummaryCard` (`blocks/AgentEventBlockView.kt`): at most 92%
of the width and centered, 8dp corners on the subtle background with a border,
a header of 📦, *Context compacted*, "· 145,000 → ~12,000 tokens (estimated
after)", the time and a chevron. The header alone is the button that unfolds
the summary (Markdown, 384dp at most, scrollable); a compaction with token
counts but no summary has neither chevron nor button, and one with neither is
an ordinary status line. A Codex `/review` is the web's `CodexReviewCard`
(`blocks/CodexReviewBlockView.kt`): a bordered card 8dp in from either side
whose header carries the verdict and the confidence as bordered badges, then
the explanation, "N findings" and every finding as a white card — priority
badge, title, body, location in monospace — all shown, nothing starts folded.
Generated images, videos and files sit in the web's `GeneratedImageCard`
(92% wide, the tool-card fill and a border). A prompt that opens with `/goal
…` or `$name` shows each directive as the web's `DirectiveChip` — a round
blue chip with a sparkle and the command's name — on the line of the text, or
above it once the text wraps (`extractLeadingDirectives`,
`blocks/UserTextBlockView.kt`); a lone `/compact` is the whole bubble.

### Text

`Text` is the app's own (`ui/components/HapiText.kt`), not Material's: a file
that imports `androidx.compose.material3.Text` again — a screen or a specimen —
fails `TextImportsTest`. It has Material's signature and resolves its
arguments as Material's does. What it adds is the browser's rule for
`line-height`: a line box comes from the style's first font and its
`line-height`, and a glyph that fell back to another font — Chinese, an arrow,
an emoji — does not make the line taller. Android sizes a line by the tallest
font any run of it used, and Compose always asks for that: its
`fallbackLineSpacing` is `true` in every version up to 1.11, and
`LineHeightStyle.Mode.Fixed` only spaces the lines evenly and then pads the
paragraph back. Under Material's `Text` a 12/16 line was 16 with Latin text
and 18 with one Chinese character in it, 14/17.5 was 21, 11/16 was 16.3.

The text is laid out with whole, fixed line boxes and then put where the same
text would sit if nothing in it had needed another font: its first baseline
where that Latin reference's is, as tall as the reference, its baselines passed
on to `alignByBaseline()`, its intrinsic heights read the same way. The
reference is a paragraph of `x` and one of `x x` wrapping onto a second line,
measured once per style with the measurer the theme provides
(`LocalLineBoxes`). Latin text ends up pixel for pixel where Material's `Text`
put it, the trimmed first and last lines of a style included. Two things
follow the web instead:

- A `line-height` under the font's own height, for one line (`10/10`, `11/11`):
  the font's box is centred on the line and the text is as tall as the line,
  as `leading-none` boxes on the web. Compose cannot make a line shorter than
  its font, so the box is cut, not the layout; several such lines keep the
  step Compose gives them.
- What reads a text's box — the accessibility services, the tests — is told
  it the box the caller sees, not the taller one the paragraphs were laid out
  at.

Text is left alone when the rule does not apply to it: no `line-height`, a
style that includes the font padding, inline content, or a span that changes a
font, a size or a baseline.

For the people adding text:

- Give every style a `line-height`. Text without one is not corrected.
- A text's box already is its line. Don't pin a text's height to its
  `line-height` around it (`Modifier.lineBox` once did, in the menus, the
  date picker and the session list): the wrapper only hid the problem.
- Where a text's box decides how tall something is, and the web's element is
  one line, the style needs whole line boxes —
  `HapiTypography.wholeLines(style)`, or `LineHeightStyle(Alignment.Center,
  Trim.None)` in the style itself (the action menu's heading and the date
  picker's weekdays have them). A style that trims its first and last line
  (Material's slots don't; `HapiTypography.caption` and its kin do) is as
  tall as the font's box, in every script alike.

### Code blocks

`CodeBlock` (`ui/markdown/CodeBlock.kt`) is the web's code surface, in either
of its two looks:

- **Markdown's** (`SyntaxHighlighter` + `CodeHeader`): pass `compact = false`
  and `codeEndPadding = 16.dp`. 14/20 text, the language — or `text` — as the
  label, on the body's 28px line (the header 44px with its buttons), the code
  16px from the right edge.
- **The web `CodeBlock`'s own** (the default): tool results and terminal
  output. 12/16 text, the code 32px from the right edge, a label of its own —
  `title` when it is not blank, else the language, else "Code" — on a 16.5px
  line (the header 38px with its buttons, 32.5px without).

Shared by both: the header's 22px buttons (`showActions = false` inside
something that is itself a button), a gutter of line numbers as wide as the
widest of them — three digits at least — in the code's font plus 12px at
either side (`startLine` for a slice of a file), one trailing newline closing
the last line rather than starting another, wrapping at container width when
`LocalCodeWrap` is on and horizontal scrolling otherwise.
`collapseLongContent` cuts the body at `collapsedHeight` under a "Preview
truncated" note when the code is over 18 lines or 1800 characters; what is
cut is laid out at its whole height and clipped from the top, as `max-height`
with `overflow: hidden` does — a text measured inside the shorter box centres
its lines in it.

**Colours** are the web's (`CodeHighlights.kt`): shiki's `github-light` /
`github-dark` — red keywords, dark-blue strings, blue numbers, booleans and
built-ins, purple function, class and command names, gray comments, and
everything else in the code's own colour. The `highlights` library classifies
the C-like languages (with `true` and the scripts' own types read as
constants, and `fun name(`, `class Name(`, `new Name(` and a capital after a
`:` coloured as names); shell — which the CLI output card is passed off as
too — and JSON are two small scanners written here, following the web's
grammar where it is regular: the word that starts a command is a command name
(its built-ins are constants, its control words keywords), what follows is an
argument, options and integers are constants, a quote closes on its own line,
a `#` that starts a word comments the line out, heredoc text is a string.
Still plain here and coloured on the web: types the C-like languages write in
lower case, object properties, template strings, and every other language
(YAML, SQL, HTML, CSS, diffs…).

**The CLI output card** (`feature/chat/blocks/CliOutputBlockView.kt`) is what
a user's `/command` echoes as: a card in the tool card's colour (20px
corners, 12px inside) with the command's name over the output as a code block
labelled "Terminal output" — the tagged sections built and labelled as the
web's `CliOutputBlock` does it (`CliOutputContent.kt`: "Command", "Command
message", "Command args", "Stdout", "Stderr"), a preview over 14 lines or
1600 characters. The card is a button that opens the whole output in a dialog
(`HapiAlertDialog` with a body, `content = …`, and no row of buttons). A
user's command output sits at the end of the row at 92% of it; an assistant's
takes the row. `TerminalText` is the plain terminal-look panel that tool
stdout is still shown in.

### Cards that sit in a message

- **A path in a tool card's title is one word.** The web's titles wrap with
  `break-words`, and Chrome never ends a line after a `/`: a path too long
  for a line is cut where it stops fitting, not at a slash. Android's line
  breaker ends a line after every slash, so `unbrokenPaths()` puts a word
  joiner (U+2060) after each one; the node's text stays as written
  (`clearAndSetSemantics`). Prose wraps as before.
- **The action row under a message** has `mt-1`: 4px. A block that ends with
  a margin of its own — a reasoning card's `my-3`, a review card's `my-1` —
  swallows it, as neighbouring CSS margins collapse into the wider one:
  `MessageActionsRow(afterEndMargin = …)`, which `ChatTranscript` works out
  from the message's last block.
- **The reasoning card** (`AgentReasoningBlockView`) is `aui-reasoning-group
  my-3 rounded-2xl`: 12px above and below it, inside the message. Open, the
  text sits under a 1px rule at 12px from it and 14 from the sides, in the
  foreground color like any other Markdown, in a box at most 60% of the
  window high that scrolls inside.
- **The session status** (`SessionStatusPanel`) is the web's `<details>`: a
  box 12px in from the sides and the top, 6px corners, a hairline border on
  the subtle background; its line reads the title at 12/16 semibold with a
  10px `▼` at the other end; open, a rule and the sections — goal, tasks
  (the same `ChecklistList` the to-do and plan cards draw), subagents,
  terminals — 12px in, 10px under, 12px apart, each under an 11px semibold
  upper-case heading.
- **A generated image the hub cannot serve** shows the web's line under the
  card's title — "{label} is unavailable. HTTP 404" — with the status the
  loader reported; a question with no answer yet leaves no empty room under
  its summary.

Icons the web client has are drawn in its own outlines:
`ui/components/HapiIcons.kt` is generated from the web's SVGs by
`bun run gen:icons` (repo root; the list is `ICONS` in
`web/scripts/icons/generate.ts`, which reads each source file from the
working tree) and holds each as a spec and an
`ImageVector` built by `WebIcon.kt` — a 24-unit box, stroked or filled the
way the SVG is, colored by the `Icon` that draws it. `HapiIconsParityTest`
checks every spec against `shared/icons/hapi-icons.json`. It is what the
transcript draws with — tool cards (the web's glyph per kind of tool, and its
`ToolStatusIcon`: a ring that turns while a tool runs, an amber lock while it
waits on the operator, a red crossed circle when it failed, a green circled
check when it is done), question cards, the row under a message — and the
home and session headers, the session list and its sort-and-filter menu, the
pending panel and the composer. The screens not yet aligned with the web (files,
the scratchlist, share) still use Material Symbols Rounded vector drawables
(`res/drawable/ic_sym_*`, Apache-2.0) and the hand-written glyphs of
`HapiGlyphs.kt`; never emoji or text glyphs. A tool card's glyph is
`ToolCardPresentation.icon`, chosen in `ToolCardPresentation.kt` the way the
web's `knownTools.tsx` chooses it. Inline
actions (plan actions) share `ChatActionButton`: 48dp minimum, 10dp
corners, one filled primary per row; a permission's answers are the web's
pills (below, "The permission card").

The settings pages are the web's (`feature/settings/SettingsKit.kt`, from
`routes/settings/layout.tsx`, `SettingsNav.tsx` and
`SettingsPrimitives.tsx`): every page is the same header — 56dp with a 32dp
round back button, a 20px chevron in the hint color and the title at 18/28
semibold, over a hairline — above a column 12dp in on the left, 10dp on the
right and 16dp above and below, 20dp between its blocks. A block is a 16/24
semibold title over a card (12dp corners, a hairline border, a soft shadow,
rows divided by hairlines). A row is at least 48dp with 12dp of padding, its
label at 14/20 medium and its note at 12/16.5 in the hint color. A one-of-N
choice is a grid (`SettingsChoiceGroup`: two columns by default, 38dp cells
with 8dp gaps and a hairline, the chosen one in the link color over the subtle
background), not a dialog — the display mode, the color theme (with the
web's 28px light/dark swatch), the language, the Enter key, the font sizes
(six narrow columns) and the conversation colors (a 12px dot). The index of a
phone opens with one line and lists the categories without icons
(`SettingsIndexRow`). Build a page with `SettingsPage`, `SettingsSection`,
`SettingsRow` / `SettingsSwitchRow` / `SettingsLinkRow`,
`SettingsChoiceGroup` and `SettingsStepper`; `SettingsSpecimenTest` records
the pages at the web's viewport and asserts these measurements.

The kit also holds the web's own small parts for what a page puts inside its
cards: `SettingsButton` (the web's `Button`: 6dp corners, filled or
outlined, 36dp or 32dp), `SettingsTextField` (its text input: a 30dp box
whose hairline takes the link color while focused), `SettingsMeter` (a share
bar), `SettingsSmallButton` / `SettingsFilledButton` (the usage and storage
pages' buttons) and `SettingsEmptyRow`. The content of the token usage,
storage, machines and passkeys pages is the web's too (`usage.tsx`,
`StorageUsagePie`, `machines.tsx`, `PasskeySettings`), shot against the web
client with the same data by `UsageSpecimenTest`, `StorageSpecimenTest`,
`MachinesSpecimenTest` and `PasskeysSpecimenTest`. A hairline in the web is
part of its box — the first row of a card starts a pixel inside it — so the
kit lays borders out rather than only drawing them.

### The pending panel

What waits ahead of a conversation is the web's `PendingPanelHost`
(`feature/chat/PendingPanel.kt`). While the agent is working, a message sent
now waits for its turn; a send scheduled for later waits for its time. None
of it takes room from the conversation. A tab on the thread's right edge — a
clock, how many things wait and, when one goes out by itself, when — is
centred in the thread above the composer (the strip under the thread is
measured and taken off), 25×44 with its hairline on three sides only and its
background at 90%. It is not drawn when there is nothing to show.

A press opens a sheet from the right over the thread and the composer
(`ThreadSidePanel.kt`, the web's `ThreadSidePanel`): 48dp of scrim stay to
press to close it, the sheet takes the rest up to 384dp, slides in over
200ms and covers everything under the header to the bottom of the window. On
a phone the composer is not drawn while it is open. Its ✕ and the back key
close it; it closes by itself when the last row is gone.

Inside, under a heading with its count ("In line to send", "Scheduled
sends"): a row per message on the subtle background, 8dp corners, its text
at 16/24 in at most three lines, the state under it at 12/16, and 32px
buttons for a finger at the end of its first line. What a waiting row offers
follows the session (`ChatViewModel.buildQueuedRows`, as the web's
`canSteerRow` and `canDeliverNowRow`):

- **⚡** while the agent runs a turn that takes steering. Which flavours steer
  at all is `Flavors.hasActiveSteeringTurn` (`core/protocol`, from
  `shared/src/flavors.ts`): Pi while it thinks; Claude, Codex and OpenCode
  when the CLI reports `agentState.steeringActive`; Aggy and Cursor on ACP
  sessions only; the others never. A session driven from a terminal alone
  offers it in no case.
- **↑** while nothing is being dispatched — the row an abort left behind. It
  posts `deliver-now`; when no runner takes the row, a notice says so.
- **↻** when the delivery could not be made out, and nothing else.
- **"Send"**, a button in words where the arrow was, on a **parked** row: the
  agent is free and has not taken it for a moment and a half (`ParkedTracker`,
  from `lib/parked-messages.ts`) — what a stop left behind, or a row the hub
  holds for a session that is not there. Its words say so ("Stopped. Not sent
  yet"); in a session that is offline they are "Resume and send", and sending
  it resumes the session.
- **✎** hands the text, and its schedule, back to the composer and closes the
  sheet; **✕** drops the message.

While the agent is free, the first message on its way is **not** behind the
tab: the thread shows it after its own messages, as the last thing said, until
the agent takes it (`WaitingPlacement.place`, from `placeWaitingMessages`;
`ChatTranscript(waitingRow = …)` draws it). A message already shown there stays
until it is taken, whatever the agent does in the meantime — the hub reports a
session as thinking from the moment a prompt is queued on it. While the agent
works nothing is shown there and everything waits in the panel; the first in
line rises into the thread when it turns free, arriving with the web's 320ms
entrance (`SendEntrance.kt`). What was waiting when the conversation opened
does not arrive. The panel's count is what is behind the tab only.

**How a sent message arrives** (web `playUserBubbleEntrance`,
`lib/userBubbleEntrance.ts`; `feature/chat/SendEntrance.kt`), played on the
bubble itself, so it turns about its own centre:

- In a conversation too short to scroll, the bubble rises 20px and fades in,
  from 97% of its size, over 320ms.
- In one long enough to scroll, at its bottom, the tail jumps for the row —
  and the list then stands the row gap (12px) short of its bottom, settling
  onto it with the same 320ms and easing, while the bubble is there from the
  first frame at 96% of its size. The web's code moves its whole list down by
  the row and glides it up, but its scroll container is pinned to the bottom
  and follows the list down while it is moved by more than the row gap: what
  is seen on the web is the row's jump less the gap, then the last 12px of the
  glide (measured frame by frame — the row before the new one stands 12px
  lower than it ends for about 110ms, then settles by those 12px). That is
  what is played here.
- A row that arrives while the reader is up in the history rises where it is,
  and the list stays put; a reader who takes the list while it settles is left
  where they put it.

A send still on its wire can be stopped from its row too — see "A send stopped
on its wire" below — and messages typed behind one still on its way wait here:
see "Sends typed behind another".

### The line under a prompt

A message the agent does not have yet says what is becoming of it under its
text, inside the bubble (web `UserSendState.tsx`; `feature/chat/UserSendLine.kt`):
a 16px line 4px under the text, 11px words in the bubble's text colour at 60%,
and at its end what can still be done — 32px buttons for a finger that
overhang the line by 8 above and below, so the bubble gains one line only. A
spinner (12px) while the message is on its way, the clock (14px) once it waits
or is parked, the failure's mark in red — the web's own SVGs, generated into
`HapiIcons.SendSpinner` and `HapiIcons.SendFailed`: the spinner is a ring at
30% with a quarter of it whole, turning once a second (Tailwind's
`animate-spin`), and every size in it is 14/16 of the SVG's, as on the web. The
words give way first when the line is narrow; the buttons keep their room.

`UserSendLine` lays itself out (`Layout`, no weights: what can be done is
measured first, the words last) and reports only what it needs when it is asked
how wide it is. `SendBubble`, in `UserTextBlockView`, measures the text, then
measures the line with the text's width as its minimum: the bubble is as wide
as the wider of the two, up to its 92%, and what can be done always stands at
the bubble's end (web `w-fit` + `ml-auto`). Compose's multi-slot `Layout`
hands its children over as one list per slot, and a `Box` keeps its minimum
constraints to itself unless `propagateMinConstraints = true`.

A **send that failed** stays in the thread as a message with that line in red:
"Not sent · *why*" (the view model keeps why, `sendFailures`), an underlined
**Retry**, ✎ — its text back into an empty composer, unless it carries files —
and ✕, which drops the row (`ChatViewModel.editFailedMessage` /
`dropFailedMessage`). One the hub echoed is cancelled there first — see "A
send stopped on its wire".

### A send stopped on its wire

A message just sent is on its wire until the hub has echoed its row: until then
there is no row of it at the hub to cancel, so ✎ and ✕ on its row stop it on
this device — ✕ is "Cancel sending" there (web `stopSend`, `cancelRow` and
`handleEdit` in `queuedMessageActions.tsx`, `lib/abortedSends.ts`,
`useAbortedSendReconciler.ts`; `ChatViewModel.stopSend` and the ledger in
`core/data/…/send/AbortedSends.kt`).

- **✕** aborts the request and the row goes at once. The hub is told at once
  too, by local id and as the page's own request
  (`DELETE …/messages/<localId>?automatic=1`): the request may already have
  landed, or be about to — and a hub that remembers the cancel does not take
  the message in if it lands later.
- **✎** does the same and asks the hub whether its cancel stands, by local id,
  waiting up to 8 seconds. The text goes back to the composer on its word
  `cancelled`, and only into an empty composer (a draft typed meanwhile is the
  user's: the message "was kept as not sent"). `invoked` — the agent took it
  first — puts its row back as sent; `busy` puts it back as one whose outcome
  is unknown; no answer keeps the message as a failed row, "Not sent", to be
  edited from there. Until the composer has the text the message needs a home:
  it is kept with its entry in the ledger (web `keepStoppedSend`), under a new
  id — the hub was told of a cancel for the old one — and is not retried or
  edited again until the hub has said the cancel stands.
- Stopping the request cannot recall what the hub may already hold, so the
  cancel is remembered until the hub has answered for it. What turns up in the
  conversation settles it — a row still waiting is cancelled for real, one
  already taken reads as sent — and the hub is asked by local id after 1.5s,
  then again after 4, 10, 30 and 60 seconds (the last wait repeats) until it
  is settled or ten minutes have passed. Each way it went is said once:
  "Cancelled"; "The server has nothing of this message yet; whether it was
  cancelled is checked again"; "Could not reach the server to cancel — it is
  tried again"; "The agent had already taken this message, so it could not be
  cancelled."; "Could not cancel — the message is still there" (its row comes
  back); "Could not confirm the message was cancelled — check the
  conversation". A message sent again (a retry) stays watched after the hub's
  answer for one row of it.
- The ledger is one for the hub, lives as long as the app and is kept on disk
  (`aborted-sends.json` under the hub's snapshot directory): leaving the chat
  or closing the app does not leave a cancelled send unwatched, and a copy kept
  for an edit comes back as its failed row. What is said while the chat is
  closed is said when it opens.
- ✎ on a failed row the hub echoed cancels it there first, or the text handed
  back would send the message twice; dropping a failed row the hub never
  echoed tells the hub of the cancel as well — its request may have landed
  after all. A send stopped while its session was being resumed does not go
  out.
- A message **typed behind another send** and not posted yet is this device's
  alone: ✕ on its row drops it where it is — the row goes and "Cancelled" is
  said at once — and ✎ hands its text back at once; the hub is asked nothing
  and nothing is entered in the ledger, for nothing of the message ever left
  this device. One of them sent before (a retry) is remembered as a stopped
  send, as above: an earlier request of it may be on its way. See "Sends
  typed behind another".

Said as toasts, as on the web — see "Toasts".

### Sends typed behind another

In a live conversation the composer is never locked by a send on its way (web
`isComposerLocked` in `useSendMessage.ts`; `ChatViewModel.sendMessage`), so
the next message can be typed and sent at once. Every row goes up the moment
its message is sent; one request is on the wire at a time, in the order typed
(web `SendPipeline` and `pump`; `ChatViewModel.runTheWire`).

- **Where the rows are.** The thread shows one message on its way at a time,
  as ever; the ones typed behind it wait in the pending panel like any
  waiting row — "Queued · waiting for the agent", their ✕ reading "Cancel
  sending". The row in the thread says "Sending…" from the moment it is sent,
  and still does once the hub has it: until the agent takes it, "sending" is
  the honest word (web `getUserSendPhase`).
- **When the next one goes.** A message typed behind another stays on this
  device until the agent has taken the one before it — its row is marked
  invoked, has failed or is gone — or two seconds have passed
  (`SEND_ORDERING_GRACE_MS`; `holdTheQueueFor`): the CLI hands the agent
  every prompt waiting in its queue as one turn, so two posted back to back
  can reach the agent as a single prompt. One that did not reach the hub
  holds nobody back, nor does one scheduled for later.
- **Stopping one here.** ✕ drops it at once and ✎ hands its text back, with
  the hub asked nothing (see "A send stopped on its wire"). A message
  retried from its failed row takes the same road, and its place at the end
  of the line (web `putSendBehindTheLine`): it was sent before, so its ✕ is
  remembered for the reconciler.
- **A conversation that is not live** still locks the composer while a send
  is on its way: it is resumed first.
- **The conversation left for good** with sends waiting: the request out is
  not the screen's to interrupt, and what was typed behind goes out too, one
  after the other.
- **A request the hub turns away** — it had been told of a cancel for a
  message of that id before the request arrived (`cancelledBeforeArrival`) —
  leaves no row and holds nobody back.

Not as on the web yet: what is typed behind a send is kept in an outbox there
and sent again after a reload; here a message that never left this device is
not kept across the app being killed.

### A send that gets no answer

A POST that never settles would leave its row spinning for ever. Ten seconds
after its request went out with no answer, the row says "Not sent" — with
nothing after those words, for nothing is known of why — and offers what a
failed row does: Retry, ✎ and ✕ (web `SEND_WATCHDOG_MS` in
`useSendMessage.ts`; `ChatViewModel.watchForAStall`). Only how it looks: the
request goes on, and what it settles to overwrites it — the hub's answer puts
the row back as sent or queued, a failure says why.

- **Retry** puts the row on its way again at once, behind the request still
  out; once that is answered the retry follows (the hub knows a message by its
  local id, so there is the one row).
- **✕** takes the row away and stops the request here — aborted, as ✕ on a
  send on its wire does — and tells the hub at once; **✎** hands the text back
  and does the same. (The web lets the request go on there, and relies on the
  hub remembering the cancel.)
- The hub's own row of the message may turn up before the answer does. If the
  answer is then lost, the send is not said to have failed: the hub has the
  message, and the row goes back to what the hub has (web `onError`).
- The ten seconds are counted per request: one retried into a resumed session
  gets its own. Nothing is said of it once the screen is gone for good, nor of
  a row stopped on its wire meanwhile, and it is said once.

### Toasts

What the app has to say of what became of what the user did is said as the
web says it: a toast over the top of the page (web `lib/toast-context.tsx`,
`components/ToastContainer.tsx`, `components/ui/Toast.tsx`;
`ui/components/HapiToast.kt`).

- **The strip**: one for the whole app (web `ToastProvider`, once at the
  root): `AppToasts` composes the pages under `LocalHapiToasts` and draws
  the strip over them, wherever the user is — a toast said in the list is
  still up when a conversation is opened within its six seconds. It is across
  the whole width under the status bar's inset and 16px, centred; each toast
  as wide as the screen less its 12px margins and at most 384px; several
  stand one under another, 8 between them, the first shown on top; over
  everything else, sheets included.
- **The card**: the web's toast — a 1px border, 12px of padding, a 14/20
  semibold title, a 12/16 body in the hint's colour when there is one, a word
  to press when there is one, and a literal "x". The shadow is Tailwind's
  `shadow-lg`, drawn with `softShadow`.
- **What one says**: a title, and under it what went wrong when there is
  something to say of that — the hub's own words, as on the web. A notice
  with nothing more to say has nothing under its title.
- **How long**: six seconds (web `TOAST_DURATION_MS`) unless the one showing it
  says otherwise. Shown again under the same name, it takes the place of the
  one there, its time starting over. A touch on it, its "x" or its word takes
  it down; the word does what it says once it has.
- **Who uses it**: everything the conversation says of a send (the notices of
  "A send stopped on its wire" and "Sends typed behind another", of a cancel,
  a steer, a send now, a resume that failed), what the chat screen says of an
  attachment, the microphone, the camera and an export — and the notice of a
  stop, which is a toast on the web too: under its own name, up until it is
  closed, its word leaving it in place for what follows the stop to say. On
  the session list: a pin that could not be updated, a session archived (its
  name under the title, and a word that reopens it), an export saved. In the
  files: a download that failed. The scratchlist's notices. Nothing is said
  in a Material snackbar any more. Leaving a conversation takes the notice of
  its stop down with it; the rest stays up for its time, as the web's do.
- **A toast the hub pushes** (web `handleToast`: a permission request, an
  agent waiting for input, a task that finished, a scheduled message that
  could not be sent…) is put into the user's words by
  `feature/toasts/IncomingToast.kt` (web `lib/incoming-toast.ts`: the hub
  writes English and is told apart by its title; an agent's, a session's or a
  message's name is read out of its sentence) and touched it opens the
  session it is about (`HubToasts.routeFor`).
- **What is not a toast**: an archive or a reopen that failed is the web's
  failure dialog (`components/SessionActionErrorDialog.tsx`;
  `feature/sessions/SessionActionFailures.kt`): its title, what the hub said
  — or, of a request that never got through, that the server could not be
  reached — and the one word "Close", laid out as the web's `ConfirmDialog`
  (`SessionActionFailuresTest`). Failures wait their turn, the oldest first.
  Of a mark-read or a machines refresh that failed nothing is said, as on the
  web.
- **Not a toast either: what the dialog that asked keeps** (web
  `ConfirmDialog.tsx`, `RenameSessionDialog.tsx`, `DeleteSessionDialog.tsx`;
  `feature/sessions/SessionOpsDialogs.kt`, `DialogFailures.kt`,
  `feature/chat/ConversationHistoryDialogs.kt`). The rename dialog, the delete
  dialog and the fork / rewind confirms wait for the hub's answer: the button
  says the request is on its way ("Saving…", "Deleting…", "Forking…"), Cancel
  is disabled, and a refusal is said in the red block under what the dialog
  asked (`HapiDialogError`: `bg-red-50 p-3 text-sm text-red-600`, and in a
  dark theme `bg-red-900` at a fifth with `text-red-400`) — the dialog stays,
  and asks again. It closes only once the hub did it. The request itself runs
  on the view-model's scope (`runOnScope`), so the store's optimistic write is
  settled by the answer even if the dialog is closed before it.
  - A rename the hub refused says one sentence, `dialog.rename.error`, whatever
    the hub said of it; so does a title that would not generate
    (`dialog.rename.generateError`). Saving the field takes the focus from it
    (the web's field is disabled while pending), so the keyboard goes. While a
    save *or* a generation is on its way, Save reads "Saving…" — the web's
    `isPending` covers the suggestion's request as well.
  - A delete the hub refused says what the hub said (`apiErrorMessage`); of a
    job of the session's that is still reporting it names the job
    (`dialog.delete.liveMeter`); otherwise a job it outlived gets
    `dialog.delete.attachedJobConflict`; a request that never got through
    says the server could not be reached.
  - The close button, back and a touch outside still close the rename and
    delete dialogs while their request is on its way, as on the web; of a
    request that fails after that nothing is said, as on the web. The fork /
    rewind confirm refuses dismissal while confirming (as the web's does).
  - The words of these dialogs are the web's: the title and the description
    of the delete dialog, the fork / rewind confirms (`message.fork.*`,
    `message.rewind.*`), the pending labels.
  - The conversation's rename dialog has "Generate" when the hub suggests
    titles (capability `titleSuggestion`; web `SessionHeader`).

- **The other notices of the conversation, each where the web puts it**
  (batch 35; read site by site in `web/src`):
  - A toast with the hub's reason under the web's title: a steer that failed
    (`queuedMessages.steerFailed`), "Send now" that failed
    (`deliverNowFailed`), a translation toggle that failed (the title is
    `dialog.error.default`), an edit of a message the agent had already
    taken (`editAlreadyInvoked`). `chatNoticeToast` has the words;
    `ChatNoticeToastTest` pins them.
  - A toast with **Retry**: a setting the hub did not confirm the change of
    (model, permission mode, effort…; web `reportChangeNotConfirmed`) —
    "Change not confirmed", the hub's reason (or that the server could not be
    reached), and a way to make the same change once more. The session is
    asked for again, as the web asks.
  - The app's failure dialog, not a toast: a reopen the hub refused from the
    conversation's menu (web `reportSessionActionFailure`). The queue of
    those failures is the app's one, mounted once at the root
    (`LocalSessionActionFailures` in `AppToasts`), so the list and a
    conversation report to the same dialog.
  - A resume that did not happen, said the web's ways (batch 40; web
    `lib/sessionResume.ts`'s `resumeFailure`, `feature/chat/ResumeFailures.kt`):
    a toast whose title and body say what kept the session from coming back —
    the hub's `resume_unavailable` ("This session cannot be resumed right
    now" + its sentence), `no_machine_online` ("…: its machine is offline" +
    its), any other refusal ("Resume failed" + the hub's own sentence, not
    the envelope), a line that failed ("Resume failed" + "Could not reach the
    server…"), a wait that ran out ("Resume failed" + how long it waited) —
    and the same Reopen of the card over a send that could not resume it.
  - A send that failed goes where the web's does (batches 40–41; web
    `useSendMessage.ts`'s `onError`, `HappyComposer.tsx`'s
    `composer-send-error`; `feature/chat/SendErrorLine.kt`, and
    `ChatViewModel.handBackToTheComposer`):
    - **Back to the composer** — to a session that was not live when it was
      sent, whatever the hub or the line said, or one the hub refused as
      `session_inactive` while nothing was typed behind it: the row leaves
      the thread, the text (and its schedule) are put back, and the line over
      the composer says what kept the message — the page's sentence of the
      send's `ResumeFailure` (`chat.sendError.resume*`), else what the error
      said (the hub's own sentence), else `chat.sendError.fallback`. With
      **Reopen** only where the hub refused the send itself as
      `session_inactive` and the session can come back. Nothing is asked of
      the hub for the row that left.
    - **A failed row in the thread, and no line** — a send to a live session
      (the composer was free meanwhile and may hold the next message), one
      with files, a retry (it left no composer), one the watchdog had given
      up on, one from a screen that is gone for good. The row says after
      "Not sent" what the hub said, in its own words (`apiErrorMessage`), or
      the line's — or, when its session could not come back, the page's
      sentence for that (`sendResumeFailures`).
    - **The composer decides**: it must still be the one the send left —
      nothing typed since (typed and taken out again counts), no file added,
      no schedule picked or cleared — and empty. Otherwise the send stays a
      failed row and nothing is said over the composer (web `keepFailedSend`
      and `onClearSendError`).
    - **The line**: under the composer's status line and 8 above the card
      (`ChatComposer`'s `aboveCard` slot), `subtle-bg` with 6dp corners and
      12 × 8 of padding, 14/20 lines in `red-600` (36 tall for one, 56 for
      two); its Reopen is `px-2 py-1 text-xs font-medium` in `red-700` on a
      `red-300` border, 26 tall. While it shows, the card has a 1dp
      `red-500` ring **outside** its edge (`Modifier.sendErrorRing`: drawn
      behind the card a pixel past its bounds, as the web's box-shadow ring
      is — the card keeps its 88). A send that goes, or a Reopen that works,
      takes the line away (web `onSuccess`, `reopenFromErrorAffordance`).
    - The strip of its own that used to stand over the composer is gone;
      `SendFailureReopenCard`'s state (`reopenCard`) still carries the
      reopen's being on its way.
  - Where the web shows the raw `HTTP 500 …: {…}` envelope on the composer's
    line (`classifySendError` reads the error's message), the app shows the
    hub's sentence — what the same failure's row says on both, and what
    `apiErrorMessage` is for. A difference kept on purpose.
- **The permission card** (batch 36; web `ToolCard/PermissionFooter.tsx` and
  `permissionReply.ts`; `feature/chat/blocks/PermissionActionViews.kt`).
  Under a tool that waits for the operator's answer the card is the web's: a
  card of the page's background with a 1dp border and 16dp corners, 12 inside
  the tool card (`CardContent`'s `px-3 pb-3 pt-1`), 13 of padding inside the
  border; "Waiting for approval…" (`tool.waitingForApproval`: 12/16, medium,
  the hint colour); then the answers, 12 under it — full-width pills of 20dp
  corners on the tool card's own ground, 12 × 8 of padding, a 14/17.5 medium
  label (`tracking-tight`), one under another 6 apart. Allow is in the
  success colour, "Allow for session" / "Allow all edits" / "Yes for session"
  in the muted action colour, Deny / Abort in the error colour. Which answers
  a flavor offers is `PermissionActionOptions`: the codex family Yes / Yes
  For Session / Abort; dsh Allow / Deny; everyone else Allow / [Allow For
  Session] / [Allow All Edits, a Claude edit tool] / Deny. Batch 39 carries
  `AgentStatePermissionOption` (`options` on `AgentStateRequest` /
  `AgentStateCompletedRequest` → `ToolPermission.options`, preserved through
  spread merges) so `PermissionActionOptions` mirrors the web's
  `offersSessionGrant`: whenever the pending card's own option list is
  non-empty, "Allow For Session" appears only when the agent offers an
  `allow_always`-kind option (e.g. Hermes one-shot edit-approval /
  model-confirm cards hide it); absent or empty option lists keep the `!dsh`
  flavor fallback.
  - While an answer is on its wire every pill is half opaque
    (`disabled:opacity-50`) and that one shows the web's spinner at its end
    (`HapiIcons.Spinner`, 16dp, a turn a second).
  - An answer the hub did not take is said **inside the card**, never as a
    toast (web `permissionReplyFailed`): 8 under the summary a red block —
    12dp corners, the `badge-error` border, ground and text, 12 of padding
    inside the border — with the hub's own sentence from `{error}`
    (`apiErrorMessage`), else its `code`, else "request failed"
    (`tool.requestFailed`). The card stays and asks again. Once the request is
    gone from the hub's record — a 404, or a 409 that is not
    `session_inactive` — the block says "The agent is no longer waiting for
    this answer." (`tool.requestGone`), and the answers stay under it, as the
    web leaves them, until the conversation comes back without the request.
  - When the card shown may be out of date — the request is gone; the answer
    was sent but the hub's answer could not be read (`engine_unresponsive`);
    the line failed with the request on it — the conversation is asked for
    again (`feature/chat/PermissionReply.kt`; web
    `recoverWindowAfterGapResume`), so a request the agent no longer waits
    for leaves the thread instead of standing there as waiting.
  - A question (`AskUserQuestion`, `request_user_input`) has the web's
    question card instead of a permission card (below, "Question cards").
  - Once no answer is waited for the card shows what the web's footer shows
    then (`permissionFooterContent`; `PermissionStateFooter` in
    `ToolCallBlockView.kt`): "Resolved" as a hint-coloured 12/16 line; the
    reason alone, in the red block, of a refusal or a cancellation that gave
    one; "Canceled: reason" of a canceled `request_user_input`; nothing for
    an approval or a refusal without a reason — the card's own status shows
    it. The status row that used to stand under the header (lock, "Awaiting
    approval", "View full input") and the verdict labels are gone.
  - Specimens: `PermissionCardSpecimenTest` (`perm-card-*`,
    `codex-models-line-*`) pins the box against the web's: the card 28 from
    the left and 356 wide on a 412dp screen, its words 13 in, the answers
    33.5 tall, 6 apart, 12 under what precedes them; a one-line red block 34,
    one of two lines 50.

- **Question cards** (batch 38; web `ToolCard.tsx` over
  `components/ToolCard/AskUserQuestionFooter.tsx` and
  `RequestUserInputFooter.tsx`, `askUserQuestionOptionCard.tsx`;
  `feature/chat/blocks/QuestionToolCard.kt`). A question waiting for its
  answer is the tool card itself: the header names it as the web's
  `questionToolPresentation` does while it waits — the first question's
  header, "Question", or "3 Questions", in English as on the web, and no
  detail line — with the waiting time counting and the lock; and 12 inside
  the card, under the header, sits the answer area, a card of the page's
  background (`p-3`; 16dp corners for `AskUserQuestion`, 8dp and 12 lower
  for `request_user_input`) that says "Waiting for your reply", carries the
  badge "Question" and the step — `[1/3]` in a mono pill, plain mono type
  for `request_user_input` — and closes with a rule and a line of pills.
  - A choice is a pill on the tool card's ground (`AskUserQuestionOptionRow`):
    20dp corners, 12 × 8 of padding, a 16px circle for one choice or a round
    box for several, the label 14/17.5 medium and a mono 12/16 description 4
    under. The whole of it is at 70% until chosen and framed in a 1.5dp line
    of the quote's colour once it is — the label in the text colour then, the
    subtitle's before. A `request_user_input` choice is markdown: 15px in
    lines of 24, the label medium and the description in mono, both in the
    text colour. A link inside a choice is text there: the tap picks the
    choice.
  - An `AskUserQuestion` quotes its question (the markdown quote, its text at
    14/24), under the step's own header as a badge when there are several.
    "Other" is one more choice where the agent's form takes a typed answer
    (`allowFreeText`), and choosing it sets a single choice aside and opens a
    field (88 tall, 12dp corners, on the tool card's ground). It may always
    be skipped — the skip is the answer "no" — and goes back and on with
    "← Prev" and "Next →". A native DSH question (the pending request's
    arguments stamped `hapiDshQuestionVersion: 1`) skips just its own step
    instead: Skip marks the step skipped, moves to the next (or submits on
    the last), and the batch carries the reversible structured encoding —
    `__hapi_dsh_ask_user_v1`, a single-element JSON string array of
    `{index: {selected, custom?}}` beside the legacy flat map, so an older
    Hub keeps working — while the reducer correlates the request by tool call
    id, keeps an old-window pending card answerable, and the settled card
    reads the batch back (exact labels, a custom answer named like an option
    kept apart, a skipped question said so).
  - A `request_user_input` sets its question plainly, may offer "None of the
    above", and takes a note: "Add a note" appears on the last line once a
    choice is made and opens a labelled field (60 tall, 6dp corners) that
    takes the focus; a question with no choices is a field alone (88 tall).
    "Dismiss" is offered only when the request says `isBlocking: false`.
  - What the last line does is the web's too. A choice never moves to the
    next step by itself: Next does, and says "Please select at least one
    option or type an answer." in red under the badge row when the step has
    no answer. Submit is always offered, goes to the first step without an
    answer, and shows the page's spinner and "Submitting…" while the answer
    is on its wire; every choice and pill is half opaque meanwhile. An answer
    the hub did not take is said in the same red line (`question-error`). The
    pills are 32 tall, round, 14/20 medium, on the tool card's ground with a
    1px border — "Add a note" quieter, the hint colour on the subtle ground —
    and half opaque while they cannot be pressed. A field with the focus
    wears a 2dp ring in the button's colour in place of its hairline.
  - The words are the web's (`tool.waitingForReply`, `tool.prev` / `next` /
    `skip` / `submit` / `submitting` / `selectOption`, `tool.other*`,
    `tool.requestUserInput.*`, `button.dismiss`), in the four languages. What
    the card no longer says: a "Recommended" badge (the web shows the label
    as written), the "multiple" / "optional" hints, a Details button (the
    header opens the details, as every tool card's does).
  - Specimens: `QuestionCardSpecimenTest` (`q-*`: one question, three
    questions, and the three `request_user_input` kinds, in the states the
    web's were shot in); each card's height is the web's own within a pixel.

- **A Codex session whose models could not be listed** is told so over the
  composer, as on the web (`session.codexModelsLoadFailed`;
  `ChatScreen.kt`'s `CodexModelsErrorLine`): the strip's 12 at either side
  and 8 under, a block of the subtle ground with 6dp corners and 12 of
  padding, 14/20 in red-600 — "Failed to load Codex models: {error}". Of
  other flavors nothing is said, as on the web.
  - The models are asked for as the web's `useCodexModels` asks (batch 37;
    `ChatViewModel.askForTheCodexModelsWhenTheSessionMayListThem` and
    `loadCodexCatalogs`): as soon as a running Codex session is shown and it
    is not driven from the user's own terminal — not only when the settings
    sheet opens, whose opening still asks when nothing has been loaded — and
    once each time the session comes to be such a session, unless asked less
    than 30 seconds before (the web's `staleTime`); a failed listing is not
    asked for again on every word the hub says of it.
  - Which way it is asked is the web's too: a session shared by several
    clients (`capabilities.concurrentClients`) has its own app server and
    lists from it, from the machine's runner only when that target is
    missing; any other session uses the machine's catalog, from the session
    only when the machine says it has no such target. "That target is
    missing" is an answer whose code is `rpc_target_missing`; a failure for
    any other reason is not asked another way.
  - What the line says is the web's reading: the hub's `error` of an answer
    that says `success: false` (else "Failed to load Codex models"), or the
    request's own message.

### Stopping a session

The Stop button starts a stop of its own, and a notice over the top of the
conversation says what is becoming of it (web `useStopSession.ts`,
`StopNotice.tsx`, `Toast.tsx`; `feature/chat/StopFlow.kt`, `StopNotice.kt`).

- The notice is up at once, before anything is asked of the hub: "Stopping",
  what a stop usually takes, and **Force stop**. The composer's Stop button
  turns meanwhile and does nothing.
- The session is stopped when the hub reports its turn as over, whatever became
  of the abort request. An abort nothing could take (no CLI socket in the
  session, or one that did not answer) has the hub end the process at once; so
  does an agent still running five seconds on, or **Force stop**. The hub's
  word for it (`POST /api/sessions/:id/force-stop`, asked with `kill` only for
  a session that could be picked up again) is shown as: `already-idle` /
  `aborted` → "Stopped"; `killed` → "Stopped for good" — the session is offline
  until its next message, with how many scheduled tasks were paused;
  `detached` → "Marked as stopped here" — the hub could only mark it. No answer
  in 35 seconds, or an error, is "Could not stop" with **Retry**.
- Rows a stop left in the queue are parked at once (web `noteStopped`), and the
  notice counts them with a **Send** that sends them all — or resumes a session
  that is offline — and then stays until they are sent or it is closed. Without
  rows it goes by itself: 2 seconds after "Stopped", 8 after the other two. A
  touch anywhere on the notice closes it; it is put back only if the stop
  fails. The notice of a stopped session is over once the agent works again.
- The card is the web's toast: under the status bar's inset and 16px, centred,
  as wide as the screen less its 12px margins and at most 384px; a 1px border,
  12px of padding, a 14/20 semibold title, a 12/16 body in the hint's colour,
  the word to press at the top right and a literal "x". The word's own box is
  24px high as on the web; what takes a finger is the notice's whole height
  beside the words. It stands in the app's strip of toasts, over the
  conversation, with everything else it says (see "Toasts").

### The edges of the window

The app is edge-to-edge (`enableEdgeToEdge()` in `MainActivity`): its pages
draw under the status bar, the navigation bar and the keyboard, and keep clear
of them themselves.

- **The top.** A `TopAppBar` pads the status bar by default. A header drawn by
  hand gets nothing for free: `HomeTopBar` asks with `statusBarsPadding()`,
  search field and button row alike. The first releases of the web styling
  (v29.87–v29.89) left it out, and the home header sat under the notch.
- **The display cutout** is kept clear once, for every page, by
  `HapiAppRoot` — the root `MainActivity` composes the pages in. A cutout can
  be deeper than the status bar (on the stock emulator image with the corner
  or hole overlay it is twice as deep), and no page's top bar should end up
  under it whichever way that bar is drawn. The root also paints the page
  background under what it keeps free, since the framework theme's window
  background follows the system's dark mode and not the app's.
- **The bottom.** A page's bottom strip pads the navigation bar and the
  keyboard (`navigationBarsPadding().imePadding()`, as the conversation's
  composer does); a `Scaffold` without a bottom bar hands the navigation bar
  to its content padding.
- **The icons in the system bars** follow the app's theme, as the web's
  `theme-color` does: `MainActivity` re-applies `enableEdgeToEdge()` with the
  resolved theme whenever the choice changes. Left to the default they follow
  the system's dark mode, which leaves them invisible whenever the theme is
  pinned the other way in Settings.

Specimens cannot show any of this — they are recorded without system bars —
and neither can the ATD emulator image, which has no SystemUI at all. Device
tests need the stock image for it (`TopOfWindowTest` is skipped where there is
no status bar and no cutout): make an AVD from
`system-images;android-35;default;arm64-v8a` for anything about insets.

### Theme

The built-in light, dark and OLED themes are the web client's.
`ui/theme/HapiTokens.kt` is generated from `web/src/index.css` by
`bun run gen:tokens` (repo root) and holds the stylesheet's `--app-*` colors
as a `HapiTokenSet`; read the current theme's in a composable through
`MaterialTheme.hapiTokens`. Property names follow the custom properties
(`--app-chat-user-bg` is `chatUserBg`), so a web component's class names
translate directly. Where a web component names a token, use that token
rather than a Material role.

`HapiTokenSet.toColorScheme()` maps the tokens onto the Material roles — the
accent is `primary`, `--app-hint` is `onSurfaceVariant`, the container ladder
walks the card fill and its hover tone — so Material components paint from
the web's colors as well. `toExtendedColors()` produces `HapiExtendedColors`
(`MaterialTheme.hapi`). Error roles keep Material's defaults.

The color themes (`ThemePresets.kt`) layer over the built-in theme through
`HapiTokenSet.withPreset`, property for property as the web's
`applyColorTheme()`. Material You is opt-in (Settings → Material You
colors); under it `NeutralChatSurfaces` keeps a conversation's surfaces on a
fixed gray ladder, so the wallpaper only tints accents.

None of these colors is copied by hand. `shared/tokens/hapi-tokens.json` is
generated together with `HapiTokens.kt`, `bun run gen:tokens --check` fails
on drift, the web suite `src/hooks/designTokens.test.ts` compares both files
with a fresh generation, and `HapiTokensParityTest` checks every color the
app resolves — each built-in theme, every color theme, the picker's swatches
— against that JSON.

Where the web names a Tailwind color by utility rather than by a theme token
(`text-amber-500`, `bg-red-500`), the app uses `HapiPalette`
(`HapiPalette.amber500`). Those entries — each with the place the web uses
it — are `PALETTE_ENTRIES` in the generator; their values are read from the
Tailwind the web package installs and converted to sRGB the way Chrome
paints them, which `designTokens.test.ts` pins to values read back from
Chrome. Do not write such a color by hand: Tailwind 4's palette is not the
one most references show (`red-500` is `#FB2C36`).

### Visual specimens

`app/src/test/.../specimens/` renders deterministic, non-networked specimens
(Markdown, reasoning, tool cards, approvals, composer states) under Robolectric
native graphics in light/dark/OLED. Ordinary unit-test runs only compose them;
capture images with:

```sh
./gradlew :app:recordRoborazziDebug --tests 'app.hapi.companion.specimens.*'
# → app/build/outputs/roborazzi/specimens/*.png
```

They are review aids for visual changes, not committed goldens or store
screenshots. Roborazzi is pinned to 1.60.0: later releases ship Kotlin 2.3
metadata this Kotlin 2.1 build cannot read.

### The create form

The new-session page is the web's form (batch 42; `router.tsx`'s
`NewSessionPage`, `components/NewSession/*`; `feature/newsession/NewSessionScreen.kt`).
`NewSessionSpecimenTest` measures it against the web's shots.

- **The frame.** The page header — `ui/components/HapiPageHeader.kt`, which
  the settings pages use too — is a 56dp row with 12dp of padding: a 32dp
  round back button with a 20dp chevron in the hint colour, the title 8dp
  after it, over a hairline. Settings titles are 18/28 semibold, this one
  16/24 ("Create Session", the web's words). Under it one column of rows:
  every row is 12dp in on the left and 10dp on the right (`px-3`, cut to
  `pr-[10px]`), 12dp above and below its parts, 6dp between them (`gap-1.5`;
  8 where the web has `gap-2`), and a hairline under every row but the last
  (`divide-y`). A label over a control is 12/16 medium in the hint colour;
  where the web has it, `(optional)` follows in the normal weight.
- **A select** is 38dp tall — 8dp corners, a hairline, the text 12dp in and a
  16dp chevron 12dp from the end; the machine's own has 6dp corners and the
  text 8dp in — at half strength while disabled, showing the chosen row's
  label, else the first row's (as a native select does). A touch opens its
  rows as a view menu centred under it, the chosen one marked.
- **The machine.** The option reads `displayName | host | first 8 of the id`,
  ` (platform)` and ` · CLI <version>`, and ` · UPDATE REQUIRED` while an
  online machine's runner lacks a capability the hub requires. With no
  machine the select says "No machines available", while they load
  "Loading machines…". The runner's last spawn error is a red line of its
  own under the row. (The CPU / memory line the app had under the select is
  gone: the web has none.)
- **The directory.** A 38dp field (`p-2`: `HapiTextFieldSize.Roomy`) whose
  focus is a 2dp ring in the link colour round its hairline, with **Browse**
  — the subtle ground inside a hairline, the web's folder icon at 14dp — at
  its end. The recent paths are chips that show a path's last two segments
  (`getPathDisplayName`; 4dp corners, 24dp tall, at most 200dp wide) under
  "Recent paths:". What became of the path is said in a box 4dp under:
  red-50 with red-600 words in a light theme, red-900 at a fifth with red-400
  in a dark one, when it cannot be used; a tenth of amber and the hint
  colour when the session will have to create it. The autocomplete's rows
  float under the field as a view menu, as wide as it. The field types a path
  as it is: no capitals of the keyboard's own, nothing corrected. It — and
  Worktree's name field — keeps what is typed itself while the form echoes
  it back (`TypedText`): the form's values come back from the view model a
  hop after each key, and a field bound to them was set back to the older
  text between keys, so letters typed fast were dropped or set down after
  what followed them. What is typed is passed on at once; the form's echo of
  it is told from a change made elsewhere (a path picked, a draft restored, a
  history's directory), and only such a change replaces the field's text.
- **The session type.** The radio is the page's, as Chrome draws it: 13dp, a
  1dp ring — the accent when chosen, a mid grey (`#767676`, `#858585` in a
  dark theme) when not — round a 7.8dp dot of the accent, on Chrome's dark
  grey in a dark theme. Simple is a 34dp row: the radio, the name at 14/20
  and its description at 12/16 in the hint colour, 8dp apart. Worktree's name
  and description share the rest of the line as two flex items do — measured
  as they would each be on one line, then shrunk in proportion to how long
  they are, the name no narrower than its longest unbreakable piece — so in
  Chinese the three-character name breaks over two lines beside a description
  of two, and in English the name keeps one line while its description takes
  two. A touch anywhere on the row picks Worktree, as one anywhere on
  Simple's row picks Simple. Once it is chosen, the name's field (`px-2
  py-1`: 30dp) takes the description's place, with the app's own check of the
  name under it.
- **The agents.** In the catalog's order, whatever order the machine
  answered in (Antigravity and Berry before Claude; batch 43 — the app took
  the answer's order until then): one radio per installed agent — a 16dp
  icon, the name at 14/20 — 12dp apart on a line and 8dp between lines, each centred in its
  line as the web's stretched items have their content; the lines are made as
  CSS `flex-wrap` makes them (`AgentLines`: an item is never squeezed into
  the rest of a line, as Compose's `FlowRow` squeezes it). **More Agents** (a 26dp outlined word with a
  14dp chevron that turns over when open) shows the rest at 70% with why:
  `(Not installed or not on PATH)`, or `(Invalid runner configuration)` when
  that was the hub's reason; a flavor the hub did not speak of counts as not
  installed. Under them one line at most: still checking (the hint colour),
  the check failed (red: the page's own sentence — "Could not check
  installed Agents.", or that the machine's runner is outdated — never the
  hub's envelope; an underlined **Retry** ends the row, and a sentence that
  wraps leaves it a 16dp word centred beside the text, 12dp after), or none
  installed (red, with nothing to press) — and nothing at all before a
  machine is chosen, since nothing is asked then.
- **The rest.** The model, the effort, the permission mode, the collaboration
  mode, the fast mode and the agent mode are select rows — the effort,
  collaboration and fast ones `(optional)`; the app's two effort lists (launch
  and reasoning) share the web's one label, and Claude's unset row reads
  "Default" as every effort list's does. **The permission control is the
  web's for each flavor** (batch 43): every flavor with launch modes of its
  own has the mode select — Antigravity (Request Review, Accept Edits, Plan
  Mode, Always Proceed) and Cursor (Default, Plan Mode, Ask Mode, Debug Mode,
  Auto, Yolo) included; until then the app had its YOLO toggle for those two
  and sent `yolo` where the web sends `permissionMode`. Antigravity has no
  Default and starts on Request Review; a form carrying a mode the flavor
  lacks sends the flavor's own default, never that mode. Berry is the one
  flavor still on the web's 36×20 YOLO switch (what it does, the line under
  it, and the native mode it maps to); Pi's permission is managed — the web's
  two-line note under the label. The model pickers of
  Antigravity, OpenCode and Cursor keep their states in the same frame (a
  12dp spinner, the outlined Retry, the line that says Cursor has no models
  yet). What went wrong is a red 14/20 line of its own. Then **Cancel** and
  **Create** at the right, 8dp apart; Create shows the web's spinner and
  "Creating…" while the session is being made, and "Create and make
  directory" once a missing directory is confirmed.
- **The words are the web's**, in the four languages: the title, Browse, the
  no-machines line, "Recent paths:", the worktree description and
  placeholder, the three agent lines and why an agent is missing, the effort
  label, "Permission Mode", and what the page says of a directory that does
  not exist. (The web has no Russian for four of the new lines: they are
  written here.) Where the web says `newSession.model.default` for the row of
  a picker that means nothing picked, the page says it in its own language
  (默认 / デフォルト / По умолчанию): Antigravity's and OpenCode's model, Pi's
  and OpenCode's thinking level; Claude's, Codex's and Grok's lists read
  "Default" on the web in every language, and so here. "Failed to load
  models: …" is the web's sentence in each language too. (Antigravity's
  sign-in wall keeps the app's own words on purpose: the web has no Chinese,
  Japanese or Russian for them.)
- **Claude, Cursor, OpenCode and DSH import a local history** (batch 45, the
  owner's decision): the strip under the agents is the web's
  `LocalSessionImportActions` — the title at 12/16 medium, a line at 11px
  that ends in an ellipsis, Clear while a history is chosen, a 30dp **Choose
  history** at the end that says it is scanning and takes no press while the
  list is read — in each flavor's own words, cut from the web's locale files
  (`claudeImport.*`, `cursorImport.*`, `opencodeSync.*`, `dshSync.*`). It
  opens the web's one `LocalSessionImportDialog`: a header at the left, the
  amber warning where the flavor has one (Claude, Cursor, OpenCode), the
  count beside Clear all and Select all, the bare directory select and the
  search, the rows in a box at most half the window high — Chrome's own 16px
  checkbox, the title with the "Imported" pill, the last message, the date —
  and Cancel and Import. Confirming one row chooses it on the strip and
  makes its directory the form's; more than one is the bulk import, said as
  the web's toasts. **Create with a history chosen imports it** with the
  form's launch choices (Claude: model, effort, permission mode; DSH: model,
  permission mode, and a reasoning effort only when one was picked; OpenCode:
  model, reasoning effort, permission mode; Cursor: none) and opens the
  session it made. The list is `GET /api/<flavor>/sessions`, the import
  `POST /api/<flavor>/import-sessions`; the app's toasts are under a dialog
  window, so a failure that keeps the dialog open is said in it as well. The
  web has no Russian for the OpenCode words: they are English there and here.
  Not carried: the directory browser sheet and the Codex and Pi import
  dialogs are Material's still.
- **The hub's spawn defaults are read, as the web reads them** (batch 44, the
  owner's decision): the form opens on what Settings → General holds for new
  sessions (`peerSpawnDefaults` of `GET /api/hub-settings`; stock: the agent
  Claude, the permission mode Yolo, Claude's model Sonnet), so its selects
  read "Yolo" and "Sonnet" before anything is touched — the permission mode
  mapped onto each flavor's own (`resolvePermissionModeForFlavor`: Claude's
  `bypassPermissions`, Antigravity's `always-proceed`, Grok's
  `bypassPermissions`; Berry's YOLO switch on), and the hub's model of the
  flavor where it has one (a model the machine's catalog does not list is
  dropped there, as a remembered one is). What wins over the hub: the agent
  picked last (it is remembered, as the web's `hapi:newSession:agent` is),
  what the user chose before the defaults arrived, and what the machine and
  the flavor remember from the last session made there; a restored draft is
  the user's own form and is not seeded. **Create waits until the defaults
  have been read once** (`hubDefaultsPending`), and a hub that cannot say
  leaves the page on its own defaults. The app's settings page cannot edit
  these defaults yet (the web's can).

## Connection status and home filters

The web client's menus and dialogs live in `ui/components/HapiMenus.kt`,
`HapiDialogs.kt`, `HapiButtons.kt` and `HapiTextField.kt`. A dialog is the
web's `components/ui/dialog.tsx` (`HapiAlertDialog`): the screen's width less
24dp (14dp at either side under the 512dp cap), a centered title, a round
close button, and buttons at the end of a row (`HapiButton`: filled,
secondary, outline, destructive).

**P7c: one floating idiom — the centred dialog.** Every surface that is a
*choice* is a centred dialog now, and its rows are the menu's own
(`HapiMenuItem` / `HapiMenuHeading` / `HapiMenuSeparator` /
`HapiMenuDetailItem`), so the wording, the check marks and the colours did not
move — only the frame:

- the **sort & filter** view menu and the **hub switch** (home header), the
  share picker's hub switch, the pairing language list, the search-scope
  toggle, the new-session form's selects and the codex workdir filter, the
  files sort menu and the generic `HapiBareSelect` — all `HapiChoiceDialog`,
  a `HapiAlertDialog` with no title and no ✕ whose body is the rows;
- the four **bottom sheets** — the composer's attachment picker, the
  conversation outline, the session config and the scratchlist editor — are
  centred dialogs too, and `HapiBottomSheet` is gone. A sheet that covers the
  bottom half of the phone puts its first row under the thumb and its last
  under the navigation bar, and its 16dp top radius and status-bar-stop scrim
  were the only surfaces in the app with that shape.

Three exceptions stay, and each is a shape a centred dialog cannot be:

- **Fullscreen surfaces** — the zoomable image viewer, the expanded composer,
  the bot-ledger window, the HTML file preview, and the right-anchored
  `ThreadSidePanel` (the pending/scheduled panel, which is full-height and
  opens *over* the conversation you are reading);
- **Action sheets** (操作表) — a **action menu** (8dp corners, a "More
  actions" heading, 40dp rows with an 18dp glyph) opened at the finger that
  long-pressed: a session row, a group header, a file row, the session
  header's ⋮, the composer's send-vs-steer long press — plus the
  `FueCallout` explainers and the composer's status-bar popovers, which point
  at the thing they explain. These stay anchored popups
  (`HapiActionMenu` / `HapiActionMenuAt`), because the anchor *is* the
  subject;
- **Inline autocompletes** — the directory suggestion panel under the
  new-session path field, and the `@`/`/`/`$` composer suggestions, which are
  part of the field you are typing in.

`PopupSpecimenTest`, `HapiMenuPositionTest`, `SessionViewMenuSpecimenTest`,
`HapiDatePickerTest` and `HapiDateRangePickerSpecimenTest` measure them against
the web's screenshots; the dialog conversions pin their own geometry there.

The chat subtitle reserves its height. **Reconnecting · Tap to retry** appears
after four continuous foreground seconds of outage; retry/backoff transitions
do not restart that grace period. Transport state is separate from message
events. Default-network/interface/route changes wake reconnect immediately,
preserving replay cursors; background retries defer until foreground. A local
hub route does not need Android's internet-validation capability.

The home header is the web's layout: a row of glyph buttons (search, **Sort &
filter**, new session, the hub/overflow menu, and **Mark all as read (n)** —
only while something is unread, confirmed in the web's dialog) over a line
naming the machine and counting its sessions. New sessions start from the
header's `+`; there is no floating button and no page title. The hub menu is the only entry for
switching/adding hubs, app settings and sign-out; the active hub is checked.
While any choice differs from its default (a filter, or an order other than
last message with active first) the sort-and-filter glyph takes the link color
and carries a small dot of it, as the web's does. It opens the web's view menu
(`SessionViewMenu`) under the button: **Sort by** last message (default) or
date created and **Active first** (on by default: connected sessions lead the
pinned and recent sections, below manual pins), both persisted app-wide in
`hapi_prefs`; **Show** all / active only / archived only, **Unread only**, and
**Updated date** (checked while a range is set); and, with two or more
machines, the machines with per-machine session counts. A choice applies at
once and the menu stays open for the next; **Reset to default** is offered
only while something differs and puts the filters and the order back.
**Updated date** opens the web's date range picker (`HapiDateRangePicker` in
`ui/components/`): a 288dp calendar floating 8dp under that row, centered on
the screen, with the menu still under it. Two taps pick a range and close it
(the first is the start and filters nothing yet, as on web; the range applies
when the end is picked), its arrows move a month at a time, and its **Clear**
empties the range and keeps the picker open. A touch outside — or back, which
reaches the menu because the picker takes no focus of its own — closes the
menu with the picker; the web's Escape would close the picker alone. Status
and unread filters keep the open session listed; search ranks by relevance with the base
order as tie-break, as on web. Machine choices come from all sessions, including historical
machines; names/IDs determine ordering, never counts. Duplicate names include
IDs; unnamed and unknown machines are labeled. Filters are transient per
home/hub and cleared when no longer valid. The share picker reuses the list
model with the base order.

Under the header there is nothing but the list, as on web (the lens chips
row Android used to have is gone: unread and active are choices of the menu
above, pin-in-progress a Display setting). The list is the web's layout
(`SessionRows`): sessions pinned everywhere under a header of their own; with
**Pin in-progress sessions** on in Display settings, an **In progress** section
over the directories in three buckets — jobs (a running attached job with a
live heartbeat), working (a turn, background tasks) and pending (waiting on
the operator); a session that is merely connected does not float; then the
directory groups, each a sticky header (chevron, name, machine when there are
several, count) and its rows 16dp in and 2dp apart, with a hairline between the
sessions pinned in that project and the rest. A directory longer than
**Sessions before folding** (Display settings, 8 by default) shows that many
rows and a dashed **Expand n** button; unread rows, ones waiting on the
operator and the open session are never folded. Inside a directory: its pinned
sessions first, archived ones last, then the list's order (with Active first
on: connected before stopped, the lately stopped first) by the sort key; a
pending request lifts nothing. Rows outside a directory show `project ·
machine` under the title, rows inside one the worktree's name when there is
one.

Each row is 40dp tall: the agent icon (24dp) carries the web's presence mark
(one per state) — a solid green, breathing, while work runs (a turn, background
tasks, or tool work the hub sees in the transcript tail), a green ring when
connected and waiting, a power mark when stopped or archived — then the title
(14/20; semibold at full strength when unread and at rest, 72% of the
foreground when the session is running and read, 28% when it is not connected
— P7c pulled the two ends apart, so a sleeping row recedes a further notch and
a running one comes up to nearly the ink of an unread title), the marks after
it (an amber, pinging dot for a model error not recovered from; the hand or
speech-bubble icon for a permission or an answer the row waits for, with the
word "pending" in the standard **Status mode**; a clock for scheduled messages
and a repeat sign for tasks the hub runs, in **both** status modes — P7c
dropped that gate, because a schedule the operator set is state, not
explanation, and the mark keeps the web's words and timing either way), and
what trails: todos as `bulb 2/5` (nothing once all are done), `pending n`
(standard mode), a spinner while work runs (blue when the row is unread, the
hint color otherwise) or else an 8dp dot in the theme's success green when
unread (P7c: it was the foreground colour, which read as decoration in the
light theme and vanished into the dark canvas — green is the presence language
the rest of the row already speaks), and the time in the web's words — `just
now`, `6m ago`, `1d ago`, and the date `2026/11/16` past a week; unread at
rest makes it semibold in the link color. With Active first on and no search, a stopped
session shows when it stopped. A running [attached job](../docs/guide/session-jobs.md)
has a line of its own under the title in the web's two spans: `· 40% · 12/30
files · 3h 9m` (or `18 files left`), and, once no heartbeat has come for 15
minutes, a semibold `· stale` in amber before it and ` · no heartbeat · 20m`
after; a 64×4 bar at the end shows the honest fraction (stripes when there is
none). The label gives way first, the status only when the label is down to
32dp. A job keeps the session under **Active only** but moves no presence mark
and — stale — floats no more. Job patches are versioned like web's: a lagged
heartbeat cannot resurrect a cleared job; while a job runs the list re-evaluates
what floats once a minute. `SessionRowsSpecimenTest` measures the rows against
the web's shots, `SessionRowTest`, `SessionBucketsTest`,
`SessionDirectoryGroupsTest`, `SessionPreviewFoldTest` and `SessionListTimeTest`
pin the rules.

Pairing and Settings both link to the [privacy policy](https://hapi.run/docs/privacy).
These controls and notices ship in English, Simplified Chinese, Russian and Japanese.

### Validation status (2026-09-12)

Protocol/data/app JVM suites: 722 tests passed. Debug APK, instrumentation APK
and lint passed. Pixel 6 (Android 17/API 37): installed and visually checked the
home toolbar, hub/settings menu, applying/clearing filters, English/Chinese
switching and code-copy feedback. Code headers keep an 18dp action icon inside
a 48dp touch target, at the trailing edge even with short language labels.
(Since the fork's 18th styling batch the code header is the web's instead: a
22px button with a 14px glyph, 10px from the block's trailing edge — see
`CodeBlock.kt`; `CodeBlockLayoutTest` measures the new size, `CodeSpecimenTest`
the rest of the block and the CLI output card.)

API 36 ARM64 emulator (macOS Hypervisor.Framework): 8 targeted instrumentation
tests passed, including 5 new toolbar/code-layout regressions (320dp width,
English/Chinese, 2× font scaling), exact clipboard/file export and question
details. The full 30-test run was **not all green**: 3 transcript group-anchor
checks and the tool-browser initial-position check also fail with the pre-fix
APK. One question-details timeout passed on targeted rerun; the opt-in frame
probe was skipped. API 37 instrumentation is blocked by the current Espresso
dependency calling the removed `InputManager.getInstance()` method.

Earlier API 29 checks passed 19 chat/reader regressions. No 60/120 Hz device
frame-time, memory, or predictive-back measurements are claimed by these checks.

Unread state uses the hub’s [revision read-state contract](../docs/api/client-contract/read-state.md).
List selection and metadata updates never acknowledge reading. The resumed chat
acknowledges only its rendered tail, with a durable outbox scoped by hub and namespace.

### Single-ceremony Passkey sign-in

Sign-in runs exactly one Credential Manager ceremony. The app builds its own
challenge, base64url (no padding) of the UTF-8 JSON
`{"v":2,"operation":"login","channel":"native","iat":<epoch ms>,"nonce":<43-char base64url of 32 random bytes>}`,
and requests `{challenge, rpId: "auth.hapi.run", userVerification: "required", timeout: 120000}`
with no `allowCredentials` or extensions (`NativePasskeys.nativeLoginOptions`).
`NativePasskeys.loginHub` reads the Hub from the selected credential's v2 user
handle; the app then probes `GET /health` there and posts the assertion to
`POST /api/passkey/login/verify`. The Hub accepts a native challenge only
within [now − 5 min, now + 1 min] and only once; there is no login options
endpoint. The user handle only locates the Hub; the Hub's signature check is
the authentication.

**Enter Hub address manually** passes an expected Hub: the app probes it before
opening the sheet, and the credential must belong to it (equal origin, or the
SHA-256 origin hash for long addresses). A passkey for another Hub fails before
its assertion is posted anywhere. The handle fits 46 ASCII authority bytes; longer
addresses produce an opaque handle, so sign-in without an address reports
"Hub address required" and opens manual entry (a second ceremony in that rare
case). Credentials registered before v2 handles need re-registration. No
central server is involved; the credential must be available through the
local/synced provider.
