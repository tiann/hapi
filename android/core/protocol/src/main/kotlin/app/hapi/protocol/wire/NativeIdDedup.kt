package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/**
 * `NativeIdDedupIdentity` (`shared/src/flavors.ts`): the native id identity
 * the hub merges session rows by, with every part that keeps two rows apart.
 * Carried on the list summary as `nativeIdDedup`. Absent for Kimi, DSH and
 * rows without an id: clients never collapse those. The hub merges confirmed
 * DSH duplicates itself, and clients show both rows until it does.
 */
@Serializable
data class NativeIdDedupIdentity(
    /** Metadata key holding the id (`codexSessionId`, …). */
    val field: String,
    val value: String,
    /** Recorded machine for a machine-scoped field; null when unscoped or none is recorded. */
    val machineId: String? = null,
    /** Runtime binding for a field whose flavor declares one; null otherwise. */
    val bindingId: String? = null,
)

/**
 * Port of `resolveNativeIdDedupIdentity` (`shared/src/flavors.ts`) and the
 * web list's `getSessionDedupKey` (`web/src/components/SessionList.tsx`).
 */
object NativeIdDedup {
    /** Declared id field of each known flavor the hub merges by raw native id. Kimi and DSH are not. */
    private val DEDUP_FIELD_BY_FLAVOR: Map<String, String> = mapOf(
        "agy" to "agySessionId",
        "claude" to "claudeSessionId",
        "codex" to "codexSessionId",
        "copilot" to "copilotSessionId",
        "cursor" to "cursorSessionId",
        "gemini" to "geminiSessionId",
        "grok" to "grokSessionId",
        "hermes" to "hermesSessionId",
        "opencode" to "opencodeSessionId",
        "pi" to "piSessionId",
    )

    /** Every known flavor, including those never merged by raw id. */
    private val KNOWN_FLAVORS: Set<String> = DEDUP_FIELD_BY_FLAVOR.keys + setOf("kimi", "dsh")

    /**
     * `isKnownFlavor` (`shared/src/flavors.ts`): the flavor declares its own
     * native id field. A row without one is a legacy row the hub resolves by
     * the legacy dedup order.
     */
    fun isKnownFlavor(flavor: String?): Boolean = flavor != null && flavor in KNOWN_FLAVORS

    /** Hub legacy dedup order for rows without a known flavor (not the summary display order). */
    private val LEGACY_DEDUP_FIELDS: List<String> = listOf(
        "codexSessionId", "claudeSessionId", "geminiSessionId", "opencodeSessionId",
        "grokSessionId", "cursorSessionId", "piSessionId", "agySessionId", "copilotSessionId",
    )

    /** Only Gemini keeps one identity across machines. */
    private val UNSCOPED_FIELDS: Set<String> = setOf("geminiSessionId")

    /** Codex declares the runtime binding that is part of its identity. */
    private const val RUNTIME_BOUND_FIELD = "codexSessionId"

    fun isMachineScopedField(field: String): Boolean = field !in UNSCOPED_FIELDS

    private fun valueOf(metadata: SessionMetadata, field: String): String? = when (field) {
        "agySessionId" -> metadata.agySessionId
        "claudeSessionId" -> metadata.claudeSessionId
        "codexSessionId" -> metadata.codexSessionId
        "copilotSessionId" -> metadata.copilotSessionId
        "cursorSessionId" -> metadata.cursorSessionId
        "geminiSessionId" -> metadata.geminiSessionId
        "grokSessionId" -> metadata.grokSessionId
        "hermesSessionId" -> metadata.hermesSessionId
        "opencodeSessionId" -> metadata.opencodeSessionId
        "piSessionId" -> metadata.piSessionId
        else -> null
    }

    /** `resolveNativeIdDedupIdentity`: resolved from full metadata, never from the flattened summary id. */
    fun resolve(metadata: SessionMetadata): NativeIdDedupIdentity? {
        val flavor = metadata.flavor
        val fields = when {
            flavor == null || flavor !in KNOWN_FLAVORS -> LEGACY_DEDUP_FIELDS
            else -> listOfNotNull(DEDUP_FIELD_BY_FLAVOR[flavor])
        }
        for (field in fields) {
            val value = valueOf(metadata, field)
            if (value.isNullOrEmpty()) continue
            val machineId = metadata.machineId
                ?.takeIf { isMachineScopedField(field) && it.isNotEmpty() }
            val bindingId = if (field == RUNTIME_BOUND_FIELD) metadata.codexRuntime?.bindingId else null
            return NativeIdDedupIdentity(field = field, value = value, machineId = machineId, bindingId = bindingId)
        }
        return null
    }

    /**
     * `getSessionDedupKey`: rows sharing a key are one conversation, compared
     * exactly as the hub compares them (field, raw value, machine, runtime
     * binding). Null when the row never collapses: no identity, or a
     * machine-scoped id without a recorded machine. Serialized as a JSON
     * tuple because machine and native ids may contain any delimiter.
     */
    fun key(identity: NativeIdDedupIdentity?): String? {
        if (identity == null || identity.value.isEmpty()) return null
        if (isMachineScopedField(identity.field) && identity.machineId == null) return null
        return JsonArray(
            listOf(
                JsonPrimitive(identity.field),
                JsonPrimitive(identity.machineId),
                JsonPrimitive(identity.value),
                JsonPrimitive(identity.bindingId),
            )
        ).toString()
    }
}
