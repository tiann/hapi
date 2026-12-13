import java.util.Properties
import groovy.json.JsonSlurper
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    // New-session form draft + prefs persist as JSON blobs in DataStore (B-M3d).
    alias(libs.plugins.kotlin.serialization)
    // Visual specimens: `./gradlew :app:recordRoborazziDebug` (README).
    alias(libs.plugins.roborazzi)
    // com.google.gms.google-services is applied CONDITIONALLY below (B-M4a):
    // the plugin hard-fails when app/google-services.json is missing, and the
    // repo must build green without any Firebase project configured.
}

// FCM (B-M4a): official builds inject google-services.json in CI; self-builders
// drop in their own (see ../README.md "Firebase / push"); everyone else builds
// without it — Firebase then never initializes and PushBinding reports push as
// unavailable, so every push code path no-ops cleanly.
val officialBuild = providers.gradleProperty("hapiOfficialBuild").map(String::toBooleanStrict).orElse(false).get()
val localCandidate = providers.gradleProperty("hapiLocalCandidate").map(String::toBooleanStrict).orElse(false).get()
require(!localCandidate || !officialBuild) { "A local candidate cannot be an official build" }
val googleServicesFile = file("google-services.json")
if (officialBuild) {
    require(googleServicesFile.isFile) { "Official builds require app/google-services.json" }
    val expectedProject = providers.gradleProperty("hapiFirebaseProjectId").orNull?.trim()
    require(!expectedProject.isNullOrBlank()) { "Official builds require -PhapiFirebaseProjectId=<official relay project>" }
    val firebase = JsonSlurper().parse(googleServicesFile) as? Map<*, *>
    val project = firebase?.get("project_info") as? Map<*, *>
    require(project?.get("project_id") == expectedProject) { "Firebase project must match the official relay project" }
    val clients = firebase?.get("client") as? List<*>
    require(clients?.any { client ->
        val info = (client as? Map<*, *>)?.get("client_info") as? Map<*, *>
        val android = info?.get("android_client_info") as? Map<*, *>
        android?.get("package_name") == "run.hapi.companion"
    } == true) { "Official Firebase configuration must include run.hapi.companion" }
}
if (!localCandidate && googleServicesFile.exists()) {
    apply(plugin = "com.google.gms.google-services")
}

// Release signing: an UPLOAD key only — Play App Signing holds the real
// distribution key, so a lost upload key is recoverable via Play Console.
// Resolved from gradle properties (user-global ~/.gradle/gradle.properties
// or -P), environment (CI secrets), or android/local.properties (the
// conventional gitignored home for machine-local secrets — NOT part of
// gradle's own property chain, hence loaded explicitly):
//   hapiUploadKeystore          / HAPI_UPLOAD_KEYSTORE           keystore path (~ ok)
//   hapiUploadKeystorePassword  / HAPI_UPLOAD_KEYSTORE_PASSWORD
//   hapiUploadKeyAlias          / HAPI_UPLOAD_KEY_ALIAS          default "upload"
//   hapiUploadKeyPassword       / HAPI_UPLOAD_KEY_PASSWORD       default: store password
// All unset → release builds unsigned; the repo needs no secrets to build.
val localProperties = Properties().apply {
    val file = rootProject.file("local.properties")
    if (!localCandidate && file.exists()) file.inputStream().use { load(it) }
}

fun signingSecret(property: String, env: String): String? =
    (findProperty(property) as String?)?.takeIf { it.isNotBlank() }
        ?: System.getenv(env)?.takeIf { it.isNotBlank() }
        ?: localProperties.getProperty(property)?.takeIf { it.isNotBlank() }

val uploadKeystorePath = if (localCandidate) null else signingSecret("hapiUploadKeystore", "HAPI_UPLOAD_KEYSTORE")
    ?.replaceFirst(Regex("^~"), System.getProperty("user.home"))

if (officialBuild) {
    require(uploadKeystorePath != null && file(uploadKeystorePath).isFile) { "Official builds require a release signing keystore" }
    require(signingSecret("hapiUploadKeystorePassword", "HAPI_UPLOAD_KEYSTORE_PASSWORD") != null) {
        "Official builds require a release signing password"
    }
}

// Local builds without a version override use commits reachable from HEAD.
// Keep the full-history guard on the official path so a fallback cannot use
// an undercounted shallow checkout. Release automation passes an explicit code.
fun git(vararg args: String): String? = runCatching {
    val exec = providers.exec {
        commandLine("git", *args)
        workingDir = rootDir
        isIgnoreExitValue = true
    }
    exec.standardOutput.asText.get().trim().takeIf { exec.result.get().exitValue == 0 }
}.getOrNull()

val gitCommitCount = git("rev-list", "--count", "HEAD")?.toIntOrNull()?.takeIf { it > 0 }
if (officialBuild) {
    require(gitCommitCount != null) { "Official builds require git to derive versionCode" }
    require(git("rev-parse", "--is-shallow-repository") == "false") {
        "Official builds require full git history (shallow clones undercount versionCode)"
    }
}

