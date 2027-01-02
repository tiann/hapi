package app.hapi.protocol.catalog

import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.NativeIdDedup
import java.io.File
import kotlinx.serialization.Serializable
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Pins the Android mode catalog port to the generated catalog
 * `shared/fixtures/catalogs/modes.json` (built from `shared/src/modes.ts` by
 * `web/scripts/fixtures/modesCatalog.ts`), mirroring the iOS port
 * (`CatalogTests.portMatchesGeneratedModesCatalogExactly`): any drift between
 * the generated catalog and this port turns CI red.
 *
 * Fixtures dir resolution is the same as [app.hapi.protocol.wire.FixtureDecodingTest]:
 * the Gradle test task injects it as the `hapi.fixtures.dir` system property
 * (see `core/protocol/build.gradle.kts`).
 */
class GeneratedModesCatalogTest {

    /** Shape of `shared/fixtures/catalogs/modes.json` (generator type: `ModesCatalog`). */
    @Serializable
    private data class GeneratedModesCatalog(
        val codexCollaborationModes: List<CollaborationEntry>,
        val permissionModesByFlavor: Map<String, List<PermissionEntry>>,
    ) {
        @Serializable
        data class PermissionEntry(val label: String, val mode: String, val tone: String)

        @Serializable
        data class CollaborationEntry(val label: String, val mode: String)
    }

    private val catalog: GeneratedModesCatalog by lazy {
        val path = System.getProperty("hapi.fixtures.dir")
        assertNotNull(path, "hapi.fixtures.dir system property not set (see core/protocol/build.gradle.kts)")
        val dir = File(path)
        assertTrue(dir.isDirectory, "fixtures dir does not exist: $dir")
        val file = File(dir, "catalogs/modes.json")
        assertTrue(file.isFile, "generated modes catalog not found: $file")
        HapiJson.decodeFromString<GeneratedModesCatalog>(file.readText())
    }

    @Test
    fun `port matches the generated modes catalog exactly`() {
        // Every known flavor is present in the generated catalog and vice
        // versa (the catalog only carries known flavors).
        assertEquals(
            AgentFlavor.KNOWN.map { it.id }.sorted(),
            catalog.permissionModesByFlavor.keys.sorted(),
            "flavor key set mismatch between generated catalog and AgentFlavor.KNOWN"
        )
        assertEquals(
            catalog.permissionModesByFlavor.keys,
            NativeIdDedup.KNOWN_FLAVORS,
            "flavor key set mismatch between generated catalog and NativeIdDedup.KNOWN_FLAVORS"
        )

        for ((flavor, expected) in catalog.permissionModesByFlavor.toSortedMap()) {
            val actual = PermissionModes.forFlavor(flavor)
            assertEquals(
                expected.map { it.mode },
                actual.map { it.wireId },
                "mode list mismatch for flavor $flavor"
            )
            for ((actualMode, expectedEntry) in actual.zip(expected)) {
                assertEquals(
                    expectedEntry.label,
                    actualMode.label,
                    "label mismatch for $flavor/${expectedEntry.mode}"
                )
                assertEquals(
                    expectedEntry.tone.toFixtureTone(),
                    actualMode.tone,
                    "tone mismatch for $flavor/${expectedEntry.mode}"
                )
            }
        }

        // Codex collaboration axis: mode list (order included) and labels.
        assertEquals(
            catalog.codexCollaborationModes.map { it.mode },
            CodexCollaborationMode.entries.map { it.wireId },
            "codex collaboration mode list mismatch"
        )
        for (entry in catalog.codexCollaborationModes) {
            val actual = CodexCollaborationMode.fromWireId(entry.mode)
            assertNotNull(actual, "unknown codex collaboration mode in fixture: ${entry.mode}")
            assertEquals(entry.label, actual.label, "label mismatch for codex collaboration mode ${entry.mode}")
        }
    }

    /** Fixture tone strings (`PermissionModeTone` in `shared/src/modes.ts`). */
    private fun String.toFixtureTone(): PermissionModeTone = when (this) {
        "neutral" -> PermissionModeTone.Neutral
        "info" -> PermissionModeTone.Info
        "warning" -> PermissionModeTone.Warning
        "danger" -> PermissionModeTone.Danger
        else -> error("unknown tone in generated modes catalog: '$this'")
    }
}
