package app.hapi.companion.feature.newsession

/**
 * A `(wire value, display label)` pair for the option pickers. [enabled]
 * covers per-option gating (grok's Auto mode when the machine reports the
 * capability as false, a model the hub's catalog says this machine cannot
 * use); every static catalog keeps the default. [group] is the gateway a
 * catalog model lives on (its rows sit under its name) and
 * [unavailableReason] the hub's code of why a row is not [enabled] — the page
 * puts it in words next to the label.
 */
data class OptionItem(
    val value: String,
    val label: String,
    val enabled: Boolean = true,
    val group: String? = null,
    val unavailableReason: String? = null,
)

/**
 * Static option catalogs for the create form — data ports of
 * `shared/src/models.ts` (`CLAUDE_MODEL_LABELS`), `shared/src/effort.ts`
 * (`CLAUDE_EFFORT_LABELS`) and the web `CODEX_REASONING_EFFORT_OPTIONS`
 * (`web/src/components/NewSession/types.ts`). Kept in the feature (not
 * `:core:protocol`'s catalog package) because they are create-form option
 * lists, not wire-format contracts.
 */
object NewSessionCatalogs {

    /** `'auto'` sentinel rows use the web's "Default" label. */
    val CLAUDE_MODELS: List<OptionItem> = listOf(
        OptionItem("auto", "Default"),
        OptionItem("opus", "Opus"),
        OptionItem("fable", "Fable"),
        OptionItem("sonnet", "Sonnet"),
        OptionItem("haiku", "Haiku"),
    )

    /** `CLAUDE_EFFORT_OPTIONS`: its unset row reads "Default", as every effort list's does on the web. */
    val CLAUDE_EFFORTS: List<OptionItem> = listOf(
        OptionItem("auto", "Default"),
        OptionItem("low", "Low"),
        OptionItem("medium", "Medium"),
        OptionItem("high", "High"),
        OptionItem("xhigh", "XHigh"),
        OptionItem("max", "Max"),
    )

    /** Static codex fallback when the model row advertises no efforts (web drops `max` for codex). */
    val CODEX_REASONING_EFFORTS: List<OptionItem> = listOf(
        OptionItem("default", "Default"),
        OptionItem("low", "Low"),
        OptionItem("medium", "Medium"),
        OptionItem("high", "High"),
        OptionItem("xhigh", "XHigh"),
    )

    /** Capitalized label for a server-advertised effort id (`high` → `High`). */
    fun effortLabel(value: String): String =
        value.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }
}
