package app.hapi.data.store

import app.hapi.data.api.HapiApi
import app.hapi.data.clock.HubClock
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.AttachedJobPrimaryState
import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.jobClaim
import app.hapi.protocol.wire.jobState
import java.io.File
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.RecordedRequest

class SessionStoreTest {

    private val globalScope = SseSubscriptionKey.Global

    private fun runStoreTest(
        snapshotDir: File? = null,
        block: suspend kotlinx.coroutines.test.TestScope.(SessionStore, MockWebServer) -> Unit,
    ) = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val store = SessionStore(apiFor(server), backgroundScope, snapshotDir)
            block(store, server)
        } finally {
            server.shutdown()
        }
    }

    /**
     * A row with work on it: a turn, a permission asked for, background tasks,
     * and the tool call the hub saw in the tail — everything the archived look
     * has to clear.
     */
    private fun busySummary(id: String, updatedAt: Long, active: Boolean = true) = summary(id, updatedAt = updatedAt, active = active).copy(
        thinking = active,
        derivedToolWork = active,
        pendingRequestsCount = if (active) 1 else 0,
        pendingRequestKinds = if (active) listOf("permission") else emptyList(),
        pendingRequests = if (active) listOf(PendingRequest(id = "r1", kind = "permission", tool = "Bash", since = 1)) else emptyList(),
        backgroundTaskCount = if (active) 2 else 0,
        metadata = SessionSummaryMetadata(path = "/repo/$id", lifecycleState = if (active) "running" else null),
    )

    // ------------------------------------------------------------ refresh --

    @Test
    fun `refresh replaces the list with the sorted server response`() = runStoreTest { store, server ->
        server.enqueueJson(
            sessionsResponseJson(
                summary("old-inactive", updatedAt = 1_000),
                summary("pinned", updatedAt = 500, pinned = true),
                summary("active", active = true, updatedAt = 100),
            )
        )
        store.refresh()
        assertEquals(listOf("pinned", "active", "old-inactive"), store.sessions.value.map { it.id })
    }

    @Test
    fun `list exposes refresh state independently from the cached rows`() = runStoreTest { store, server ->
        assertEquals(SessionListRefreshState.NOT_LOADED, store.listRefreshState.value)
        server.enqueueJson(sessionsResponseJson(summary("s1")))
        val request = async(start = CoroutineStart.UNDISPATCHED) { store.refresh() }
        assertEquals(SessionListRefreshState.REFRESHING, store.listRefreshState.value)
        request.await()
        assertEquals(SessionListRefreshState.READY, store.listRefreshState.value)
        assertEquals(listOf("s1"), store.sessions.value.map { it.id })

        server.enqueueJson("""{"error":"temporarily offline"}""", code = 500)
        assertFailsWith<Exception> { store.refresh() }
        assertEquals(SessionListRefreshState.FAILED, store.listRefreshState.value)
        assertEquals(listOf("s1"), store.sessions.value.map { it.id })

        server.enqueueJson(sessionsResponseJson())
        store.refresh()
        assertEquals(SessionListRefreshState.READY, store.listRefreshState.value)
        assertTrue(store.sessions.value.isEmpty())
    }

    @Test
    fun `stale refresh cannot undo newer user input`() = runStoreTest { store, server ->
        val snapshot = sessionsResponseJson(summary("a", lastUserMessageAt = 100), summary("b", lastUserMessageAt = 200))
        server.enqueueJson(snapshot)
        store.refresh()
        store.applySessionEvent(globalScope, sessionUpdatedEvent("a", """{"lastUserMessageAt":300}"""))
        server.enqueueJson(snapshot)
        store.refresh()
        assertEquals(listOf("a", "b"), store.sessions.value.map { it.id })
        assertEquals(300L, store.sessions.value.first().lastUserMessageAt)
    }

    @Test
    fun `refresh failure throws and keeps previous state`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1")))
        store.refresh()
        server.enqueueJson("""{"error":"boom"}""", code = 500)
        assertFailsWith<Exception> { store.refresh() }
        assertEquals(listOf("s1"), store.sessions.value.map { it.id })
    }

    // ----------------------------------------------------- event: full session --

    @Test
    fun `full-session event replaces the detail and upserts the summary`() = runStoreTest { store, server ->
        server.enqueueJson(
            sessionsResponseJson(
                summary("s1", updatedAt = 100, futureScheduledMessageCount = 2, nextScheduledAt = 999)
            )
        )
        store.refresh()

        val full = session("s1", updatedAt = 5_000, agentStateVersion = 9)
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(full)))

        assertEquals(full, store.currentDetail("s1"))
        val row = store.sessions.value.single()
        assertEquals(5_000, row.updatedAt)
        assertEquals(9, row.agentStateVersion)
        // Hub-computed fields the projection cannot derive are preserved.
        assertEquals(2, row.futureScheduledMessageCount)
        assertEquals(999L, row.nextScheduledAt)
    }

    @Test
    fun `full-session event with mismatched id falls back to list refetch`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 100)))
        store.refresh()
        // The refetch triggered by the mismatching payload:
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 100), summary("s2", updatedAt = 50)))

        store.applySessionEvent(
            globalScope,
            sessionUpdatedEvent("s2", fullSessionJson(session("other-id"))),
        )
        assertNull(store.currentDetail("s2"))
        // runTest's real-time timeout guards the await (virtual withTimeout
        // would race the real network round-trip).
        store.sessions.first { list -> list.any { it.id == "s2" } }
    }

    // ----------------------------------------------------------- event: patch --

    @Test
    fun `stale versioned patch leaves detail and summary untouched`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 100, agentStateVersion = 5)))
        store.refresh()
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1", agentStateVersion = 5))))

        val before = store.sessions.value
        store.applySessionEvent(
            globalScope,
            sessionUpdatedEvent(
                "s1",
                """{"agentState":{"version":4,"value":{"requests":{"r1":{"tool":"Bash"}}}}}""",
            ),
        )
        assertEquals(5, store.currentDetail("s1")?.agentStateVersion)
        assertNull(store.currentDetail("s1")?.agentState)
        assertEquals(0, store.sessions.value.single().pendingRequestsCount)
        assertSame(before, store.sessions.value, "stale patch must keep the list identity")
    }

    @Test
    fun `equal-version patch applies to the summary but not the detail`() = runStoreTest { store, server ->
        // The replicated web divergence: summary path >= vs detail path >.
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 100, agentStateVersion = 5)))
        store.refresh()
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1", agentStateVersion = 5))))

        store.applySessionEvent(
            globalScope,
            sessionUpdatedEvent(
                "s1",
                """{"agentState":{"version":5,"value":{"requests":{"r1":{"tool":"Bash"}}}}}""",
            ),
        )
        assertNull(store.currentDetail("s1")?.agentState, "detail gates strictly greater")
        val row = store.sessions.value.single()
        assertEquals(1, row.pendingRequestsCount)
        assertEquals(listOf("permission"), row.pendingRequestKinds)
    }

    @Test
    fun `newer versioned patch applies without reordering`() = runStoreTest { store, server ->
        server.enqueueJson(
            sessionsResponseJson(
                summary("s1", active = true, updatedAt = 100, lastUserMessageAt = 100, agentStateVersion = 5),
                summary("s2", active = true, updatedAt = 200, lastUserMessageAt = 200),
            )
        )
        store.refresh()
        assertEquals(listOf("s2", "s1"), store.sessions.value.map { it.id })
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1", agentStateVersion = 5))))

        store.applySessionEvent(
            globalScope,
            sessionUpdatedEvent(
                "s1",
                """{"updatedAt":300,"agentState":{"version":6,"value":{"requests":{"r1":{"tool":"Bash"}}}}}""",
            ),
        )
        val detail = store.currentDetail("s1")
        assertEquals(6, detail?.agentStateVersion)
        assertEquals("Bash", detail?.agentState?.requests?.get("r1")?.tool)
        // Permissions update badges, not the user-input ordering clock.
        assertEquals(listOf("s2", "s1"), store.sessions.value.map { it.id })
        assertEquals(1, store.sessions.value.last().pendingRequestsCount)
    }

    @Test
    fun `keep-alive activeAt-only patch keeps the list identity`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1", active = true, updatedAt = 100, activeAt = 1_000)))
        store.refresh()
        val before = store.sessions.value
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", """{"active":true,"activeAt":11000}"""))
        assertSame(before, store.sessions.value)
    }

    @Test
    fun `attached job patches update the row without a refetch and survive full sessions`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 100)))
        store.refresh()
        store.applySessionEvent(
            globalScope,
            sessionUpdatedEvent(
                "s1",
                """{"attachedJob":{"version":3,"value":{"key":"import","label":"Import","status":"running",""" +
                    """"heartbeatAt":10,"startedAt":5,"updatedAt":10}}}""",
            ),
        )
        assertEquals("Import", store.sessions.value.single().attachedJob?.label)
        assertEquals(3L, store.sessions.value.single().attachedJobUpdatedAt)

        // A full-session event cannot carry the job; the row keeps it.
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1", updatedAt = 200))))
        assertEquals("Import", store.sessions.value.single().attachedJob?.label)
        assertEquals(200, store.sessions.value.single().updatedAt)

        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", """{"attachedJob":{"version":4,"value":null}}"""))
        assertNull(store.sessions.value.single().attachedJob)
        // A rejected patch would schedule a batched list refetch.
        testScheduler.advanceTimeBy(10_000)
        testScheduler.runCurrent()
        assertEquals(1, server.requestCount, "Job patches are applied, not refetched")
    }

    /**
     * `?jobStates=true` — the hub's verdict on the row's job, and the rules that
     * keep both keys alive across every rebuild path (iOS
     * `theJobVerdictSurvivesTheRebuildPaths`, 2026-12-11 audit, A).
     *
     * The two keys describe *the projection they came with*, so:
     * a read carries them; a full-session event cannot carry a projection and
     * therefore keeps both the row's projection and its verdict; a patch that
     * leaves the projection alone keeps both; a patch that replaces the
     * projection drops the verdict with it (keeping it would say "not busy"
     * about a job that just started).
     */
    @Test
    fun `the hub's job verdict survives the rebuild paths`() = runStoreTest { store, server ->
        val heartbeat = 1_700_000_000_000L
        val liveUntil = heartbeat + 15 * 60 * 1000L
        val job = AttachedJob(
            key = "build",
            label = "build the docs",
            status = AttachedJob.STATUS_RUNNING,
            heartbeatAt = heartbeat,
            latestRunningHeartbeatAt = heartbeat,
            startedAt = heartbeat - 60_000,
            updatedAt = heartbeat,
        )
        val listed = summary("s1", updatedAt = 100).copy(
            attachedJob = job,
            attachedJobUpdatedAt = 7,
            attachedJobState = "live",
            attachedJobLiveUntil = liveUntil,
        )
        server.enqueueJson(sessionsResponseJson(listed))
        store.refresh()
        assertEquals("live", store.sessions.value.single().attachedJobState)
        assertEquals(liveUntil, store.sessions.value.single().attachedJobLiveUntil)

        // A full `Session` event derives no job projection, so the row keeps the
        // projection it had — and the verdict describes that projection.
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1", updatedAt = 200))))
        val afterFull = store.sessions.value.single()
        assertEquals("build", afterFull.attachedJob?.key)
        assertEquals("live", afterFull.attachedJobState, "a full-session event dropped the verdict")
        assertEquals(liveUntil, afterFull.attachedJobLiveUntil)
        assertEquals(200, afterFull.updatedAt)

        // A patch that leaves the projection alone keeps both keys.
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", """{"thinking":true}"""))
        val afterPatch = store.sessions.value.single()
        assertTrue(afterPatch.thinking)
        assertEquals("live", afterPatch.attachedJobState)
        assertEquals(liveUntil, afterPatch.attachedJobLiveUntil)

        // A patch that replaces the projection drops the verdict with it: the row
        // answers from the shared predicate until the next read answers again.
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", """{"attachedJob":{"version":8,"value":null}}"""))
        val afterJobPatch = store.sessions.value.single()
        assertNull(afterJobPatch.attachedJob)
        assertNull(afterJobPatch.attachedJobState, "a replaced projection kept the verdict")
        assertNull(afterJobPatch.attachedJobLiveUntil)
        assertEquals(AttachedJobPrimaryState.NONE, afterJobPatch.jobState(liveUntil))
        testScheduler.advanceTimeBy(10_000)
        testScheduler.runCurrent()
        assertEquals(1, server.requestCount, "the verdict rides the caches; no refetch is forced")
    }

    @Test
    fun `patch for an unlisted session falls back to a list refetch`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("brand-new", updatedAt = 10)))
        store.applySessionEvent(globalScope, sessionUpdatedEvent("brand-new", """{"updatedAt":10}"""))
        store.sessions.first { list -> list.any { it.id == "brand-new" } }
    }

    @Test
    fun `unparseable data refetches list and cached detail`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 100)))
        store.refresh()
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1", updatedAt = 100))))

        // Detail + list refetch run concurrently — route by path, not FIFO.
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = when {
                    request.path!!.startsWith("/api/sessions/s1") ->
                        """{"session":${fullSessionJson(session("s1", updatedAt = 900))}}"""
                    request.path!!.startsWith("/api/sessions") ->
                        sessionsResponseJson(summary("s1", updatedAt = 900))
                    else -> return MockResponse().setResponseCode(404)
                }
                return MockResponse().setResponseCode(200)
                    .setHeader("Content-Type", "application/json")
                    .setBody(body)
            }
        }

        // `data` present but neither a Session nor a strict patch.
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", """{"unknownKey":1}"""))
        store.sessions.first { list -> list.any { it.updatedAt == 900L } }
        store.sessionDetail("s1").first { it?.updatedAt == 900L }
    }

    // ------------------------------------------------------ event: removal --

    @Test
    fun `session-removed drops the row and the detail`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1"), summary("s2")))
        store.refresh()
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1"))))

        store.applySessionEvent(globalScope, sessionRemovedEvent("s1"))
        assertEquals(listOf("s2"), store.sessions.value.map { it.id })
        assertNull(store.currentDetail("s1"))
    }

    @Test
    fun `session-added with a full session inserts a new row`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 500)))
        store.refresh()
        store.applySessionEvent(globalScope, sessionAddedEvent("s2", fullSessionJson(session("s2", updatedAt = 900))))
        assertEquals(listOf("s2", "s1"), store.sessions.value.map { it.id })
    }

    // --------------------------------------------------------- pin/archive --

    @Test
    fun `setPinMode flips flags optimistically and re-sorts`() = runStoreTest { store, server ->
        server.enqueueJson(
            sessionsResponseJson(
                summary("s1", updatedAt = 900),
                summary("s2", updatedAt = 100),
            )
        )
        store.refresh()
        server.enqueueJson("""{"ok":true}""") // PUT pin
        store.setPinMode("s2", "project")
        assertEquals(listOf("s2", "s1"), store.sessions.value.map { it.id })
        assertEquals(true, store.sessions.value.first().pinned)
        assertEquals(false, store.sessions.value.first().globalPinned)

        server.enqueueJson("""{"ok":true}""")
        store.setPinMode("s2", "global")
        assertEquals(false, store.sessions.value.first().pinned)
        assertEquals(true, store.sessions.value.first().globalPinned)

        server.enqueueJson("""{"ok":true}""")
        store.setPinMode("s2", "none")
        assertEquals(listOf("s1", "s2"), store.sessions.value.map { it.id })
    }

    @Test
    fun `setPinMode failure rolls forward to server truth`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 900), summary("s2", updatedAt = 100)))
        store.refresh()
        server.enqueueJson("""{"error":"boom"}""", code = 500) // PUT pin fails
        server.enqueueJson(sessionsResponseJson(summary("s1", updatedAt = 900), summary("s2", updatedAt = 100)))

        assertFailsWith<Exception> { store.setPinMode("s2", "project") }
        store.sessions.first { list -> list.map { it.id } == listOf("s1", "s2") && list.none { it.pinned == true } }
    }

    @Test
    fun `archive keeps the row in place wearing the archived look`() = runStoreTest { store, server ->
        server.enqueueJson(
            sessionsResponseJson(
                summary("s1", updatedAt = 900, active = true),
                busySummary("s2", updatedAt = 100),
            )
        )
        store.refresh()

        server.enqueueJson("""{"ok":true}""")
        store.archiveSession("s2")

        // Web `showPendingArchives`: the row does not vanish while the hub is
        // answering — it takes the look the hub will report once the agent has
        // stopped. Everything the row used to offer work with is cleared.
        assertEquals(listOf("s1", "s2"), store.sessions.value.map { it.id })
        val row = store.sessions.value.first { it.id == "s2" }
        assertFalse(row.active)
        assertFalse(row.thinking)
        assertEquals(false, row.derivedToolWork)
        assertEquals(0, row.pendingRequestsCount)
        assertTrue(row.pendingRequestKinds.isEmpty(), "no request mark is left to answer")
        assertTrue(row.pendingRequests.isEmpty())
        assertEquals(0, row.backgroundTaskCount)
        assertEquals("archived", row.metadata?.lifecycleState)
        // The other row is untouched.
        assertTrue(store.sessions.value.first { it.id == "s1" }.active)
    }

    @Test
    fun `a session update overwrites the optimistic archive look`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(busySummary("s1", updatedAt = 900, active = true)))
        store.refresh()

        server.enqueueJson("""{"ok":true}""")
        store.archiveSession("s1")
        assertEquals("archived", store.sessions.value.single().metadata?.lifecycleState)

        // The hub still has the session (the agent outlived the archive, or the
        // archive was refused and its answer never came): its own payload is
        // the truth, and simply lands over the look.
        store.applySessionEvent(globalScope, sessionUpdatedEvent("s1", fullSessionJson(session("s1", active = true))))
        assertTrue(store.sessions.value.single().active, "server truth wins over the in-flight look")
    }

    @Test
    fun `a refused archive puts the row back exactly as it was`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(busySummary("s1", updatedAt = 900, active = true)))
        store.refresh()
        val before = store.sessions.value.single()

        server.enqueueJson("""{"error":"boom"}""", code = 500)
        assertFailsWith<Exception> { store.archiveSession("s1") }
        assertEquals(before, store.sessions.value.single(), "nothing of the archive survives a refusal")
    }

    // ------------------------------------------- rename / delete / reopen --

    private fun namedSummary(id: String, name: String? = null, active: Boolean = false) = summary(
        id = id,
        active = active,
        updatedAt = 100,
        metadata = app.hapi.protocol.wire.SessionSummaryMetadata(name = name, path = "/repo/$id"),
    )

    @Test
    fun `rename updates the summary and detail optimistically and PATCHes the hub`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1", name = "Old")))
        store.refresh()
        server.enqueueJson("""{"session":${fullSessionJson(session("s1"))}}""")
        store.loadSessionDetail("s1")
        server.enqueueJson("""{"ok":true}""") // PATCH rename

        store.renameSession("s1", "New name")

        assertEquals("New name", store.sessions.value.single().metadata?.name)
        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /sessions/s1
        val patch = server.takeRequest()
        assertEquals("PATCH", patch.method)
        assertEquals("/api/sessions/s1", patch.path)
        assertEquals("""{"name":"New name"}""", patch.body.readUtf8())
        // The fixture detail has no metadata; the store must not invent one.
        assertNull(store.currentDetail("s1")!!.metadata)
    }

    @Test
    fun `rename failure rolls forward to server truth`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1", name = "Old")))
        store.refresh()
        server.enqueueJson("""{"error":"boom"}""", code = 500) // PATCH fails
        server.enqueueJson(sessionsResponseJson(namedSummary("s1", name = "Old"))) // scheduled refetch

        assertFailsWith<Exception> { store.renameSession("s1", "New name") }
        // Optimistic name applied first, then the refetch restores the truth.
        store.sessions.first { list -> list.single().metadata?.name == "Old" }
    }

    @Test
    fun `a rename with the padlock updates both caches and a cleared name opens the title cascade`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1", name = "Old").copy(metadata = app.hapi.protocol.wire.SessionSummaryMetadata(name = "Old", titleLocked = true, path = "/repo/s1"))))
        store.refresh()
        val detail = session("s1").copy(metadata = app.hapi.protocol.wire.SessionMetadata(path = "/repo/s1", host = "box", name = "Old", titleLocked = true))
        server.enqueueJson("""{"session":${fullSessionJson(detail)}}""")
        store.loadSessionDetail("s1")
        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /sessions/s1

        // A manual rename with the padlock on: `{"name":…,"titleLocked":true}`.
        server.enqueueJson("""{"ok":true}""")
        store.renameSession("s1", "Pinned", true)
        assertEquals("Pinned", store.sessions.value.single().metadata?.name)
        assertEquals(true, store.sessions.value.single().metadata?.titleLocked)
        assertEquals(true, store.currentDetail("s1")?.metadata?.titleLocked)
        val rename = server.takeRequest()
        assertEquals("""{"name":"Pinned","titleLocked":true}""", rename.body.readUtf8())

        // The padlock alone: `{"titleLocked":false}`, the name untouched on both caches.
        server.enqueueJson("""{"ok":true}""")
        store.setSessionTitleLock("s1", false)
        assertEquals(false, store.sessions.value.single().metadata?.titleLocked)
        assertEquals("Pinned", store.sessions.value.single().metadata?.name)
        assertEquals(false, store.currentDetail("s1")?.metadata?.titleLocked)
        val unlock = server.takeRequest()
        assertEquals("PATCH /api/sessions/s1", "${unlock.method} ${unlock.path}")
        assertEquals("""{"titleLocked":false}""", unlock.body.readUtf8())

        // The dialog's cleared field: an explicit JSON `null` clears the name and unlocks on both
        // caches at once, so the title cascade falls back to the summary / path before the hub answers.
        server.enqueueJson("""{"ok":true}""")
        store.renameSession("s1", null, false)
        val row = store.sessions.value.single()
        assertNull(row.metadata?.name)
        assertEquals(false, row.metadata?.titleLocked)
        assertNull(store.currentDetail("s1")?.metadata?.name, "the detail's name goes with it")
        assertEquals(false, store.currentDetail("s1")?.metadata?.titleLocked)
        val clear = server.takeRequest()
        assertEquals("""{"name":null,"titleLocked":false}""", clear.body.readUtf8())
    }

    @Test
    fun `the padlock alone rolls forward when the hub refuses it`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"error":"boom"}""", code = 500) // PATCH fails
        server.enqueueJson(sessionsResponseJson(namedSummary("s1").copy(metadata = app.hapi.protocol.wire.SessionSummaryMetadata(name = "Old", titleLocked = false, path = "/repo/s1"))))

        assertFailsWith<Exception> { store.setSessionTitleLock("s1", true) }
        assertEquals(true, store.sessions.value.single().metadata?.titleLocked, "optimistic first")
        store.sessions.first { list -> list.single().metadata?.titleLocked == false } // then the refetch restores the truth
        server.takeRequest() // GET /sessions
        assertEquals("PATCH", server.takeRequest().method)
        server.takeRequest() // GET /sessions (the refetch)
    }

    @Test
    fun `the summary save carries the padlock the dialog sent`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"ok":true}""")
        store.updateSessionSummary("s1", "Generated", true)
        assertEquals("Generated", store.sessions.value.single().metadata?.summary?.text)
        assertEquals(true, store.sessions.value.single().metadata?.titleLocked)
        server.takeRequest() // GET /sessions
        val patch = server.takeRequest()
        assertEquals("PATCH /api/sessions/s1/summary", "${patch.method} ${patch.path}")
        assertEquals("""{"text":"Generated","titleLocked":true}""", patch.body.readUtf8())
    }

    @Test
    fun `clearing a stale job record posts the observation and leaves the row to the hub's patch`() = runStoreTest { store, server ->
        val job = app.hapi.protocol.wire.AttachedJob(key = "import", label = "Nightly import", runId = "run-7", heartbeatAt = 2_000, startedAt = 1_000, updatedAt = 2_000)
        server.enqueueJson(sessionsResponseJson(namedSummary("s1").copy(attachedJob = job)))
        store.refresh()
        server.enqueueJson("""{"ok":true}""")
        server.enqueueJson(
            """{"error":"Job changed; check its current status.","code":"job_changed"}""",
            code = 409,
        )

        store.clearStaleSessionJob("s1", job)
        server.takeRequest() // GET /sessions
        val clear = server.takeRequest()
        assertEquals("POST /api/sessions/s1/jobs/import/clear-stale", "${clear.method} ${clear.path}")
        assertEquals("""{"runId":"run-7","startedAt":1000,"heartbeatAt":2000}""", clear.body.readUtf8())
        // Nothing is cleared locally: the hub's SSE `attachedJob` patch does it.
        assertEquals("Nightly import", store.sessions.value.single().attachedJob?.label)

        val refused = assertFailsWith<app.hapi.data.api.ApiError> { store.clearStaleSessionJob("s1", job) }
        assertEquals("job_changed", refused.code)
        assertEquals("Nightly import", store.sessions.value.single().attachedJob?.label)
    }

    @Test
    fun `delete removes optimistically and restores on 409`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1"), namedSummary("s2")))
        store.refresh()
        server.enqueueJson("""{"session":${fullSessionJson(session("s1"))}}""")
        store.loadSessionDetail("s1")

        server.enqueueJson("""{"ok":true}""")
        store.deleteSession("s2", clearAttachedJobs = false)
        assertEquals(listOf("s1"), store.sessions.value.map { it.id })
        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /sessions/s1
        val delete = server.takeRequest()
        assertEquals("DELETE", delete.method)
        assertEquals("/api/sessions/s2", delete.path)

        server.enqueueJson("""{"error":"session is active","code":"session_active"}""", code = 409)
        assertFailsWith<Exception> { store.deleteSession("s1", clearAttachedJobs = false) }
        assertEquals(listOf("s1"), store.sessions.value.map { it.id }, "failed delete restores the row")
        assertEquals("s1", store.currentDetail("s1")?.id, "failed delete restores the cached detail")
    }

    // --------------------------------------------- delete vs attached jobs --

    /** The hub's answer moment for the jobs fixtures below: the clock its `serverTime` ages are read on. */
    private val hubNow = 1_700_000_000_000L

    /**
     * A `running` row whose supervisor stopped reporting long ago: a leftover the client may
     * erase, and one that carries a `runId` — the erase names that generation.
     */
    private val staleJobJson =
        """{"key":"import","label":"Import","status":"running","runId":"run-7","heartbeatAt":5,"startedAt":4,"updatedAt":5}"""
    /** A second leftover, without a generation: the erase has nothing to name (`?expectedRunId=` stays off). */
    private val staleJobWithoutRunIdJson =
        """{"key":"sweep","label":"Sweep","status":"running","heartbeatAt":15,"startedAt":14,"updatedAt":15}"""
    /** The first leftover as an older hub would report it: `running`, stale, no `runId`. */
    private val staleJobImportWithoutRunIdJson =
        """{"key":"import","label":"Import","status":"running","heartbeatAt":5,"startedAt":4,"updatedAt":5}"""
    /**
     * A `running` row that is **still reporting** (`isLive`): work in progress, and never the
     * client's to erase (2026-12-11 audit). Its heartbeat is fresh, so the stale window is open.
     */
    private fun liveJobJson(key: String = "drain") = """{"key":"$key","label":"Drain","status":"running","runId":"run-9","heartbeatAt":${System.currentTimeMillis()},"startedAt":${System.currentTimeMillis() - 60_000},"updatedAt":${System.currentTimeMillis()}}"""
    private val terminalJobJson =
        """{"key":"export","label":"Export","status":"succeeded","heartbeatAt":50,"startedAt":49,"updatedAt":50}"""

    @Test
    fun `a stale verdict clears every running record, naming their runs, then the session`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        // The hub's own word: `stale` says no running row of this session reports any more. Its
        // projection carries the newest running heartbeat across all of them, so there is no
        // sibling left for this client to save from the erase.
        server.enqueueJson(
            """{"jobs":[$staleJobJson,$staleJobWithoutRunIdJson,$terminalJobJson],"primary":$staleJobJson,"primaryState":"stale","serverTime":$hubNow}""",
        )
        server.enqueueJson("""{"ok":true}""") // DELETE job import
        server.enqueueJson("""{"ok":true}""") // DELETE job sweep
        server.enqueueJson("""{"ok":true}""") // DELETE session

        store.deleteSession("s1", clearAttachedJobs = true)

        server.takeRequest() // GET /sessions
        assertEquals("GET /api/sessions/s1/jobs", server.takeRequest().let { "${it.method} ${it.path}" })
        // Each leftover is erased by the generation the client saw (none to name on `sweep`);
        // the terminal job is none of this path's business.
        assertEquals(
            "DELETE /api/sessions/s1/jobs/import?expectedRunId=run-7",
            server.takeRequest().let { "${it.method} ${it.path}" },
        )
        assertEquals("DELETE /api/sessions/s1/jobs/sweep", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals("DELETE /api/sessions/s1", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals(5, server.requestCount, "the terminal job sees no request of its own")
        assertTrue(store.sessions.value.isEmpty(), "the delete succeeded")
    }

    @Test
    fun `a phone 20 minutes fast cannot turn the hub's live verdict into an erase`() = runStoreTest { store, server ->
        // The device's wall clock runs 20 minutes ahead of the hub's `serverTime` — the reading the
        // old local recomputation measured against: a heartbeat 5 minutes old came out as 25
        // minutes old, so a meter the hub was still writing got erased under it (2026-12-11
        // audit, C). The verdict is the hub's, so the drift decides nothing.
        val fiveMinutes = 5 * 60_000L
        assertTrue(
            app.hapi.protocol.wire.AttachedJob(
                key = "drain",
                label = "Drain",
                heartbeatAt = hubNow - fiveMinutes,
                startedAt = 0,
                updatedAt = 0,
            ).isStale(hubNow + 20 * 60_000L),
            "what the phone's clock alone would have said of a live meter",
        )
        val drifted =
            """{"key":"drain","label":"Drain","status":"running","runId":"run-9","heartbeatAt":${hubNow - fiveMinutes},"startedAt":${hubNow - 60 * 60_000L},"updatedAt":${hubNow - fiveMinutes}}"""
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"jobs":[$drifted],"primary":$drifted,"primaryState":"live","serverTime":$hubNow}""")
        server.enqueueJson("""{"ok":true}""") // DELETE session

        store.deleteSession("s1", clearAttachedJobs = true)

        server.takeRequest() // GET /sessions
        assertEquals("GET /api/sessions/s1/jobs", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals("DELETE /api/sessions/s1", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals(3, server.requestCount, "a live verdict hands the meter to the hub, never to the job DELETE")
        assertTrue(store.sessions.value.isEmpty())
    }

    @Test
    fun `a hub that names no verdict licenses no erase, and its 409 says what it refuses over`() = runStoreTest { store, server ->
        // An earlier hub sends neither `primaryState` nor `serverTime`: silence is not a stale
        // verdict, so nothing is pre-cleared. The session DELETE is attempted, and the hub's own
        // 409 names the job it refuses over (`canClearStale` here is that old hub's field: this
        // build's routes never send it — 2026-12-11 audit, B).
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"jobs":[$staleJobJson],"primary":$staleJobJson}""")
        server.enqueueJson(
            """{"code":"attached_job_running","canClearStale":true,"job":$staleJobJson,"error":"Cannot delete a session while an attached job is running."}""",
            code = 409,
        )

        val refused = assertFailsWith<app.hapi.data.api.ApiError> { store.deleteSession("s1", clearAttachedJobs = true) }

        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /api/sessions/s1/jobs
        assertEquals("DELETE /api/sessions/s1", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals(3, server.requestCount, "no job DELETE was invented from a heartbeat")
        assertTrue(app.hapi.data.api.isAttachedJobDeleteConflict(refused))
        assertEquals(listOf("s1"), store.sessions.value.map { it.id })
    }

    @Test
    fun `a verdict this client does not know reads as no running row`() = runStoreTest { store, server ->
        // A newer hub may invent a word: it must not make this client erase anything.
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"jobs":[$staleJobJson],"primary":$staleJobJson,"primaryState":"paused"}""")
        server.enqueueJson("""{"ok":true}""") // DELETE session

        store.deleteSession("s1", clearAttachedJobs = true)

        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /api/sessions/s1/jobs
        assertEquals("DELETE /api/sessions/s1", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals(3, server.requestCount, "an unknown verdict is not a licence to clear")
        assertTrue(store.sessions.value.isEmpty())
    }

    @Test
    fun `a live meter makes no request at all and the hub's answer decides the session`() = runStoreTest { store, server ->
        // 2026-12-11 audit: the delete used to erase every `running` row, so a supervisor that was
        // still heartbeating lost its meter to a client that had no business deciding it was dead.
        val live = liveJobJson()
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"jobs":[$live],"primary":$live,"primaryState":"live","serverTime":$hubNow}""")
        server.enqueueJson(
            """{"code":"attached_job_running","canClearStale":false,"job":$live,"error":"Cannot delete a session while an attached job is running. Complete or clear it first."}""",
            code = 409,
        )

        val refused = assertFailsWith<app.hapi.data.api.ApiError> { store.deleteSession("s1", clearAttachedJobs = true) }

        server.takeRequest() // GET /sessions
        assertEquals("GET /api/sessions/s1/jobs", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals("DELETE /api/sessions/s1", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals(3, server.requestCount, "the live meter was never handed to the job DELETE")
        assertEquals(409, refused.status)
        assertTrue(app.hapi.data.api.isAttachedJobDeleteConflict(refused), "the refusal names a live attached job")
        assertEquals(listOf("s1"), store.sessions.value.map { it.id }, "the refused delete restores the row")
    }

    @Test
    fun `a job that vanished between list and delete already reached its goal`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson(
            """{"jobs":[$staleJobWithoutRunIdJson,$staleJobImportWithoutRunIdJson],"primary":$staleJobWithoutRunIdJson,"primaryState":"stale","serverTime":$hubNow}""",
        )
        server.enqueueJson("""{"error":"Job not found"}""", code = 404) // sweep vanished
        server.enqueueJson("""{"ok":true}""") // DELETE job import
        server.enqueueJson("""{"ok":true}""") // DELETE session

        store.deleteSession("s1", clearAttachedJobs = true)

        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /api/sessions/s1/jobs
        // Neither row carries a runId: the erase has nothing to fence on.
        assertEquals("DELETE /api/sessions/s1/jobs/sweep", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals("DELETE /api/sessions/s1/jobs/import", server.takeRequest().let { "${it.method} ${it.path}" })
        assertEquals("DELETE /api/sessions/s1", server.takeRequest().let { "${it.method} ${it.path}" })
        assertTrue(store.sessions.value.isEmpty())
    }

    @Test
    fun `a record that started reporting again stops the delete before it is attempted`() = runStoreTest { store, server ->
        // The row looked stale when it was listed and its supervisor came back before the erase:
        // the hub refuses it as a live meter, and no session DELETE follows (2026-12-11 audit).
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"jobs":[$staleJobJson],"primary":$staleJobJson,"primaryState":"stale","serverTime":$hubNow}""")
        server.enqueueJson(
            """{"code":"attached_job_running","canClearStale":false,"job":$staleJobJson,"error":"Cannot delete an attached job that is still running. Confirm with confirm=live, or stop it first."}""",
            code = 409,
        )

        val refused = assertFailsWith<app.hapi.data.api.ApiError> { store.deleteSession("s1", clearAttachedJobs = true) }

        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /api/sessions/s1/jobs
        assertEquals(
            "DELETE /api/sessions/s1/jobs/import?expectedRunId=run-7",
            server.takeRequest().let { "${it.method} ${it.path}" },
        )
        assertEquals(3, server.requestCount, "the session's own DELETE was never attempted")
        assertTrue(app.hapi.data.api.isLiveAttachedJobRefusal(refused))
        assertTrue(app.hapi.data.api.isAttachedJobDeleteConflict(refused))
        assertEquals(listOf("s1"), store.sessions.value.map { it.id }, "the optimistic removal never ran")
    }

    @Test
    fun `a job the hub would not clear aborts the delete before it is attempted`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson("""{"jobs":[$staleJobJson],"primary":$staleJobJson,"primaryState":"stale","serverTime":$hubNow}""")
        server.enqueueJson("""{"error":"runner offline"}""", code = 500)

        assertFailsWith<Exception> { store.deleteSession("s1", clearAttachedJobs = true) }

        server.takeRequest() // GET /sessions
        server.takeRequest() // GET /api/sessions/s1/jobs
        assertEquals(
            "DELETE /api/sessions/s1/jobs/import?expectedRunId=run-7",
            server.takeRequest().let { "${it.method} ${it.path}" },
        )
        assertEquals(3, server.requestCount, "the session's own DELETE was never attempted")
        assertEquals(listOf("s1"), store.sessions.value.map { it.id }, "the optimistic removal never ran")
    }

    @Test
    fun `the attached-job 409 restores the row and refetches the list the retry reads`() = runStoreTest { store, server ->
        // The list this delete was confirmed against did not show the job (stale list).
        server.enqueueJson(sessionsResponseJson(namedSummary("s1")))
        store.refresh()
        server.enqueueJson(
            """{"error":"Cannot delete a session while an attached job is running. Complete or clear it first.","code":"attached_job_running"}""",
            code = 409,
        )
        // The refetch the conflict schedules (16 ms batch): the row lands WITH its job.
        server.enqueueJson(
            sessionsResponseJson(
                namedSummary("s1").copy(
                    attachedJob = app.hapi.protocol.wire.AttachedJob(
                        key = "import",
                        label = "Import",
                        heartbeatAt = 5,
                        startedAt = 4,
                        updatedAt = 5,
                    ),
                ),
            ),
        )

        val refused = assertFailsWith<app.hapi.data.api.ApiError> { store.deleteSession("s1", clearAttachedJobs = false) }

        assertEquals(409, refused.status)
        // Restored first, whatever the refetch later says of it…
        assertEquals(listOf("s1"), store.sessions.value.map { it.id }, "the refused delete restores the row")
        // …then the refetch names the job the stale list did not show, so the
        // retry's confirmation can say it and clear it.
        store.sessions.first { list -> list.single().attachedJob?.label == "Import" }
        server.takeRequest() // GET /sessions
        assertEquals("DELETE /api/sessions/s1", server.takeRequest().let { "${it.method} ${it.path}" })
        server.takeRequest() // GET /sessions (the conflict's refetch)
    }

    @Test
    fun `reopen marks the returned session active and refetches`() = runStoreTest { store, server ->
        server.enqueueJson(sessionsResponseJson(namedSummary("s1"), namedSummary("s2")))
        store.refresh()
        server.enqueueJson("""{"ok":true,"sessionId":"s2","resumed":true}""") // POST reopen → superseding id
        // The scheduled refetch fires after the reopen (16 ms batch).
        server.enqueueJson(sessionsResponseJson(namedSummary("s1"), namedSummary("s2", active = true)))

        val response = store.reopenSession("s1")

        assertEquals("s2", response.sessionId)
        assertTrue(response.resumed)
        // Optimistic active flag on the RETURNED id, before the refetch lands.
        assertTrue(store.sessions.value.first { it.id == "s2" }.active)
        store.sessions.first { list -> list.first { it.id == "s2" }.active }
    }

    // ------------------------------------------- the verdict and the clock --

    /**
     * A row whose meter is live on the *hub's* timeline: the deadline the hub sent
     * is ahead of the heartbeat, so a phone twenty minutes slow keeps it pulsing and
     * one twenty minutes fast declares it a record.
     */
    private fun meterRow(liveUntil: Long) = summary(
        "meter",
        attachedJob = AttachedJob(
            key = "import",
            label = "Import",
            heartbeatAt = 1_000,
            startedAt = 1_000,
            updatedAt = 1_000,
        ),
        attachedJobState = AttachedJobPrimaryState.LIVE.wire,
        attachedJobLiveUntil = liveUntil,
    )

    private fun clockAt(wall: Long) = HubClock(wallMs = { wall }, monotonicMs = { 0L })

    /**
     * Assertion 1 — a restored row's verdict does not take part in rendering.
     *
     * The snapshot keeps the row and its meter, never the clock sample the verdict is
     * aged on (`HubClock.hubNowMs`), so the restore path has no claim to make:
     * `jobClaim(null)` is `null` — not `live`, not `stale`, not `none`.
     */
    @Test
    fun `a restored row makes no claim until an answer carries the hub clock`() = runTest {
        val dir = Files.createTempDirectory("session-store-verdict").toFile()
        val server = MockWebServer()
        server.start()
        val hubNow = 1_700_000_000_000L
        val liveUntil = hubNow + 900_000L
        try {
            val seedingClock = clockAt(0L)
            val seeded = SessionStore(
                HapiApi(server.url("/"), OkHttpClient(), hubClock = seedingClock),
                backgroundScope,
                dir,
            )
            server.enqueueJson(sessionsResponseJson(meterRow(liveUntil), serverTime = hubNow))
            seeded.refresh()
            assertEquals(AttachedJobPrimaryState.LIVE.wire, seeded.sessions.value.first().attachedJobState)
            assertEquals(hubNow, seedingClock.hubNowMs)
            seeded.flushPersistence()

            val coldClock = clockAt(0L)
            val cold = SessionStore(
                HapiApi(server.url("/"), OkHttpClient(), hubClock = coldClock),
                backgroundScope,
                dir,
            )
            val row = cold.sessions.value.single()
            assertEquals("meter", row.id)
            assertNull(coldClock.hubNowMs, "no sample survives a cold start: it lives in memory")
            assertNull(row.attachedJobState, "the snapshot carried no verdict to restore")
            assertEquals("import", row.attachedJob?.key, "the meter chip is the projection — a fact, not a claim")
            assertNull(row.jobClaim(coldClock.hubNowMs), "with no hub sample there is no claim to make")
            assertNull(row.jobClaim(null))
        } finally {
            server.shutdown()
        }
    }

    /** The write-side half: the snapshot on disk keeps the projection and no verdict. */
    @Test
    fun `the snapshot keeps the row but not its verdict`() = runTest {
        val dir = Files.createTempDirectory("session-store-verdict").toFile()
        val server = MockWebServer()
        server.start()
        val hubNow = 1_700_000_000_000L
        try {
            val store = SessionStore(
                HapiApi(server.url("/"), OkHttpClient(), hubClock = clockAt(0L)),
                backgroundScope,
                dir,
            )
            server.enqueueJson(sessionsResponseJson(meterRow(hubNow + 900_000L), serverTime = hubNow))
            store.refresh()
            store.flushPersistence()

            val text = File(dir, "sessions.json").readText()
            assertFalse(text.contains("attachedJobState"), "the snapshot keeps no verdict: $text")
            assertFalse(text.contains("attachedJobLiveUntil"), "the snapshot keeps no deadline: $text")
            assertTrue(text.contains("attachedJob"), "the projection stays: the meter draws offline")
        } finally {
            server.shutdown()
        }
    }

    /**
     * Assertions 2 and 3 — the first answer that carries a clock puts the verdict
     * back, and a store that already holds a sample is left alone: the verdict is
     * neither dropped nor re-derived, it is aged (`attachedJobStateHolds`), with the
     * deadline exclusive.
     */
    @Test
    fun `the first sampled answer puts the verdict back and a sample leaves it alone`() = runTest {
        val server = MockWebServer()
        server.start()
        val hubNow = 1_700_000_000_000L
        val liveUntil = hubNow + 900_000L
        try {
            val clock = clockAt(0L)
            val store = SessionStore(HapiApi(server.url("/"), OkHttpClient(), hubClock = clock), backgroundScope)
            assertNull(clock.hubNowMs, "nothing sampled yet")
            server.enqueueJson(sessionsResponseJson(meterRow(liveUntil), serverTime = hubNow))
            store.refresh()

            val row = store.sessions.value.single()
            val sample = assertNotNull(clock.hubNowMs)
            assertEquals(hubNow, sample)
            assertEquals(AttachedJobPrimaryState.LIVE.wire, row.attachedJobState, "the read does not touch the verdict")
            assertEquals(liveUntil, row.attachedJobLiveUntil)
            assertEquals(AttachedJobPrimaryState.LIVE, row.jobClaim(sample))
            assertEquals(AttachedJobPrimaryState.LIVE, row.jobClaim(liveUntil), "the deadline is exclusive")
            assertEquals(AttachedJobPrimaryState.STALE, row.jobClaim(liveUntil + 1))
            assertNull(row.jobClaim(null), "no clock, no claim — whatever the row carries")
        } finally {
            server.shutdown()
        }
    }

    // ------------------------------------------------------------ snapshot --

    @Test
    fun `summaries round-trip through the snapshot into a cold store`() = runTest {
        val dir = Files.createTempDirectory("session-store").toFile()
        val server = MockWebServer()
        server.start()
        try {
            val store = SessionStore(apiFor(server), backgroundScope, dir)
            server.enqueueJson(
                sessionsResponseJson(
                    summary("pinned", updatedAt = 100, pinned = true),
                    summary("recent", updatedAt = 900),
                )
            )
            store.refresh()
            store.flushPersistence()

            val cold = SessionStore(apiFor(server), backgroundScope, dir)
            assertEquals(listOf("pinned", "recent"), cold.sessions.value.map { it.id })
            assertTrue(cold.sessions.value.first().pinned == true)
            assertTrue(File(dir, "sessions.json").isFile)
        } finally {
            server.shutdown()
        }
    }
}
