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

The app provides sessions/chat, approvals and questions, new sessions,
attachments, files/Git, Scratchlist, standard dictation, usage/storage,
settings and encrypted-relay or direct-FCM notifications. Model and permission
controls follow agent/session capabilities; usage/storage require the owner
namespace. Settings → Usage shows session totals and CLI account quotas reported
by online runners. See the [native app guide](../docs/guide/native-apps.md) for platform
differences, pairing and features currently available through the web.

- **Session actions:** pin/archive plus Rename, Delete and explicit Reopen
  from the list/chat actions. Delete requires an inactive session. The list's
  long-press sheet follows the web `SessionActionMenu`: a live session offers
  Archive, a disconnected one Reopen and Delete (never Delete while live). It
  also has **Copy reference**, the same `@session` prose the composer inserts,
  copied to the clipboard with a snackbar confirmation. When the hub advertises
  the `titleSuggestion` capability the list's Rename dialog offers **Generate**:
  an unedited generated title is saved as the session summary, anything typed
  or edited as a rename (web `RenameSessionDialog`). The capability is probed
  on list entry and re-probed after a failed probe. Resume or
  Reopen can return another session ID: seed its window, move the draft and
  replace navigation with the returned ID.
- **Composer:** optimistic send, queue/steer where supported, drafts and
  attachments uploaded on selection. Slash suggestions combine session
  metadata and the slash-command RPC. The skills `$` picker ranks
  `GET /skills` like the web (`$` alone: recently used first, then name;
  `$query`: exact / prefix / contains, then a small levenshtein budget) and
  inserts `$name `; recency is kept app-wide, keyed on the lowercased skill
  name. Trigger differences from web, documented in `SkillSuggestions`: the
  query is the whole `$`-led composer text (whitespace closes the menu, like
  the Android slash picker) rather than the word at the caret, and the list is
  fetched once per screen on the first `$` (a failed fetch retries on the next
  `$`), not refetched at every bare `$`.
- **Incoming shares:** Android Share → HAPI accepts single/multiple files,
  captions, text and links. Choose a session on the current or another paired
  hub; stopped sessions require explicit restore before upload. Content is
  added to the existing composer for manual sending. Private, no-backup
  staging survives pairing and process recreation until handoff, with a
  24-hour pending-content lifetime. Once imported, attachments follow the
  ordinary composer lifecycle (they are not persisted as attachment drafts).
- **Dictation:** provider discovery on chat entry picks the first
  `standard`-capable provider. The microphone stays hidden until one is
  available. First use requests `RECORD_AUDIO`; `MediaRecorder` records
  m4a/AAC, multipart transcription inserts text into the draft without sending.
  `DictationController` is tested with recorder/API fakes.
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
   untranslated, matching the web's choices.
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
简体中文. The choice persists in `LanguagePrefs` (DataStore) and applies
immediately via `AppCompatDelegate.setApplicationLocales`:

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

Ordinary chat tools stay compact summaries. Tap a tool or tool group to open a native
Navigation Compose page; Back returns one level, Close returns to the chat.
Groups start at their latest tool, retain their position when returning from
details, and never follow streaming updates automatically. The **Latest tool**
toolbar action scrolls explicitly. Agent processes have their own page with
lazy child rows. Approvals remain in the conversation or a live process page;
ordinary tool detail pages are read-only.

Plan proposals (`ExitPlanMode` / `exit_plan_mode`) start fully expanded in the
conversation, rendering the complete `input.plan` Markdown before approval
controls. Tapping the header folds the card. Plan documents are prewarmed in the
chat Markdown cache and do not use the ordinary tool-output paging budget; raw
input/result remains under Source.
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

