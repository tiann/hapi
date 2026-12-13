# App-specific R8/ProGuard rules.
# kotlinx.serialization ships its own consumer rules; add rules here only when a
# release build actually needs them (verified via :app:assembleRelease + smoke test).

# The instrumentation runner calls androidx.tracing.Trace directly. It is a
# transitive test-runner dependency the release app itself never references, so
# R8 strips it from the minified main APK and every release-type connected test
# crashes at startup (NoClassDefFoundError in AndroidJUnitRunner.onCreate).
# AndroidTest APKs share the main APK's rules, so keep it here.
# Kept unconditionally: the test APK's classes live in a different input set
# than the release app, so an -if class predicate on the runner never fires
# while minifying the main APK (verified: Trace was still removed/renamed).
-keep class androidx.tracing.Trace { public *; }
-keep class androidx.tracing.TraceKt { public *; }
