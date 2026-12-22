package app.hapi.protocol.catalog

import app.hapi.protocol.wire.CursorModelSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class CursorModelsTest {
    private fun ids(vararg ids: String) = ids.map { CursorModelSummary(it) }

    @Test
    fun `skus group under their ACP base and replace raw bracket ids`() {
        val groups = CursorModelCatalog.groups(
            available = ids("default[]", "gpt-5.5[reasoning=medium,fast=false]", "grok-4.6", "composer-2.5", "gpt-5.5-high"),
            skus = listOf(
                CursorModelSummary("gpt-5.5-medium", "GPT-5.5 Medium"),
                CursorModelSummary("gpt-5.5-high-fast"),
                CursorModelSummary("cursor-grok-4.6-high"),
                CursorModelSummary("unlisted-high"),
                CursorModelSummary("auto"),
            ),
        )
        assertEquals(listOf("composer-2.5", "gpt-5.5", "grok-4.6"), groups.map { it.base })
        assertEquals(listOf(CatalogOption("composer-2.5", "composer-2.5")), groups[0].variants)
        assertEquals(
            listOf(CatalogOption("gpt-5.5-medium", "GPT-5.5 Medium"), CatalogOption("gpt-5.5-high-fast", "gpt-5.5-high-fast")),
            groups[1].variants,
        )
        assertEquals(listOf("grok-4.6", "cursor-grok-4.6-high"), groups[2].variants.map { it.value })
    }

    @Test
    fun `bracket ids stay the variants when no sku covers the base`() {
        val group = CursorModelCatalog.groups(ids("opus[fast=true]", "opus[fast=false]"), emptyList()).single()
        assertEquals(listOf("fast=true", "fast=false"), group.variants.map { it.label })
        assertTrue(group.holds("opus[fast=true]"))
        assertTrue(group.holds("opus-thinking-high"))
        assertFalse(group.holds("auto"))
        assertFalse(group.holds("opus-mini"))
    }
}