Reading metrics match iOS `HapiTypography` (`ui/theme/HapiTypography.kt`):
body/composer/user text 16sp/24sp with zero tracking, strict CJK line breaking
and leading trimmed above the first and below the last line; code/diff/terminal
14sp/20sp in bundled JetBrains Mono NL (SIL OFL, no ligatures); inline code 14sp
on a glyph-hugging chip; captions 12sp/16sp; headings 24/20/18/17sp semibold.
Markdown blocks are 12dp apart, 24dp before a heading and 8dp after one; list
items 8dp. Transcript rows use iOS `TranscriptRowRole` gaps (8dp between tools
or between user prompts, 24dp before and 16dp after a user turn, otherwise
12dp). Content and composer share a centered 720dp reading column with 16dp
minimum side margins. Bubble widths use actual container constraints,
including split-screen; Android font scaling remains enabled.

Chat surfaces stay neutral gray: the static schemes carry hue-free surface
ladders, and `NeutralChatSurfaces` reapplies them over Material You so the
wallpaper only tints accents inside a conversation (presets and OLED pass
through). Transcript icons are Material Symbols Rounded vector drawables
(`res/drawable/ic_sym_*`, Apache-2.0), never emoji or text glyphs. Inline
actions (approvals, plan actions) share `ChatActionButton`: 48dp minimum,
10dp corners, one filled primary per row.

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

## Connection status and home filters

The chat subtitle reserves its height. **Reconnecting · Tap to retry** appears
after four continuous foreground seconds of outage; retry/backoff transitions
do not restart that grace period. Transport state is separate from message
events. Default-network/interface/route changes wake reconnect immediately,
preserving replay cursors; background retries defer until foreground. A local
hub route does not need Android's internet-validation capability.

Home centers the Sessions title between a **Hubs and settings** icon and a
**Sort & filter** icon, keeping the new-session FAB. The hub menu is the only entry
for switching/adding hubs, app settings and sign-out; the active hub is checked.
The icon carries a dot for any applied filter or a non-default order and opens
one Material 3 sheet: under **Filter**, single "label · value" rows for **Machines** (two or
more machines; a menu with per-machine session counts), **Activity dates**
(opens the range picker) and **Show** all / active only / archived only, plus an
**Unread only** switch; under **Sort**, **Sort by** last message (default) or
date created and an **Active first** switch (on by default: connected sessions
lead the pinned and recent sections, below manual pins), both persisted
app-wide in `hapi_prefs`. Home groups sessions by project folder and machine;
worktrees share their repository folder. Tap a folder to fold all its sessions.
Global pins stay above folders; project pins stay inside. Search keeps its flat
relevance ranking. Turn off **Group by project folder** for the original flat
layout. The layout preference persists across launches. **Reset** and **Done** sit in the sheet header. Status and unread
filters keep the open session listed; search ranks by relevance with the base
order as tie-break, as on web. Machine choices come from all sessions, including historical
machines; names/IDs determine ordering, never counts. Duplicate names include
IDs; unnamed and unknown machines are labeled. **Reset** clears the filters (not
the order); filters are transient per home/hub and cleared when no longer valid.
The share picker reuses the list model with the base order.

Each row's agent icon carries the web presence badge (one mark per state):
solid green pulsing while working, solid blue pulsing when only background
tasks run, a green ring when connected and waiting, and a power mark when
stopped or archived. A running [attached job](../docs/guide/session-jobs.md)
counts as working even when the agent is idle or disconnected, keeps the session
under **Active only** unless the session is archived, and adds a line under the meta line:
`label · remaining or percent · elapsed` with a thin bar (determinate only for
an honest fraction), amber with `no heartbeat` after 15 minutes. Job patches are
versioned like web's: a lagged heartbeat cannot resurrect a cleared job.
The home holder follows the active connection instance, releasing the previous
store and filter even when switching back to a previously used hub URL.

Pairing and Settings both link to the [privacy policy](https://hapi.run/docs/privacy).
These controls and notices ship in English, Simplified Chinese, Russian and Japanese.

### Validation status (2026-09-12)

Protocol/data/app JVM suites: 722 tests passed. Debug APK, instrumentation APK
and lint passed. Pixel 6 (Android 17/API 37): installed and visually checked the
home toolbar, hub/settings menu, applying/clearing filters, English/Chinese
switching and code-copy feedback. Code headers keep an 18dp action icon inside
a 48dp touch target, at the trailing edge even with short language labels.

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
