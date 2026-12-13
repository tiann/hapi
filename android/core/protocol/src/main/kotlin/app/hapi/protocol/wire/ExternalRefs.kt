package app.hapi.protocol.wire

import java.net.URI
import kotlinx.serialization.Serializable

const val DEFAULT_PR_STALE_MS: Long = 2L * 60L * 60L * 1000L

/**
 * Primary/secondary external ref on `SessionMetadata.externalRefs` (`shared/src/schemas.ts`).
 * Defaults keep list/detail decoding resilient against unknown future kinds.
 */
@Serializable
data class GithubPrExternalRef(
    val kind: String = "github_pr",
    val repo: String = "",
    val number: Int = 0,
    val url: String = "",
    val role: String = "primary",
    val source: String? = null,
    val linkedAt: Long? = null,
    val openState: String? = null,
    val checks: String? = null,
    val merge: String? = null,
    val statusCheckedAt: Long? = null,
    val estateCode: String? = null,
)

@Serializable
data class PrChipDisplayEntry(
    val emoji: String? = null,
    val tone: String? = null,
    val label: String? = null,
    val action: String? = null,
)

@Serializable
data class PrChipDisplayProfile(
    val staleMs: Long = DEFAULT_PR_STALE_MS,
    val forge: Map<String, PrChipDisplayEntry> = emptyMap(),
    val estateCodes: Map<String, PrChipDisplayEntry> = emptyMap(),
)

@Serializable
data class UpsertExternalRefRequest(
    val ref: GithubPrExternalRef,
)

@Serializable
data class ExternalRefsResponse(
    val ok: Boolean = true,
    val externalRefs: List<GithubPrExternalRef> = emptyList(),
)

data class ResolvedPrChipDisplay(
    val stale: Boolean,
    val hasSnapshot: Boolean,
    val emoji: String,
    val tone: String?,
    val label: String?,
    val action: String?,
)

sealed interface ParseGithubPrInputResult {
    data class Ok(val repo: String, val number: Int, val url: String) : ParseGithubPrInputResult
    data class Err(val error: String) : ParseGithubPrInputResult
}

val DEFAULT_PR_CHIP_DISPLAY: PrChipDisplayProfile = PrChipDisplayProfile(
    staleMs = DEFAULT_PR_STALE_MS,
    forge = mapOf(
        "openState.merged" to PrChipDisplayEntry(tone = "merged", label = "merged"),
        "openState.closed" to PrChipDisplayEntry(tone = "muted", label = "closed"),
        "openState.draft" to PrChipDisplayEntry(tone = "muted", label = "draft"),
        "checks.fail" to PrChipDisplayEntry(tone = "needs_work", label = "checks failed"),
        "merge.conflicting" to PrChipDisplayEntry(tone = "needs_work", label = "conflicts"),
        "merge.blocked" to PrChipDisplayEntry(tone = "needs_work", label = "merge blocked"),
        "checks.pending" to PrChipDisplayEntry(tone = "pending", label = "checks running"),
        "merge.unstable" to PrChipDisplayEntry(tone = "pending", label = "unstable"),
        "merge.behind" to PrChipDisplayEntry(tone = "pending", label = "behind base"),
        "merge.clean+checks.pass" to PrChipDisplayEntry(tone = "ok", label = "ready to merge"),
        "merge.clean" to PrChipDisplayEntry(tone = "ok", label = "mergeable"),
        "checks.pass" to PrChipDisplayEntry(tone = "ok", label = "checks passed"),
    ),
    estateCodes = emptyMap(),
)

fun mergePrChipDisplayProfile(overrides: PrChipDisplayProfile?): PrChipDisplayProfile {
    if (overrides == null) return DEFAULT_PR_CHIP_DISPLAY
    return PrChipDisplayProfile(
        staleMs = if (overrides.staleMs > 0) overrides.staleMs else DEFAULT_PR_STALE_MS,
        forge = DEFAULT_PR_CHIP_DISPLAY.forge + overrides.forge,
        estateCodes = DEFAULT_PR_CHIP_DISPLAY.estateCodes + overrides.estateCodes,
    )
}

fun getPrimaryGithubPrRef(refs: List<GithubPrExternalRef>?): GithubPrExternalRef? {
    if (refs.isNullOrEmpty()) return null
    return refs.firstOrNull {
        it.kind == "github_pr" &&
            it.role == "primary" &&
            it.repo.isNotEmpty() &&
            it.number > 0 &&
            it.url.isNotEmpty()
    }
}

