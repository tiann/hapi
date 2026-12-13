package app.hapi.companion.feature.chat

/**
 * Pure redirect policy for superseded and merged sessions (web
 * `web/src/routes/sessions/followSupersedingSession.ts` + `router.tsx`).
 */
data class ObservedSupersession(
    val sessionId: String,
    val supersedingSessionId: String?,
)

object FollowSupersedingSession {
    fun getSupersedingSessionId(
        currentSessionId: String,
        supersededBySessionId: String?,
    ): String? {
        val replacement = supersededBySessionId?.trim().orEmpty()
        if (replacement.isEmpty() || replacement == currentSessionId) return null
        return replacement
    }

    /**
     * Follow a live transition from `null` superseder to a replacement id on
     * the same [currentSessionId]; never redirects when the session was
     * already superseded before the user opened it.
     */
    fun shouldFollowSupersedingSession(
        previous: ObservedSupersession?,
        currentSessionId: String,
        supersededBySessionId: String?,
    ): Boolean =
        previous?.sessionId == currentSessionId &&
            previous.supersedingSessionId == null &&
            getSupersedingSessionId(currentSessionId, supersededBySessionId) != null

    /**
     * Redirect when `GET /api/sessions/:id` returned a surviving merged session
     * whose id differs from the requested [routeSessionId].
     */
    fun getMergedSessionRedirectId(
        routeSessionId: String,
        resolvedSessionId: String?,
    ): String? {
        val survivor = resolvedSessionId?.trim().orEmpty()
        if (survivor.isEmpty() || survivor == routeSessionId) return null
        return survivor
    }
}
