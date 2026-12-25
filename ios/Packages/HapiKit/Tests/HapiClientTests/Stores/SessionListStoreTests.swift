import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import HapiClient
import HapiProtocol
import Testing

/// Transcribes the Android reference suite (`SessionStoreTest.kt`): REST
/// refresh, the full-session / strict-patch / REST-fallback event paths with
/// their divergent version gates, keep-alive identity preservation,
/// optimistic pin/archive, and the cold-start snapshot.
@MainActor
@Suite("SessionListStore")
struct SessionListStoreTests {

    private func makeStore(
        snapshotDirectory: URL? = nil
    ) throws -> (performer: RecordingPerformer, store: SessionListStore) {
        let performer = RecordingPerformer()
        let api = try makeStoreAPIClient(performer: performer)
        let store = SessionListStore(
            api: api,
            snapshotDirectory: snapshotDirectory,
            refreshBatch: .milliseconds(1)
        )
        return (performer, store)
    }

    // MARK: - refresh

    @Test func refreshReplacesTheListWithTheSortedServerResponse() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("old-inactive", updatedAt: 1_000),
            storeSummary("pinned", updatedAt: 500, pinned: true),
            storeSummary("active", active: true, updatedAt: 100)
        ))
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["pinned", "active", "old-inactive"])
    }

    @Test func staleRefreshCannotUndoNewerUserInput() async throws {
        let (performer, store) = try makeStore()
        let snapshot = try sessionsResponseJSON(
            storeSummary("a", lastUserMessageAt: 100),
            storeSummary("b", lastUserMessageAt: 200)
        )
        await performer.enqueue(json: snapshot)
        try await store.refresh()
        store.applySessionEvent(try sessionUpdatedEvent("a", dataJSON: "{\"lastUserMessageAt\":300}"))
        await performer.enqueue(json: snapshot)
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["a", "b"])
        #expect(store.sessions.first?.lastUserMessageAt == 300)
    }

    @Test func delayedRefreshSnapshotDoesNotRestoreOldGroupAfterDetach() async throws {
        let (performer, store) = try makeStore()
        var preDetach = storeSummary("m1", active: true, updatedAt: 100, metadataVersion: 1)
        preDetach.metadata = SessionSummaryMetadata(path: "/repo", groupLeaderId: "leader")
        let staleSnapshot = try sessionsResponseJSON(preDetach)

        await performer.enqueue(json: staleSnapshot)
        try await store.refresh()
        #expect(store.sessions.first?.metadata?.groupLeaderId == "leader")

        var detached = storeSession("m1", updatedAt: 200, active: true, metadataVersion: 2)
        detached.metadata = SessionMetadata(path: "/repo", host: "test")
        store.applySessionEvent(try sessionUpdatedEvent("m1", dataJSON: fullSessionJSON(detached)))
        #expect(store.sessions.first?.metadata?.groupLeaderId == nil)
        #expect(store.sessions.first?.metadataVersion == 2)

        // A delayed REST refresh captured before detach must keep the newer metadata.
        await performer.enqueue(json: staleSnapshot)
        try await store.refresh()
        #expect(store.sessions.first?.metadata?.groupLeaderId == nil)
        #expect(store.sessions.first?.metadataVersion == 2)
    }

    @Test func delayedFullSSESnapshotAndDetailFetchDoNotRestoreOldGroupAfterDetach() async throws {
        let (performer, store) = try makeStore()
        var detached = storeSession("m1", updatedAt: 200, active: true, metadataVersion: 2)
        detached.metadata = SessionMetadata(path: "/repo", host: "test")
        store.applySessionEvent(try sessionUpdatedEvent("m1", dataJSON: fullSessionJSON(detached)))

        var staleFull = storeSession("m1", updatedAt: 150, active: true, metadataVersion: 1)
        staleFull.metadata = SessionMetadata(path: "/repo", host: "test", groupLeaderId: "leader")
        store.applySessionEvent(try sessionUpdatedEvent("m1", dataJSON: fullSessionJSON(staleFull)))
        #expect(store.sessions.first?.metadata?.groupLeaderId == nil)
        #expect(store.sessions.first?.metadataVersion == 2)
        #expect(store.detail(for: "m1")?.metadata?.groupLeaderId == nil)
        #expect(store.detail(for: "m1")?.metadataVersion == 2)

        await performer.enqueue(json: try sessionResponseJSON(staleFull))
        let loaded = try await store.loadSessionDetail("m1")
        #expect(loaded.metadata?.groupLeaderId == nil)
        #expect(loaded.metadataVersion == 2)
        #expect(store.detail(for: "m1")?.metadata?.groupLeaderId == nil)
    }

    @Test func refreshFailureThrowsAndKeepsPreviousState() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1")))
        try await store.refresh()
        await performer.enqueue(status: 500, json: "{\"error\":\"boom\"}")
        var thrown = false
        do {
            try await store.refresh()
        } catch {
            thrown = true
        }
        #expect(thrown, "refresh over a 500 must throw")
        #expect(store.sessions.map(\.id) == ["s1"])
    }

    // MARK: - Event: full session

    @Test func fullSessionEventReplacesTheDetailAndUpsertsTheSummary() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100, futureScheduledMessageCount: 2, nextScheduledAt: 999)
        ))
        try await store.refresh()

        let full = storeSession("s1", updatedAt: 5_000, agentStateVersion: 9)
        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(full)))

        #expect(store.detail(for: "s1") == full)
        let row = try #require(store.sessions.first)
        #expect(store.sessions.count == 1)
        #expect(row.updatedAt == 5_000)
        #expect(row.agentStateVersion == 9)
        // Hub-computed fields the projection cannot derive are preserved.
        #expect(row.futureScheduledMessageCount == 2)
        #expect(row.nextScheduledAt == 999)
    }

    @Test func fullSessionEventWithMismatchedIdFallsBackToListRefetch() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100)))
        try await store.refresh()
        // The refetch triggered by the mismatching payload:
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100),
            storeSummary("s2", updatedAt: 50)
        ))

        store.applySessionEvent(
            try sessionUpdatedEvent("s2", dataJSON: fullSessionJSON(storeSession("other-id")))
        )
        #expect(store.detail(for: "s2") == nil)
        try await expectEventually { store.sessions.contains { $0.id == "s2" } }
    }

    // MARK: - Event: patch

    @Test func generatedTitlePatchUpdatesListAndDetailAndRejectsAnOlderTitle() async throws {
        let (_, store) = try makeStore()
        var initial = storeSession("remote", updatedAt: 100)
        initial.metadata = SessionMetadata(path: "/repo", host: "test", flavor: "codex")
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: fullSessionJSON(initial)))
        let revision = store.listRevision
        let titlePatch = #"{"metadata":{"version":2,"value":{"path":"/repo","host":"test","flavor":"codex","summary":{"text":"Remote title","updatedAt":200}}}}"#
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: titlePatch))
        #expect(store.sessions.first?.metadata?.summary?.text == "Remote title")
        #expect(store.detail(for: "remote")?.metadata?.summary?.text == "Remote title")
        #expect(store.listRevision > revision)
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: titlePatch))
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: #"{"metadata":{"version":1,"value":{"path":"/repo","host":"test"}}}"#))
        #expect(store.sessions.first?.metadata?.summary?.text == "Remote title")
        #expect(store.detail(for: "remote")?.metadata?.summary?.text == "Remote title")
    }

    @Test func staleVersionedPatchLeavesDetailAndSummaryUntouched() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100, agentStateVersion: 5)
        ))
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", agentStateVersion: 5)))
        )

        let revisionBefore = store.listRevision
        store.applySessionEvent(try sessionUpdatedEvent(
            "s1",
            dataJSON: "{\"agentState\":{\"version\":4,\"value\":{\"requests\":{\"r1\":{\"tool\":\"Bash\"}}}}}"
        ))
        #expect(store.detail(for: "s1")?.agentStateVersion == 5)
        #expect(store.detail(for: "s1")?.agentState == nil)
        #expect(store.sessions.count == 1)
        #expect(store.sessions.first?.pendingRequestsCount == 0)
        // Stale patch must keep the list identity (no revision bump).
        #expect(store.listRevision == revisionBefore)
    }

    @Test func equalVersionPatchAppliesToTheSummaryButNotTheDetail() async throws {
        // The replicated web divergence: summary path >= vs detail path >.
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100, agentStateVersion: 5)
        ))
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", agentStateVersion: 5)))
        )

        store.applySessionEvent(try sessionUpdatedEvent(
            "s1",
            dataJSON: "{\"agentState\":{\"version\":5,\"value\":{\"requests\":{\"r1\":{\"tool\":\"Bash\"}}}}}"
        ))
        #expect(store.detail(for: "s1")?.agentState == nil, "detail gates strictly greater")
        let row = try #require(store.sessions.first)
        #expect(row.pendingRequestsCount == 1)
        #expect(row.pendingRequestKinds == [.permission])
    }

    @Test func newerVersionedPatchAppliesWithoutReordering() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", active: true, updatedAt: 100, lastUserMessageAt: 100, agentStateVersion: 5),
            storeSummary("s2", active: true, updatedAt: 200, lastUserMessageAt: 200)
        ))
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", agentStateVersion: 5)))
        )

        store.applySessionEvent(try sessionUpdatedEvent(
            "s1",
            dataJSON: "{\"updatedAt\":300,\"agentState\":{\"version\":6,\"value\":{\"requests\":{\"r1\":{\"tool\":\"Bash\"}}}}}"
        ))
        let detail = store.detail(for: "s1")
        #expect(detail?.agentStateVersion == 6)
        #expect(detail?.agentState?.requests?["r1"]?.tool == "Bash")
        // Permissions update badges, not the user-input ordering clock.
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
        #expect(store.sessions.last?.pendingRequestsCount == 1)
    }

    @Test func attachedJobPatchesUpdateTheRowWithoutARefetch() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100)))
        try await store.refresh()
        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: """
            {"attachedJob":{"version":3,"value":{"key":"import","label":"Import","status":"running",\
            "heartbeatAt":10,"startedAt":5,"updatedAt":10}}}
            """))
        #expect(store.sessions.first?.attachedJob?.label == "Import")
        #expect(store.sessions.first?.attachedJobUpdatedAt == 3)

        // A full-session event cannot carry the job; the row keeps it.
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", updatedAt: 200)))
        )
        #expect(store.sessions.first?.attachedJob?.label == "Import")
        #expect(store.sessions.first?.updatedAt == 200)

        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: "{\"attachedJob\":{\"version\":4,\"value\":null}}"))
        #expect(store.sessions.first?.attachedJob == nil)
        try await Task.sleep(for: .milliseconds(20))
        #expect(await performer.requests.count == 1, "Job patches are applied, not refetched")
    }

    @Test func keepAliveActiveAtOnlyPatchKeepsTheListIdentity() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", active: true, updatedAt: 100, activeAt: 1_000)
        ))
        try await store.refresh()
        let revisionBefore = store.listRevision
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: "{\"active\":true,\"activeAt\":11000}")
        )
        #expect(store.listRevision == revisionBefore)
    }

    @Test func patchForAnUnlistedSessionFallsBackToAListRefetch() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("brand-new", updatedAt: 10)))
        store.applySessionEvent(try sessionUpdatedEvent("brand-new", dataJSON: "{\"updatedAt\":10}"))
        try await expectEventually { store.sessions.contains { $0.id == "brand-new" } }
    }

    @Test func unparseableDataRefetchesListAndCachedDetail() async throws {
        // Detail + list refetch run concurrently — route by path, not FIFO.
        let performer = RoutingPerformer()
        let api = try makeStoreAPIClient(performer: performer)
        let store = SessionListStore(api: api, refreshBatch: .milliseconds(1))

        await performer.setRoutes([
            (pathPrefix: "/api/sessions", json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100))),
        ])
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", updatedAt: 100)))
        )

        await performer.setRoutes([
            (pathPrefix: "/api/sessions/s1", json: try sessionResponseJSON(storeSession("s1", updatedAt: 900))),
            (pathPrefix: "/api/sessions", json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 900))),
        ])
        // `data` present but neither a Session nor a strict patch.
        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: "{\"unknownKey\":1}"))
        try await expectEventually { store.sessions.contains { $0.updatedAt == 900 } }
        try await expectEventually { store.detail(for: "s1")?.updatedAt == 900 }
    }

    @Test func emptyObjectPatchTakesTheRestFallback() async throws {
        // `{}` decodes as an all-nil strict patch, but the web's
        // `getSessionPatch` rejects empty objects — the store must refetch
        // instead of treating it as an applied no-op.
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100)))
        try await store.refresh()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 700)))

        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: "{}"))
        try await expectEventually { store.sessions.first?.updatedAt == 700 }
    }

    // MARK: - Event: removal / add

    @Test func sessionRemovedDropsTheRowAndTheDetail() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1"), storeSummary("s2")))
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1")))
        )

        store.applySessionEvent(try sessionRemovedEvent("s1"))
        #expect(store.sessions.map(\.id) == ["s2"])
        #expect(store.detail(for: "s1") == nil)
    }

    @Test func sessionAddedWithAFullSessionInsertsANewRow() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 500)))
        try await store.refresh()
        store.applySessionEvent(
            try sessionAddedEvent("s2", dataJSON: fullSessionJSON(storeSession("s2", updatedAt: 900)))
        )
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
    }

    // MARK: - Pin / archive

    @Test func setPinModeFlipsFlagsOptimisticallyAndResorts() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()

        await performer.enqueue(json: "{\"ok\":true}") // PUT pin
        try await store.setPinMode(sessionId: "s2", mode: .project)
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
        #expect(store.sessions.first?.pinned == true)
        #expect(store.sessions.first?.globalPinned == false)

        await performer.enqueue(json: "{\"ok\":true}")
        try await store.setPinMode(sessionId: "s2", mode: .global)
        #expect(store.sessions.first?.pinned == false)
        #expect(store.sessions.first?.globalPinned == true)

        await performer.enqueue(json: "{\"ok\":true}")
        try await store.setPinMode(sessionId: "s2", mode: .none)
        #expect(store.sessions.map(\.id) == ["s1", "s2"])
    }

    @Test func setPinModeFailureRollsForwardToServerTruth() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()
        await performer.enqueue(status: 500, json: "{\"error\":\"boom\"}") // PUT pin fails
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))

        var thrown = false
        do {
            try await store.setPinMode(sessionId: "s2", mode: .project)
        } catch {
            thrown = true
        }
        #expect(thrown, "failed pin must rethrow")
        try await expectEventually {
            store.sessions.map(\.id) == ["s1", "s2"] && !store.sessions.contains { $0.pinned == true }
        }
    }

    @Test func archiveRemovesOptimisticallyAndRestoresOnFailure() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()

        await performer.enqueue(json: "{\"ok\":true}")
        try await store.archiveSession(sessionId: "s2")
        #expect(store.sessions.map(\.id) == ["s1"])

        await performer.enqueue(status: 409, json: "{\"error\":\"session_inactive\"}")
        var thrown = false
        do {
            try await store.archiveSession(sessionId: "s1")
        } catch {
            thrown = true
        }
        #expect(thrown, "failed archive must rethrow")
        #expect(store.sessions.map(\.id) == ["s1"], "failed archive restores the row")
    }

    @Test func retryArchiveCleanupKeepsArchivedRowAndSkipsRemovalNotification() async throws {
        let (performer, store) = try makeStore()
        var removals: [String] = []
        store.onSessionRemoved = { removals.append($0) }

        var archived = storeSummary("s1", active: false, updatedAt: 500)
        archived.metadata = SessionSummaryMetadata(path: "/repo", lifecycleState: SessionLifecycle.archived)
        await performer.enqueue(json: try sessionsResponseJSON(archived))
        try await store.refresh()

        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.retryArchiveCleanup(sessionId: "s1")

        #expect(store.sessions.map(\.id) == ["s1"])
        #expect(removals.isEmpty)
        let lastRequest = await performer.requests.last
        #expect(lastRequest?.httpMethod == "POST")
        #expect(lastRequest?.url?.path == "/api/sessions/s1/archive")
    }

    // MARK: - Rename / delete / reopen

    @Test func renameUpdatesTheNameOptimisticallyAndRollsForwardOnFailure() async throws {
        let (performer, store) = try makeStore()
        var named = storeSummary("s1", updatedAt: 900)
        named.metadata = SessionSummaryMetadata(name: "Old", path: "/repo")
        await performer.enqueue(json: try sessionsResponseJSON(named, storeSummary("bare", updatedAt: 100)))
        try await store.refresh()

        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.renameSession(sessionId: "s1", name: "New")
        #expect(store.sessions.first { $0.id == "s1" }?.metadata?.name == "New")
        // A row without metadata has nothing renderable to rename.
        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.renameSession(sessionId: "bare", name: "Ignored")
        #expect(store.sessions.first { $0.id == "bare" }?.metadata == nil)

        await performer.enqueue(status: 500, json: #"{"error":"boom"}"#)
        await performer.enqueue(json: try sessionsResponseJSON(named, storeSummary("bare", updatedAt: 100)))
        var thrown = false
        do {
            try await store.renameSession(sessionId: "s1", name: "Rejected")
        } catch {
            thrown = true
        }
        #expect(thrown, "failed rename must rethrow")
        try await expectEventually {
            store.sessions.first { $0.id == "s1" }?.metadata?.name == "Old"
        }
    }

    @Test func deleteRemovesOptimisticallyRestoresOnConflictAndNotifiesOnlyOnSuccess() async throws {
        let (performer, store) = try makeStore()
        var removals: [String] = []
        store.onSessionRemoved = { removals.append($0) }
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()

        await performer.enqueue(status: 409, json: #"{"error":"Cannot delete active session. Archive it first."}"#)
        do {
            try await store.deleteSession(sessionId: "s1")
            Issue.record("The delete should fail")
        } catch {
            #expect(isActiveSessionConflict(error))
        }
        #expect(store.sessions.map(\.id) == ["s1", "s2"], "failed delete restores the row in order")
        #expect(removals.isEmpty)

        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.deleteSession(sessionId: "s2")
        #expect(store.sessions.map(\.id) == ["s1"])
        #expect(removals == ["s2"])
    }

    @Test func reopenInPlaceMarksTheSessionActiveImmediately() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("live", active: true, updatedAt: 100),
            storeSummary("old", updatedAt: 900)
        ))
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["live", "old"])

        await performer.enqueue(json: #"{"ok":true,"sessionId":"old","resumed":true}"#)
        let response = try await store.reopenSession(sessionId: "old")
        #expect(response.sessionId == "old")
        #expect(store.sessions.map(\.id) == ["live", "old"], "reconnecting alone does not promote a row")
        #expect(store.sessions.last?.active == true)
    }

    @Test func reopenWithASupersedingIdRefetchesTheList() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("old", updatedAt: 900)))
        try await store.refresh()

        await performer.enqueue(json: #"{"ok":true,"sessionId":"new","resumed":false}"#)
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("new", active: true, updatedAt: 1_000),
            storeSummary("old", updatedAt: 900)
        ))
        let response = try await store.reopenSession(sessionId: "old")
        #expect(response.sessionId == "new")
        try await expectEventually { store.sessions.first?.id == "new" }
    }

    @Test func reopenFailureFormatsTheMissingMetadata() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(
            status: 422,
            json: #"{"error":"Session metadata is incomplete","missing":["path"]}"#
        )
        do {
            _ = try await store.reopenSession(sessionId: "s1")
            Issue.record("The reopen should fail")
        } catch {
            #expect(formatReopenError(error) == "Session metadata is incomplete (missing: path)")
        }
        #expect(formatReopenError(APIError(status: 503, body: #"{"error":"No machine online"}"#)) == "No machine online")
        #expect(formatReopenError(APIError(status: 500, body: "Bad Gateway")) == nil)
        #expect(formatReopenError(URLError(.timedOut)) == nil)
    }

    // MARK: - Snapshot

    @Test func removalNotificationsIgnoreFailedArchivesAndListReplacement() async throws {
        let (performer, store) = try makeStore()
        var removals: [String] = []
        store.onSessionRemoved = { removals.append($0) }
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1"), storeSummary("s2")))
        try await store.refresh()
        await performer.enqueue(status: 409, json: #"{"error":"cannot archive"}"#)
        do {
            try await store.archiveSession(sessionId: "s1")
            Issue.record("The archive should fail")
        } catch {}
        #expect(removals.isEmpty)
        #expect(store.sessions.contains { $0.id == "s1" })

        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.archiveSession(sessionId: "s1")
        #expect(removals == ["s1"])
        await performer.enqueue(json: try sessionsResponseJSON())
        try await store.refresh()
        #expect(removals == ["s1"], "A refreshed list is not an explicit removal event")

        // Removal still arrives when the ID is absent (new session/notification
        // raced the list), including the same ID replayed on both SSE pipes.
        store.applySessionEvent(try sessionRemovedEvent("s2"))
        store.applySessionEvent(try sessionRemovedEvent("s2"))
        #expect(removals == ["s1", "s2", "s2"])
    }

    @Test func summariesRoundTripThroughTheSnapshotIntoAColdStore() async throws {
        let directory = makeTempDirectory()
        let (performer, store) = try makeStore(snapshotDirectory: directory)
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("pinned", updatedAt: 100, pinned: true),
            storeSummary("recent", updatedAt: 900)
        ))
        try await store.refresh()
        await store.flushPersistence()

        let (_, cold) = try makeStore(snapshotDirectory: directory)
        #expect(cold.sessions.map(\.id) == ["pinned", "recent"])
        #expect(cold.sessions.first?.pinned == true)
        let file = directory.appendingPathComponent("sessions.json")
        #expect(FileManager.default.fileExists(atPath: file.path))
    }

    @Test func sseConfirmedCleanupPrunesLocalDissolveRetryAcrossReopenAndLaterSelfArchive() async throws {
        let (performer, store) = try makeStore()
        let dissolveStore = SessionGroupDissolveStore(scope: "hub:ns", defaults: nil)
        store.bindDissolveStore(dissolveStore)

        var memberV1 = storeSummary("member-a", active: true, updatedAt: 100, metadataVersion: 1)
        memberV1.metadata = SessionSummaryMetadata(path: "/repo", groupLeaderId: "leader")
        await performer.enqueue(json: try sessionsResponseJSON(memberV1))
        try await store.refresh()

        // Local dissolve attempt fails at metadataVersion 1 and leaves a settled retry.
        let token = dissolveStore.beginAttempt(
            sessionId: "member-a",
            leaderId: "leader",
            baseMetadataVersion: 1,
            baseHadConfirmedCleanup: false
        )
        dissolveStore.failAttempt(token: token)
        #expect(dissolveStore.isUnconfirmed("member-a"))

        // 1. SSE delivers hub-confirmed cleanup from another client (no refresh call):
        // bound dissolveStore prunes the settled retry immediately.
        var confirmedV3 = storeSession("member-a", updatedAt: 200, active: false, metadataVersion: 3)
        confirmedV3.metadata = SessionMetadata(
            path: "/repo",
            host: "test",
            lifecycleState: SessionLifecycle.archived,
            archiveCleanupConfirmed: true,
            groupLeaderId: "leader"
        )
        store.applySessionEvent(try sessionUpdatedEvent("member-a", dataJSON: fullSessionJSON(confirmedV3)))
        #expect(dissolveStore.allUnconfirmedSessionIds.isEmpty)

        // 2. Another client reopens member-a in place (metadataVersion 4) and later it
        // self-archives without a hub confirmation marker (metadataVersion 5):
        // the pruned retry must never reappear.
        var reopenedV4 = storeSession("member-a", updatedAt: 300, active: true, metadataVersion: 4)
        reopenedV4.metadata = SessionMetadata(
            path: "/repo",
            host: "test",
            lifecycleState: SessionLifecycle.running,
            groupLeaderId: "leader"
        )
        store.applySessionEvent(try sessionUpdatedEvent("member-a", dataJSON: fullSessionJSON(reopenedV4)))
        #expect(dissolveStore.allUnconfirmedSessionIds.isEmpty)

        var selfArchivedV5 = storeSession("member-a", updatedAt: 400, active: false, metadataVersion: 5)
        selfArchivedV5.metadata = SessionMetadata(
            path: "/repo",
            host: "test",
            lifecycleState: SessionLifecycle.archived,
            groupLeaderId: "leader"
        )
        store.applySessionEvent(try sessionUpdatedEvent("member-a", dataJSON: fullSessionJSON(selfArchivedV5)))
        #expect(dissolveStore.allUnconfirmedSessionIds.isEmpty)
        #expect(!dissolveStore.isUnconfirmed("member-a"))

        // 3. In-flight and newer failed attempts at metadataVersion 5 are preserved
        // against any stale earlier confirmation (metadataVersion 3).
        let inFlightToken = dissolveStore.beginAttempt(
            sessionId: "member-a",
            leaderId: "leader",
            baseMetadataVersion: 5,
            baseHadConfirmedCleanup: false
        )
        dissolveStore.reconcileConfirmedCleanups([SummaryPatching.toSessionSummary(confirmedV3)])
        #expect(dissolveStore.isUnconfirmed("member-a"))
        dissolveStore.failAttempt(token: inFlightToken)
        dissolveStore.reconcileConfirmedCleanups([SummaryPatching.toSessionSummary(confirmedV3)])
        #expect(dissolveStore.isUnconfirmed("member-a"))
    }

    @Test func ssePendingResumeArchivePreservesUnconfirmedCleanupSummaryFlag() async throws {
        let (_, store) = try makeStore()
        var pendingReopen = storeSession("member-a", updatedAt: 200, active: false, metadataVersion: 2)
        pendingReopen.metadata = SessionMetadata(
            path: "/repo",
            host: "test",
            groupLeaderId: "leader",
            pendingResumeArchive: PendingResumeArchive(
                archiveSnapshot: PendingResumeArchiveSnapshot(archiveCleanupUnconfirmed: true)
            )
        )
        store.applySessionEvent(try sessionUpdatedEvent("member-a", dataJSON: fullSessionJSON(pendingReopen)))
        #expect(store.sessions.first?.metadata?.archiveCleanupUnconfirmed == true)
    }
}
