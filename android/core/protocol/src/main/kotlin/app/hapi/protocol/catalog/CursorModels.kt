package app.hapi.protocol.catalog

import app.hapi.protocol.wire.CursorModelSummary

/** One Cursor base model; every variant value is a complete id the runner accepts. */
data class CursorModelGroup(val base: String, val variants: List<CatalogOption>) {
    /** True when [model] is this base or one of its variants. */
    fun holds(model: String?): Boolean {
        val id = model?.trim().orEmpty()
        if (CursorModelCatalog.isAuto(id)) return false
        return variants.any { it.value == id } ||
            CursorModelCatalog.baseId(id).removePrefix("cursor-") == base.removePrefix("cursor-")
    }
}

/** Port of the web Cursor picker catalog (`web/src/lib/cursorModelOptions.ts`). */
object CursorModelCatalog {
    /** `CLI_SKU_SUFFIXES` (`shared/src/cursorCliSku.ts`), longest first. */
    private val skuSuffixes = listOf(
        "-extra-high-fast", "-extra-high", "-xhigh-fast", "-xhigh", "-high-fast", "-high",
        "-medium-fast", "-medium", "-low-fast", "-low", "-none-fast", "-none",
        "-thinking-high-fast", "-thinking-high", "-thinking", "-fast",
    )

    /** `isCursorAutoModelId`, plus unset. */
    fun isAuto(modelId: String?): Boolean =
        modelId.isNullOrBlank() || modelId.trim().lowercase() in setOf("auto", "default", "default[]")

    /** `cursorCliSkuBaseId`: `gpt-5.5[fast=true]` and `gpt-5.5-high-fast` → `gpt-5.5`. */
    fun baseId(modelId: String): String {
        var base = modelId.trim()
        if ('[' in base) return base.substringBefore('[')
        while (true) {
            val suffix = skuSuffixes.firstOrNull { base.endsWith(it) } ?: return base
            base = base.dropLast(suffix.length)
        }
    }

    /**
     * Groups ACP ids by base and attaches CLI skus to the base they belong to
     * (the CLI keeps a legacy `cursor-` prefix on some). Like the web, a base
     * with sku rows hides its raw bracket ids.
     */
    fun groups(available: List<CursorModelSummary>, skus: List<CursorModelSummary>): List<CursorModelGroup> {
        val byBase = linkedMapOf<String, MutableList<CatalogOption>>()
        fun add(base: String, id: String, label: String) {
            val rows = byBase.getOrPut(base) { mutableListOf() }
            if (rows.none { it.value == id }) rows += CatalogOption(id, label)
        }
        for (model in available) {
            val id = model.modelId.trim()
            // A suffixed CLI sku is a variant row, never a base of its own.
            if (isAuto(id) || ('[' !in id && baseId(id) != id)) continue
            add(baseId(id), id, id.substringAfter('[', "").removeSuffix("]").ifEmpty { baseId(id) })
        }
        for (sku in skus) {
            val id = sku.modelId.trim()
            if (isAuto(id) || '[' in id) continue
            val skuBase = baseId(id).removePrefix("cursor-")
            val base = byBase.keys.firstOrNull { it.removePrefix("cursor-") == skuBase } ?: continue
            add(base, id, sku.name?.trim().takeUnless { it.isNullOrEmpty() } ?: id)
        }
        return byBase
            .map { (base, rows) -> CursorModelGroup(base, rows.filter { '[' !in it.value.orEmpty() }.ifEmpty { rows }) }
            .sortedBy { it.base.lowercase() }
    }
}