private val REPO_SLUG_REGEX = Regex("^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
private val HASH_INPUT_REGEX = Regex("^([^/\\s]+/[^/\\s]+)\\s*#\\s*(?:PR\\s*)?(\\d+)$", RegexOption.IGNORE_CASE)
private val PULL_PATH_REGEX = Regex("^/([^/]+/[^/]+)/pull/(\\d+)/?$")

fun isValidGitHubHost(host: String): Boolean {
    val normalized = host.trim().lowercase()
    if (normalized.isEmpty()) return false
    if (normalized == "github.com") return true
    return normalized.endsWith(".ghe.com") && normalized.length > ".ghe.com".length
}

fun githubPrUrl(repo: String, number: Int, host: String = "github.com"): String =
    "https://$host/$repo/pull/$number"

fun parseGithubPrInput(raw: String): ParseGithubPrInputResult {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ParseGithubPrInputResult.Err("empty input")

    HASH_INPUT_REGEX.matchEntire(trimmed)?.let { match ->
        val repo = match.groupValues[1]
        val number = match.groupValues[2].toIntOrNull()
        if (!REPO_SLUG_REGEX.matches(repo) || number == null || number <= 0) {
            return ParseGithubPrInputResult.Err("invalid owner/repo#N")
        }
        return ParseGithubPrInputResult.Ok(repo = repo, number = number, url = githubPrUrl(repo, number))
    }

    val uri = try {
        URI(trimmed)
    } catch (_: Exception) {
        return ParseGithubPrInputResult.Err("expected GitHub PR URL or owner/repo#N")
    }

    val scheme = uri.scheme?.lowercase()
    val host = uri.host?.lowercase() ?: ""
    if (scheme != "https" || !isValidGitHubHost(host)) {
        return ParseGithubPrInputResult.Err("expected https://<github-or-ghes-host>/.../pull/N URL")
    }
    val pathMatch = PULL_PATH_REGEX.matchEntire(uri.path ?: "")
        ?: return ParseGithubPrInputResult.Err("expected https://<host>/owner/repo/pull/N URL")
    val repo = pathMatch.groupValues[1]
    val number = pathMatch.groupValues[2].toIntOrNull()
    if (!REPO_SLUG_REGEX.matches(repo) || number == null || number <= 0) {
        return ParseGithubPrInputResult.Err("invalid GitHub PR URL")
    }
    return ParseGithubPrInputResult.Ok(repo = repo, number = number, url = githubPrUrl(repo, number, host))
}

fun buildGithubPrExternalRef(
    repo: String,
    number: Int,
    url: String = githubPrUrl(repo, number),
    role: String = "primary",
    source: String? = "user",
    linkedAt: Long? = null,
): GithubPrExternalRef = GithubPrExternalRef(
    kind = "github_pr",
    repo = repo,
    number = number,
    url = url,
    role = role,
    source = source,
    linkedAt = linkedAt,
)

private fun forgeCandidateKeys(ref: GithubPrExternalRef): List<String> = buildList {
    if (!ref.openState.isNullOrEmpty() && ref.openState != "open") {
        add("openState.${ref.openState}")
    }
    if (!ref.merge.isNullOrEmpty() && !ref.checks.isNullOrEmpty()) {
        add("merge.${ref.merge}+checks.${ref.checks}")
    }
    if (ref.openState == "open") {
        add("openState.open")
    }
    if (ref.checks == "fail") add("checks.fail")
    if (ref.merge == "conflicting" || ref.merge == "blocked") {
        add("merge.${ref.merge}")
    }
    if (ref.checks == "pending") add("checks.pending")
    if (ref.merge == "unstable" || ref.merge == "behind") {
        add("merge.${ref.merge}")
    }
    if (!ref.merge.isNullOrEmpty()) add("merge.${ref.merge}")
    if (!ref.checks.isNullOrEmpty()) add("checks.${ref.checks}")
}

fun resolveGithubPrChipDisplay(
    ref: GithubPrExternalRef,
    profile: PrChipDisplayProfile = DEFAULT_PR_CHIP_DISPLAY,
    nowMs: Long = System.currentTimeMillis(),
): ResolvedPrChipDisplay {
    val hasSnapshot = !ref.openState.isNullOrEmpty() ||
        !ref.checks.isNullOrEmpty() ||
        !ref.merge.isNullOrEmpty() ||
        !ref.estateCode.isNullOrEmpty()
    val stale = hasSnapshot && (
        ref.statusCheckedAt == null ||
            nowMs - ref.statusCheckedAt > profile.staleMs
        )
    val estate = ref.estateCode?.let { profile.estateCodes[it] }
    val forge = forgeCandidateKeys(ref).firstNotNullOfOrNull { profile.forge[it] }
    val entry = estate ?: forge

    if (!hasSnapshot) {
        return ResolvedPrChipDisplay(
            stale = false,
            hasSnapshot = false,
            emoji = "",
            tone = null,
            label = null,
            action = null,
        )
    }
    if (stale) {
        return ResolvedPrChipDisplay(
            stale = true,
            hasSnapshot = true,
            emoji = "?",
            tone = "unknown",
            label = entry?.label,
            action = null,
        )
    }
    return ResolvedPrChipDisplay(
        stale = false,
        hasSnapshot = true,
        emoji = entry?.emoji.orEmpty(),
        tone = entry?.tone,
        label = entry?.label,
        action = entry?.action,
    )
}

fun formatGithubPrChipLabel(
    ref: GithubPrExternalRef,
    display: ResolvedPrChipDisplay,
): String {
    val number = "#${ref.number}"
    if (display.stale) return "?$number"
    val emoji = display.emoji.trim()
    return if (emoji.isNotEmpty()) "$emoji$number" else "PR$number"
}