val hapiVersionCode = providers.gradleProperty("hapiVersionCode").orNull
val berryVersionCode = providers.gradleProperty("berryVersionCode").orNull
if (officialBuild) require(hapiVersionCode != null) { "Official builds require -PhapiVersionCode" }
require(hapiVersionCode == null || berryVersionCode == null || hapiVersionCode == berryVersionCode) {
    "hapiVersionCode and berryVersionCode disagree; pass a single explicit version code"
}
val chosenVersionCode = (hapiVersionCode ?: berryVersionCode)?.let { raw ->
    val code = raw.toIntOrNull()
    require(code != null && code in 1..2_100_000_000) { "Android versionCode must be an integer between 1 and 2100000000" }
    code
} ?: gitCommitCount ?: 1

android {
    namespace = "app.hapi.companion"
    compileSdk = 36

    defaultConfig {
        applicationId = "run.hapi.companion"
        manifestPlaceholders["hapiAppLabel"] = "@string/app_name"
        manifestPlaceholders["hapiPairingScheme"] = "hapicompanion"
        minSdk = 26
        targetSdk = 36
        // Berry releases carry an epoch-second code, independent of the
        // upstream commit count: the standalone repository only has Android
        // history, so a commit count would go backwards on the first import.
        versionCode = chosenVersionCode
        // Berry version = <our semver>-<upstream release it tracks>. CI's official
        // name arrives as hapiVersionName; preview builds pass berryVersionName.
        // Both set at once must agree, so no silent variant name can ship.
        val hapiVersionName = providers.gradleProperty("hapiVersionName").orNull
        val berryVersionName = providers.gradleProperty("berryVersionName").orNull
        if (hapiVersionName != null && berryVersionName != null && hapiVersionName != berryVersionName) {
            throw GradleException("hapiVersionName and berryVersionName disagree; pass a single explicit version name")
        }
        // The release-version script rewrites this default, so the literal
        // must keep the `providers.gradleProperty("hapiVersionName").orElse("…")`
        // shape it pattern-matches on. Preview names arrive as a separate
        // override below, not inside the chain.
        versionName = providers.gradleProperty("hapiVersionName").orElse("0.0.1-v29.270-stack").get()
        berryVersionName?.let { versionName = it }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (uploadKeystorePath != null) {
            create("release") {
                storeFile = File(uploadKeystorePath)
                storePassword = signingSecret("hapiUploadKeystorePassword", "HAPI_UPLOAD_KEYSTORE_PASSWORD")
                keyAlias = signingSecret("hapiUploadKeyAlias", "HAPI_UPLOAD_KEY_ALIAS") ?: "upload"
                keyPassword = signingSecret("hapiUploadKeyPassword", "HAPI_UPLOAD_KEY_PASSWORD")
                    ?: signingSecret("hapiUploadKeystorePassword", "HAPI_UPLOAD_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        // Release-type connected tests run in the app's own process, but the
        // androidTest APK keeps unminified references to runtime classes such
        // as kotlin.LazyKt. R8 renames or removes those facades in the main
        // APK, so a release-type instrumented run crashes at startup with
        // NoClassDefFoundError. Official connected tests therefore use the
        // debug app (the workflow's own choice); profile keeps the previous
        // explicit opt-in, and any release-type test run is refused here
        // rather than crashing on the device.
        // The guard lives at configuration time, so it must read the property
        // directly (testBuildType is not yet assigned here).
        if (providers.gradleProperty("hapiTestBuildType").orElse("debug").get() == "release") {
            throw GradleException(
                "Connected tests against the minified release build are not supported; " +
                    "use the default debug test build or -PhapiTestBuildType=profile",
            )
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            // null when no upload key is configured → unsigned release.
            signingConfig = signingConfigs.findByName("release")
        }
        create("profile") {
            initWith(getByName("release"))
            // Optimized/non-debuggable, but unminified so diagnostic stacks
            // and instrumentation access remain readable. Never distributed.
            isMinifyEnabled = false
            isShrinkResources = false
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
        }
        if (localCandidate) create("candidate") {
            initWith(getByName("profile"))
            applicationIdSuffix = ".candidate"
            if ("release" !in matchingFallbacks) matchingFallbacks += "release"
            // Coexist with the installed app without intercepting its pairing links.
            manifestPlaceholders["hapiAppLabel"] = "HAPI Chat Preview"
            manifestPlaceholders["hapiPairingScheme"] = "hapicompanion-candidate"
        }
    }

    testBuildType = providers.gradleProperty("hapiTestBuildType").orElse("debug").get()

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        // About screen surfaces BuildConfig.VERSION_NAME (B-M4e).
        buildConfig = true
    }

    testOptions {
        // Robolectric specimens resolve fonts, drawables and strings.
        unitTests.isIncludeAndroidResources = true
        // No `unitTests.isReturnDefaultValues`: it used to be on, to keep a JVM test
        // that reached `SystemClock.elapsedRealtime()` through the *production clock
        // default* from dying with "not mocked" — and what it did instead was answer
        // `0`, i.e. a monotonic clock standing still, so `HubGraph`'s forgotten
        // `HubClock()` and every "idle for 45 s" rule were green without measuring
        // anything.
        //
        // Both halves of that trap are gone: the clocks are required parameters now
        // (HubClock, SseEngine, UsageQuotaStore, HubGraph), and a JVM test that is not
        // about time passes `JvmClock.monotonicMs` (a real `System.nanoTime()` reading,
        // `src/test/.../testing/JvmClock.kt`) instead of the Android-backed
        // `MonotonicClock`. Robolectric specimens implement `SystemClock` themselves, so
        // they never needed the switch either. A framework call a test should not be
        // making must now fail loudly rather than read zero.
        unitTests.all { test ->
            // Gradle gives a test JVM 512 MB unless told otherwise. The suite
            // now draws real bitmaps for the share-card tests, and the last
            // tests were dying of a gigabyte on CI (2026-12-11). Two gigabytes
            // leaves room for the bitmap work plus the live fixture heap.
            test.maxHeapSize = "2g"
            // Chat pipeline smoke tests replay golden fixtures from the repo
            // root (same wiring as :core:protocol / :core:data).
            test.systemProperty(
                "hapi.fixtures.dir",
                rootDir.parentFile.resolve("shared/fixtures").absolutePath,
            )
            // The theme parity suite reads the design tokens generated from
            // the web client (HapiTokensParityTest).
            test.systemProperty(
                "hapi.tokens.file",
                rootDir.parentFile.resolve("shared/tokens/hapi-tokens.json").absolutePath,
            )
            // The icon parity suite reads the icons generated from the web
            // client's JSX (HapiIconsParityTest).
            test.systemProperty(
                "hapi.icons.file",
                rootDir.parentFile.resolve("shared/icons/hapi-icons.json").absolutePath,
            )
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(project(":core:protocol"))
    implementation(project(":core:data"))

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.recyclerview)
    // Per-app locales (B-M5a): AppCompatActivity + setApplicationLocales
    // (autoStoreLocales service is declared in the manifest).
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)

    // Passkey sign-in + management (Credential Manager; RP ID hapi.run).
    implementation(libs.androidx.credentials)
    implementation(libs.androidx.credentials.play.services.auth)

    // QR pairing (ScanContract activity-result API; no Play Services).
    implementation(libs.zxing.android.embedded)

    // Generated images (chat, B-M2d2): loader wired in HubGraph over the
    // authed + disk-cached hub image client. coil-svg adds the SVG decoder
    // registered on that loader (and the files viewer's local one); coil-gif
    // adds the animated decoders (GIF, animated WebP) both loaders register —
    // `AnimatedImageDecoder` needs API 28, `GifDecoder` covers 26–27.
    implementation(libs.coil.compose)
    implementation(libs.coil.svg)
    implementation(libs.coil.gif)
    // Generated media (chat, C): raw byte download of non-image generated
    // media (video/audio/file) through the same authed hub client Coil uses.
    implementation(libs.okhttp)

    // FCM push + notification actions (B-M4a). firebase-messaging is always on
    // the classpath; whether it *activates* depends on google-services.json
    // (conditional plugin above) — PushBinding gates every use at runtime.
    implementation(libs.firebase.messaging)
    implementation(libs.androidx.work.runtime.ktx)
    constraints {
        // Version floor only: firebase-messaging → play-services-base drags in
        // androidx.fragment 1.1.0, whose broken permission-result routing makes
        // lintVital reject any ActivityResult use (MainActivity's
        // POST_NOTIFICATIONS prompt). Nothing in the app uses fragments.
        implementation(libs.androidx.fragment)
    }

    // Markdown rendering (B-M2d1). commonmark comes through :core:protocol's
    // `api` too; declared here because ui/markdown walks the AST types directly.
    implementation(libs.commonmark)
    implementation(libs.commonmark.ext.gfm.tables)
    implementation(libs.commonmark.ext.gfm.strikethrough)
    implementation(libs.highlights)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.ui.tooling.preview)
    debugImplementation(libs.androidx.compose.ui.tooling)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
    add("profileImplementation", libs.androidx.compose.ui.test.manifest)
    if (localCandidate) add("candidateImplementation", libs.androidx.compose.ui.test.manifest)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.androidx.test.runner)

    // JVM unit tests (ViewModel combine logic with fake stores).
    testImplementation(libs.junit)
    testImplementation(libs.kotlin.test)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.turbine)
    // Generated media fetch tests: real HTTP round-trip against localhost.
    // Terminal socket client frame-layer tests drive a real OkHttp WebSocket
    // against MockWebServer (same pattern as :core:data gateway tests).
    testImplementation(libs.okhttp.mockwebserver)
    // Visual specimens (Compose rendered under Robolectric native graphics).
    testImplementation(platform(libs.androidx.compose.bom))
    testImplementation(libs.androidx.compose.ui.test.junit4)
    testImplementation(libs.robolectric)
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.compose)
}
