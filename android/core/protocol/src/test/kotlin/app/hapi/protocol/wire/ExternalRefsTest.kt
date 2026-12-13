package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ExternalRefsTest {

    @Test
    fun `parseGithubPrInput accepts shorthand and github or ghes urls and rejects others`() {
        val short = assertIs<ParseGithubPrInputResult.Ok>(parseGithubPrInput("octocat/hello-world#42"))
        assertEquals("octocat/hello-world", short.repo)
        assertEquals(42, short.number)
        assertEquals("https://github.com/octocat/hello-world/pull/42", short.url)

        val prShort = assertIs<ParseGithubPrInputResult.Ok>(parseGithubPrInput("octocat/hello-world#PR 7"))
        assertEquals(7, prShort.number)

        val ghes = assertIs<ParseGithubPrInputResult.Ok>(parseGithubPrInput("https://acme.ghe.com/team/repo/pull/101/"))
        assertEquals("team/repo", ghes.repo)
        assertEquals(101, ghes.number)
        assertEquals("https://acme.ghe.com/team/repo/pull/101", ghes.url)

        assertIs<ParseGithubPrInputResult.Err>(parseGithubPrInput(""))
        assertIs<ParseGithubPrInputResult.Err>(parseGithubPrInput("https://ghe.com/team/repo/pull/1"))
        assertIs<ParseGithubPrInputResult.Err>(parseGithubPrInput("http://github.com/team/repo/pull/1"))
        assertIs<ParseGithubPrInputResult.Err>(parseGithubPrInput("https://example.org/team/repo/pull/1"))
    }

    @Test
    fun `resolveGithubPrChipDisplay honors precedence, staleness, and estate overrides`() {
        val now = 10_000_000L
        val plain = GithubPrExternalRef(
            repo = "org/repo",
            number = 12,
            url = "https://github.com/org/repo/pull/12",
        )
        val plainDisplay = resolveGithubPrChipDisplay(plain, DEFAULT_PR_CHIP_DISPLAY, nowMs = now)
        assertFalse(plainDisplay.hasSnapshot)
        assertEquals("PR#12", formatGithubPrChipLabel(plain, plainDisplay))

        // Terminal openState.merged beats merge.clean + checks.pass.
        val merged = plain.copy(
            openState = "merged",
            merge = "clean",
            checks = "pass",
            statusCheckedAt = now - 1_000L,
        )
        val mergedDisplay = resolveGithubPrChipDisplay(merged, DEFAULT_PR_CHIP_DISPLAY, nowMs = now)
        assertEquals("merged", mergedDisplay.tone)
        assertEquals("merged", mergedDisplay.label)

        // Failing checks beat clean merge.
        val failing = plain.copy(
            openState = "open",
            merge = "clean",
            checks = "fail",
            statusCheckedAt = now - 1_000L,
        )
        val failingDisplay = resolveGithubPrChipDisplay(failing, DEFAULT_PR_CHIP_DISPLAY, nowMs = now)
        assertEquals("needs_work", failingDisplay.tone)
        assertEquals("checks failed", failingDisplay.label)

        // Stale snapshot forces ?#N and unknown tone.
        val stale = failing.copy(statusCheckedAt = now - DEFAULT_PR_STALE_MS - 1L)
        val staleDisplay = resolveGithubPrChipDisplay(stale, DEFAULT_PR_CHIP_DISPLAY, nowMs = now)
        assertTrue(staleDisplay.stale)
        assertEquals("unknown", staleDisplay.tone)
        assertEquals("?#12", formatGithubPrChipLabel(stale, staleDisplay))

        // Estate override wins over forge rules.
        val profile = mergePrChipDisplayProfile(
            PrChipDisplayProfile(
                estateCodes = mapOf("SHIP_IT" to PrChipDisplayEntry(emoji = "✅", tone = "ok", label = "ship it")),
            ),
        )
        val estateRef = failing.copy(estateCode = "SHIP_IT")
        val estateDisplay = resolveGithubPrChipDisplay(estateRef, profile, nowMs = now)
        assertEquals("ok", estateDisplay.tone)
        assertEquals("ship it", estateDisplay.label)
        assertEquals("✅#12", formatGithubPrChipLabel(estateRef, estateDisplay))
    }

    @Test
    fun `decodes externalRefs on summary and prChipDisplay on features`() {
        val features = HapiJson.decodeFromString(
            FeaturesResponse.serializer(),
            """{"githubPrAwareness":{"enabled":true,"source":"file"},"prChipDisplay":{"staleMs":60000,"forge":{"openState.merged":{"emoji":"🟣","tone":"merged"}}}}""",
        )
        assertEquals(true, features.githubPrAwareness?.enabled)
        assertEquals(60_000L, features.prChipDisplay?.staleMs)
        assertEquals("🟣", features.prChipDisplay?.forge?.get("openState.merged")?.emoji)

        val summary = HapiJson.decodeFromString(
            SessionSummary.serializer(),
            """{"id":"s1","active":true,"metadata":{"path":"/repo","externalRefs":[{"kind":"github_pr","repo":"a/b","number":9,"url":"https://github.com/a/b/pull/9","role":"primary"}]}}""",
        )
        val primary = getPrimaryGithubPrRef(summary.metadata?.externalRefs)
        assertEquals("a/b", primary?.repo)
        assertEquals(9, primary?.number)
        assertNull(getPrimaryGithubPrRef(listOf(primary!!.copy(role = "secondary"))))
    }
}
