import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Android library: transport + persistence layer (see DataModule.kt for the plan).
plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "app.hapi.data"
    compileSdk = 36

    defaultConfig {
        minSdk = 26
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        // No `unitTests.isReturnDefaultValues` here, on purpose: this module's JVM
        // suite touches no `android.*` API at all (`grep -r '^import android'` in
        // src/test is empty), because every place that would have — `MonotonicClock`'s
        // `SystemClock.elapsedRealtime()` — is now a *required* constructor parameter
        // (HubClock, SseEngine, UsageQuotaStore) that the tests supply themselves. So
        // the switch has nothing left to stub, and leaving it on would only offer to
        // answer `0` for a framework call someone adds later: monotonic, standing
        // still, and enough to make a timing assertion pass without time passing.
        // Adding an `android.*` call to this suite must now fail loudly (the mockable
        // jar throws "not mocked") instead of silently reading zero.
        unitTests.all { test ->
            // Golden fixtures live at the repo root (outside the Gradle root
            // dir); the pagination conformance suite replays them against the
            // real MessageWindowStore (same wiring as :core:protocol).
            test.systemProperty(
                "hapi.fixtures.dir",
                rootDir.parentFile.resolve("shared/fixtures").absolutePath,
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
    api(project(":core:protocol"))
    // OkHttp types (OkHttpClient, Authenticator) appear in the public API
    // surface (HubSession, TokenAuthenticator constructors).
    api(libs.okhttp)
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.kotlinx.serialization.json)
    // MachineLabelStore: the machine id → name cache is one `hapi_prefs` entry
    // (the key the settings backup transfers), so it shares the app-wide store.
    api(libs.androidx.datastore.preferences)
    implementation(libs.androidx.security.crypto)
    implementation(libs.okhttp.sse)

    testImplementation(libs.junit)
    testImplementation(libs.kotlin.test)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.turbine)
}
