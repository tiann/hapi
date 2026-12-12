import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking  // URLSession types live here on Linux
#endif
import HapiClient
import HapiProtocol
import Testing

// Transcription of the Android reference suite
// (`ChatViewModelInteractionTest.kt`) against the iOS `ChatInteractor`. The
// interactor runs over the REAL `APIClient`/`AuthManager`/`SessionListStore`/
// `MessageWindowControllers`, with only HTTP scripted (route-based recording
// performer) — so wire bodies are asserted as the canonical JSON the app
// actually sends (`HapiJSON.encoder` sorts keys deterministically).

private let chatSessionID = "sess-1"

// MARK: - Routing performer

/// Answers by (method, exact path) — scripted FIFOs first, then persistent
/// exact routes, then persistent suffix handlers, then `200 {}` — and records
/// every exchange for body/path assertions.
private actor ChatRoutingPerformer: HTTPPerforming {
    struct Exchange: Sendable {
        let method: String
        let path: String
        let body: String?
    }

    private(set) var exchanges: [Exchange] = []
    private var scripted: [String: [(status: Int, json: String)]] = [:]
    private var served: [String: (status: Int, json: String)] = [:]
    private var suffixRoutes: [(method: String, suffix: String, handler: @Sendable (URLRequest) -> (Int, String))] = []
    private var gatedRoutes: [(method: String, suffix: String)] = []
    private var gateWaiters: [CheckedContinuation<Void, Never>] = []

    /// One-shot response for an exact `path`, consumed in FIFO order.
    func script(_ method: String, _ path: String, status: Int = 200, json: String = "{}") {
        scripted["\(method) \(path)", default: []].append((status, json))
    }

    /// Persistent response for an exact `path` (later calls replace it).
    func serve(_ method: String, _ path: String, status: Int = 200, json: String) {
        served["\(method) \(path)"] = (status, json)
    }

    /// Persistent computed response for any path ending in `suffix`.
    func serveSuffix(
        _ method: String,
        _ suffix: String,
        handler: @escaping @Sendable (URLRequest) -> (Int, String)
    ) {
        suffixRoutes.append((method, suffix, handler))
    }

    /// Parks matching requests (after recording them) until ``openGates()``
    /// — in-flight-state tests.
    func gate(_ method: String, pathSuffix: String) {
        gatedRoutes.append((method, pathSuffix))
    }

    func openGates() {
        gatedRoutes = []
        let waiters = gateWaiters
        gateWaiters = []
        for waiter in waiters {
            waiter.resume()
        }
    }

    func bodies(_ method: String, pathSuffix: String) -> [String] {
        exchanges
            .filter { $0.method == method && $0.path.hasSuffix(pathSuffix) }
            .compactMap(\.body)
    }

    func count(_ method: String, pathSuffix: String) -> Int {
        exchanges.filter { $0.method == method && $0.path.hasSuffix(pathSuffix) }.count
    }

    func paths(_ method: String, pathSuffix: String) -> [String] {
        exchanges.filter { $0.method == method && $0.path.hasSuffix(pathSuffix) }.map(\.path)
    }

    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let method = request.httpMethod ?? "GET"
        let path = request.url?.path ?? ""
        exchanges.append(Exchange(
            method: method,
            path: path,
            body: request.httpBody.map { String(decoding: $0, as: UTF8.self) }
        ))
        if gatedRoutes.contains(where: { $0.method == method && path.hasSuffix($0.suffix) }) {
            await withCheckedContinuation { continuation in
                gateWaiters.append(continuation)
            }
        }
        let key = "\(method) \(path)"
        let status: Int
        let json: String
        if var queue = scripted[key], !queue.isEmpty {
            (status, json) = queue.removeFirst()
            scripted[key] = queue
        } else if let exact = served[key] {
            (status, json) = exact
        } else if let route = suffixRoutes.first(where: { $0.method == method && path.hasSuffix($0.suffix) }) {
            (status, json) = route.handler(request)
        } else {
            (status, json) = (200, "{}")
        }
        guard let url = request.url,
              let response = HTTPURLResponse(
                  url: url,
                  statusCode: status,
                  httpVersion: "HTTP/1.1",
                  headerFields: ["Content-Type": "application/json"]
              ) else {
            throw URLError(.badURL)
        }
        return (Data(json.utf8), response)
    }
}

// MARK: - Fakes & builders

@MainActor
private final class InMemoryChatDrafts: ChatDrafts {
    var storage: [String: String] = [:]

    func load(sessionId: String) -> String? { storage[sessionId] }

    func save(sessionId: String, text: String) {
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            storage[sessionId] = nil
        } else {
            storage[sessionId] = text
        }
    }

    func clear(sessionId: String) { storage[sessionId] = nil }

    func move(fromSessionId: String, toSessionId: String) {
        guard let draft = storage.removeValue(forKey: fromSessionId) else { return }
        if storage[toSessionId]?.isEmpty != false {
            storage[toSessionId] = draft
        }
    }
}

private func chatDetail(
    id: String = chatSessionID,
    flavor: String = "claude",
    active: Bool = true,
    thinking: Bool = false,
    permissionMode: PermissionMode? = .default,
    model: String? = nil,
    effort: String? = nil,
    agentState: AgentState? = nil
) -> Session {
    Session(
        id: id,
        namespace: "default",
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: active,
        activeAt: 0,
        metadata: SessionMetadata(path: "/repo/app", host: "devbox", flavor: flavor),
        metadataVersion: 1,
        agentState: agentState,
        agentStateVersion: 1,
        thinking: thinking,
        thinkingAt: 0,
        model: model,
        effort: effort,
        permissionMode: permissionMode
    )
}

private func bashRequest(_ command: String = "rm -rf build") -> AgentStateRequest {
    AgentStateRequest(tool: "Bash", arguments: .object(["command": .string(command)]))
}

/// Server-echoed queued row (`id != localId`, explicit `invokedAt: null` via
/// the wire collapse in `WindowMessage(wire:)`).
private func queuedServerRow(id: String, localId: String, text: String) -> DecryptedMessage {
    DecryptedMessage(
        id: id,
        seq: 7,
        localId: localId,
        content: .object([
            "role": .string("user"),
            "content": .object([
                "type": .string("text"),
                "text": .string(text),
            ]),
        ]),
        createdAt: 500,
        invokedAt: nil
    )
}

private func messageJSON(id: String, localId: String, text: String, invokedAt: Int) -> String {
    """
    {"id":"\(id)","seq":7,"localId":"\(localId)","createdAt":500,"invokedAt":\(invokedAt),\
    "content":{"role":"user","content":{"type":"text","text":"\(text)"}}}
    """
}

// MARK: - Harness

@MainActor
private final class ChatInteractionHarness {
    let performer: ChatRoutingPerformer
    let api: APIClient
    let store: SessionListStore
    let windows: MessageWindowControllers
    let drafts: InMemoryChatDrafts
    let interactor: ChatInteractor
    private(set) var events: [ChatInteractionEvent] = []

    let sessionID: String

    init(
        detail: Session = chatDetail(),
        activate: Bool = true,
        directSendGrace: Duration = .seconds(5)
    ) async throws {
        sessionID = detail.id
        let performer = ChatRoutingPerformer()
        self.performer = performer

        // Empty pages for every window sync; direction mirrors the query so
        // an after-catch-up never masquerades as a reset (Android fake note).
        await performer.serveSuffix("GET", "/messages") { request in
            let items = request.url
                .flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems } ?? []
            let names = Set(items.map(\.name))
            let direction = names.contains("afterAt")
                ? "after"
                : names.contains("beforeAt") ? "before" : "latest"
            let json = """
            {"messages":[],"page":{"direction":"\(direction)","limit":200,"epoch":1,\
            "reset":false,"hasMore":false}}
            """
            return (200, json)
        }
        // Queued-state reconcile: everything asked about is still queued.
        await performer.serveSuffix("POST", "/messages/queued-state") { request in
            struct Probe: Decodable { let localIds: [String] }
            var queued = "[]"
            if let body = request.httpBody,
               let probe = try? JSONDecoder().decode(Probe.self, from: body) {
                queued = "[" + probe.localIds.map { "\"\($0)\"" }.joined(separator: ",") + "]"
            }
            return (200, "{\"queuedLocalIds\":\(queued),\"invokedLocalMessages\":[]}")
        }
        await performer.serve("GET", "/api/sessions", json: "{\"sessions\":[]}")
        // Uploads succeed with a filename-derived path (Android fake parity).
        await performer.serveSuffix("POST", "/upload") { request in
            struct UploadBody: Decodable { let filename: String }
            let filename = request.httpBody
                .flatMap { try? JSONDecoder().decode(UploadBody.self, from: $0) }?
                .filename ?? "file"
            return (200, "{\"success\":true,\"path\":\"/uploads/\(filename)\"}")
        }
        await performer.serveSuffix("POST", "/upload/delete") { _ in
            (200, "{\"success\":true}")
        }

        let baseURL = try #require(URL(string: testHubURLString))
        let credentials = InMemoryCredentialStore()
        try credentials.store(HubCredentials(
            hubUrl: testHubURLString,
            accessToken: "access-token",
            jwt: freshJWT()
        ))
        let auth = AuthManager(
            baseURL: baseURL,
            credentialStore: credentials,
            performer: performer,
            now: { testNow }
        )
        let api = APIClient(baseURL: baseURL, authManager: auth, performer: performer)
        self.api = api
        store = SessionListStore(api: api)
        windows = MessageWindowControllers(provider: api)
        drafts = InMemoryChatDrafts()

        var localIdCounter = 0
        interactor = ChatInteractor(
            sessionId: detail.id,
            api: api,
            sessionStore: store,
            windows: windows,
            drafts: drafts,
            draftSaveDebounce: .milliseconds(10),
            directSendGrace: directSendGrace,
            now: { 1_000 },
            makeLocalId: {
                localIdCounter += 1
                return "local-\(localIdCounter)"
            }
        )
        interactor.onEvent = { [weak self] event in
            self?.events.append(event)
        }

        try await serveDetail(detail)
        _ = try await store.loadSessionDetail(detail.id)
        if activate {
            interactor.activate()
        }
    }

    /// Sets the detail `GET /api/sessions/:id` will answer from now on (the
    /// "server truth" for rollbacks and settle-patches), without loading it.
    func serveDetail(_ detail: Session) async throws {
        let data = try HapiJSON.encoder.encode(SessionResponse(session: detail))
        await performer.serve(
            "GET",
            "/api/sessions/\(detail.id)",
            json: String(decoding: data, as: UTF8.self)
        )
    }

    func window(_ sessionId: String? = nil) async -> MessageWindowController {
        await windows.open(sessionId: sessionId ?? sessionID)
    }

    func row(localId: String, in sessionId: String? = nil) async -> WindowMessage? {
        await window(sessionId).state.messages.first { $0.localId == localId }
    }
}

/// Polls `condition` (10 ms cadence) until true or `timeout`; returns the
/// final verdict for `#expect`.
@MainActor
private func eventually(
    timeout: Duration = .seconds(5),
    _ condition: @MainActor () async -> Bool
) async -> Bool {
    let clock = ContinuousClock()
    let deadline = clock.now.advanced(by: timeout)
    while clock.now < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return await condition()
}

// MARK: - Tests

@Suite("ChatInteractor")
@MainActor
struct ChatInteractorTests {

    // MARK: Send

    @Test func optimisticSendHappyPathPostsQueueDeliveryAndSettlesToSent() async throws {
        let harness = try await ChatInteractionHarness()

        harness.interactor.setComposerText("hello agent")
        harness.interactor.sendMessage()

        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .sent
        })
        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends == [#"{"deliveryMode":"queue","localId":"local-1","text":"hello agent"}"#])
        // Optimistic until the SSE echo replaces it.
        #expect(await harness.row(localId: "local-1")?.id == "local-1")
        #expect(harness.interactor.composerText.isEmpty)
        #expect(harness.drafts.storage[chatSessionID] == nil)
    }

    @Test func sendWhileThinkingSettlesToQueuedAndSteerIntentRidesTheWire() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))

        harness.interactor.setComposerText("steer this")
        harness.interactor.sendMessage(as: .steer)

        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .queued
        })
        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends == [#"{"deliveryMode":"steer","localId":"local-1","text":"steer this"}"#])
    }

    @Test func ordinarySendFollowsTheAdvertisedHubDefaultAndExplicitModesOverrideIt() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))
        harness.interactor.followUpDefault = .steer

        let modes: [MessageDeliveryMode?] = [nil, .queue, .steer]
        for (index, mode) in modes.enumerated() {
            harness.interactor.setComposerText("m\(index)")
            harness.interactor.sendMessage(as: mode)
            #expect(await eventually {
                await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages").count == index + 1
                    && !harness.interactor.composer.isSending
            })
        }
        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends.map { $0.contains(#""deliveryMode":"default""#) } == [true, false, false])
        #expect(sends.map { $0.contains(#""deliveryMode":"queue""#) } == [false, true, false])
        #expect(sends.map { $0.contains(#""deliveryMode":"steer""#) } == [false, false, true])
    }

    @Test func aLatePostResponseKeepsADeliveryStateSSEAlreadyReported() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))
        harness.interactor.followUpDefault = .steer
        await harness.performer.gate("POST", pathSuffix: "/api/sessions/sess-1/messages")

        harness.interactor.setComposerText("steer me")
        harness.interactor.sendMessage()
        #expect(await eventually { await harness.row(localId: "local-1")?.status == .sending })
        // The Hub's automatic steer went indeterminate before the POST answered.
        await harness.window().markIndeterminate(localIds: ["local-1"])
        await harness.performer.openGates()

        #expect(await eventually { !harness.interactor.composer.isSending })
        #expect(await harness.row(localId: "local-1")?.status == .indeterminate)
    }

    @Test func failedSendMarksTheRowFailedAndRetryRefiresWithTheSameLocalId() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.performer.script(
            "POST", "/api/sessions/sess-1/messages",
            status: 500, json: #"{"error":"boom"}"#
        )

        harness.interactor.setComposerText("try me")
        harness.interactor.sendMessage()
        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .failed
        })

        harness.interactor.retryFailedMessage(localId: "local-1")
        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .sent
        })
        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends.count == 2)
        // Retry never re-binds a steer intent; durable queue only.
        #expect(sends[1] == #"{"deliveryMode":"queue","localId":"local-1","text":"try me"}"#)
    }

    @Test func sessionInactiveResumesOnceAndRetriesAgainstTheSameId() async throws {
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(active: false, permissionMode: .acceptEdits)
        )
        await harness.performer.script(
            "POST", "/api/sessions/sess-1/messages",
            status: 409, json: #"{"error":"Session is inactive","code":"session_inactive"}"#
        )
        await harness.performer.serve(
            "POST", "/api/sessions/sess-1/resume",
            json: #"{"sessionId":"sess-1"}"#
        )

        harness.interactor.setComposerText("wake up")
        harness.interactor.sendMessage()

        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .sent
        })
        let resumes = await harness.performer.bodies("POST", pathSuffix: "/resume")
        #expect(resumes == [#"{"permissionMode":"acceptEdits"}"#])
        let sendCount = await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sendCount == 2)
        // Resume success reflects activity locally.
        #expect(harness.store.detail(for: chatSessionID)?.active == true)
    }

    @Test func sessionInactiveResumeWithASupersedingIdMigratesTheSendAndEmitsTheEvent() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(active: false))
        await harness.performer.script(
            "POST", "/api/sessions/sess-1/messages",
            status: 409, json: #"{"error":"Session is inactive","code":"session_inactive"}"#
        )
        await harness.performer.serve(
            "POST", "/api/sessions/sess-1/resume",
            json: #"{"sessionId":"sess-2"}"#
        )

        harness.interactor.setComposerText("follow me")
        harness.interactor.sendMessage()

        #expect(await eventually {
            harness.events.contains(.sessionSuperseded(sessionId: "sess-2"))
        })
        // The retry targeted the superseding session…
        let targetSends = await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-2/messages")
        #expect(targetSends == 1)
        // …and the optimistic row lives (settled) in the new window only.
        #expect(await eventually {
            await harness.row(localId: "local-1", in: "sess-2")?.status == .sent
        })
        #expect(await harness.row(localId: "local-1") == nil)
        // The draft was cleared before the send; migration must not resurrect it.
        #expect(harness.drafts.storage["sess-2"] == nil)
    }

    // MARK: Attachments (A-M3f, transcribed from the Android VM suite)

    private func preparedShot(id: String = "att-1", filename: String = "shot.jpg") -> PreparedAttachment {
        PreparedAttachment(
            id: id,
            filename: filename,
            mimeType: "image/jpeg",
            bytes: Data([1, 2, 3]),
            previewBytes: Data([7, 7])
        )
    }

    /// The canonical send body for one `preparedShot` upload.
    private func attachmentSendBody(text: String, filename: String = "shot.jpg") -> String {
        let preview = AttachmentPolicy.dataUrl(mimeType: "image/jpeg", bytes: Data([7, 7]))
        return "{\"attachments\":[{\"filename\":\"\(filename)\",\"id\":\"att-1\","
            + "\"mimeType\":\"image/jpeg\",\"path\":\"/uploads/\(filename)\","
            + "\"previewUrl\":\"\(preview)\",\"size\":3}],"
            + "\"deliveryMode\":\"queue\",\"localId\":\"local-1\",\"text\":\"\(text)\"}"
    }

    @Test func inactiveAttachmentResumesAndRetriesEvenWithStaleActiveState() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(permissionMode: .acceptEdits))
        await harness.performer.script("POST", "/api/sessions/sess-1/upload", status: 409,
            json: #"{"error":"Session is inactive","code":"session_inactive"}"#)
        await harness.performer.serve("POST", "/api/sessions/sess-1/resume", json: #"{"sessionId":"sess-1"}"#)
        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.allReady })
        #expect(await harness.performer.bodies("POST", pathSuffix: "/resume") == [#"{"permissionMode":"acceptEdits"}"#])
        #expect(await harness.performer.count("POST", pathSuffix: "/upload") == 2)
        #expect(harness.events.isEmpty)
    }

    @Test func concurrentInactiveAttachmentsShareOneResume() async throws {
        let harness = try await ChatInteractionHarness()
        for _ in 0..<2 {
            await harness.performer.script("POST", "/api/sessions/sess-1/upload", status: 409,
                json: #"{"code":"session_inactive"}"#)
        }
        await harness.performer.serve("POST", "/api/sessions/sess-1/resume", json: #"{"sessionId":"sess-1"}"#)
        await harness.performer.gate("POST", pathSuffix: "/resume")
        harness.interactor.attachments.add(preparedShot())
        harness.interactor.attachments.add(preparedShot(id: "att-2", filename: "second.jpg"))
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/upload") == 2 })
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/resume") == 1 })
        await harness.performer.openGates()
        #expect(await eventually { harness.interactor.attachments.allReady })
        #expect(await harness.performer.count("POST", pathSuffix: "/resume") == 1)
        #expect(await harness.performer.count("POST", pathSuffix: "/upload") == 4)
    }

    @Test func supersedingUploadHandsOffDraftAndTrayAndReuploadsReadyPaths() async throws {
        let harness = try await ChatInteractionHarness()
        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.allReady })
        await harness.performer.script("POST", "/api/sessions/sess-1/upload", status: 409,
            json: #"{"code":"session_inactive"}"#)
        await harness.performer.serve("POST", "/api/sessions/sess-1/resume", json: #"{"sessionId":"sess-2"}"#)
        await harness.performer.serve("POST", "/api/sessions/sess-2/upload",
            json: #"{"success":true,"path":"/new-session/upload"}"#)
        await harness.performer.gate("POST", pathSuffix: "/resume")
        var replacement: ChatInteractor?
        harness.interactor.onAttachmentSessionSuperseded = { target, source in
            let (tray, text) = source.prepareComposerHandoff()
            #expect(target == "sess-2")
            #expect(text == "latest typing")
            let next = ChatInteractor(sessionId: target, api: harness.api, sessionStore: harness.store,
                windows: harness.windows, drafts: harness.drafts, attachments: tray)
            replacement = next
            harness.interactor.deactivate()
            next.activate()
        }
        harness.interactor.setComposerText("before resume")
        harness.interactor.attachments.add(preparedShot(id: "att-2", filename: "second.jpg"))
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/resume") == 1 })
        harness.interactor.setComposerText("latest typing")
        await harness.performer.openGates()
        #expect(await eventually { replacement?.attachments.allReady == true && replacement?.composerText == "latest typing" })
        let next = try #require(replacement)
        #expect(next.attachments === harness.interactor.attachments)
        #expect(next.attachments.items.map(\.id) == ["att-1", "att-2"])
        #expect(await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-2/upload") == 2)
        #expect(harness.drafts.storage["sess-1"] == nil)
        #expect(harness.drafts.storage["sess-2"] == "latest typing")
        #expect(harness.events.contains(.sessionSuperseded(sessionId: "sess-2")))
        next.sendMessage()
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-2/messages") == 1 })
        let body = try #require(await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-2/messages").first)
        let request = try HapiJSON.decoder.decode(SendMessageRequest.self, from: Data(body.utf8))
        #expect(request.attachments?.map(\.path) == ["/new-session/upload", "/new-session/upload"])
        #expect(request.text == "latest typing")
        #expect(harness.drafts.storage["sess-2"] == nil)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-1/upload/delete") == 1 })
        #expect(await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-2/upload/delete") == 0)
        next.deactivate()
    }

    @Test func removingAttachmentDuringResumeDoesNotUploadItAgain() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.performer.script("POST", "/api/sessions/sess-1/upload", status: 409,
            json: #"{"code":"session_inactive"}"#)
        await harness.performer.serve("POST", "/api/sessions/sess-1/resume", json: #"{"sessionId":"sess-1"}"#)
        await harness.performer.gate("POST", pathSuffix: "/resume")
        var recovering = false
        harness.interactor.onAttachmentSessionRecovery = { recovering = $0 }
        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { recovering })
        harness.interactor.attachments.remove("att-1")
        await harness.performer.openGates()
        #expect(await eventually { !recovering })
        #expect(harness.interactor.attachments.items.isEmpty)
        #expect(await harness.performer.count("POST", pathSuffix: "/upload") == 1)
    }

    @Test func failedResumeRetainsPayloadAndAllowsManualRetry() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.performer.script("POST", "/api/sessions/sess-1/upload", status: 409,
            json: #"{"code":"session_inactive"}"#)
        await harness.performer.serve("POST", "/api/sessions/sess-1/resume", status: 503,
            json: #"{"error":"Machine is offline"}"#)
        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.items.first?.status == .failed })
        #expect(harness.interactor.attachments.items.first?.errorMessage == "HTTP 503 (Machine is offline)")
        harness.interactor.attachments.retry("att-1")
        #expect(await eventually { harness.interactor.attachments.allReady })
        #expect(harness.interactor.attachments.items.first?.errorMessage == nil)
    }

    @Test func stillInactiveAfterResumeFailsWithoutRecoveryLoop() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.performer.serve("POST", "/api/sessions/sess-1/upload", status: 409,
            json: #"{"code":"session_inactive"}"#)
        await harness.performer.serve("POST", "/api/sessions/sess-1/resume", json: #"{"sessionId":"sess-1"}"#)
        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.items.first?.status == .failed })
        #expect(await harness.performer.count("POST", pathSuffix: "/resume") == 1)
        #expect(await harness.performer.count("POST", pathSuffix: "/upload") == 2)
        #expect(harness.interactor.attachments.items.first?.errorMessage == "HTTP 409 (session_inactive)")
    }

    @Test func ordinaryUploadFailureDoesNotResumeSession() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.performer.script("POST", "/api/sessions/sess-1/upload", status: 413,
            json: #"{"error":"File too large"}"#)
        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.items.first?.status == .failed })
        #expect(await harness.performer.count("POST", pathSuffix: "/resume") == 0)
    }

    @Test func sendRidesReadyAttachmentsAsWireMetadataAndTheOptimisticRowCarriesThem() async throws {
        let harness = try await ChatInteractionHarness()

        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.allReady })
        harness.interactor.setComposerText("see the screenshot")
        harness.interactor.sendMessage()

        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .sent
        })
        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends == [attachmentSendBody(text: "see the screenshot")])

        // The optimistic row carries the attachments — thumbnails render
        // before the SSE echo replaces it.
        let row = try #require(await harness.row(localId: "local-1"))
        let normalized = try #require(normalizeDecryptedMessage(row.asDecryptedMessage))
        guard case .user(_, let attachments) = normalized.content else {
            Issue.record("expected a user row")
            return
        }
        #expect(attachments?.map(\.filename) == ["shot.jpg"])

        // The tray was consumed by the send.
        #expect(harness.interactor.attachments.items.isEmpty)
    }

    @Test func attachmentsOnlySendPostsEmptyText() async throws {
        let harness = try await ChatInteractionHarness()

        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.allReady })
        harness.interactor.sendMessage()

        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-1/messages") == 1
        })
        // Wire allows text OR attachments — empty text rides along.
        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends == [attachmentSendBody(text: "")])
    }

    @Test func sendRefusesWhileAnAttachmentUploadIsUnsettled() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.performer.gate("POST", pathSuffix: "/upload")

        harness.interactor.attachments.add(preparedShot())
        // Upload started and parked on the gate.
        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/upload") == 1
        })
        harness.interactor.setComposerText("hold on")
        harness.interactor.sendMessage()

        #expect(await eventually {
            harness.events.contains { event in
                if case .notice(let message) = event { return message.contains("uploading") }
                return false
            }
        })
        let refusedSends = await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(refusedSends == 0)
        // The draft text and the chip both survive the refused send.
        #expect(harness.interactor.composerText == "hold on")
        #expect(harness.interactor.attachments.items.count == 1)

        // Once the upload settles, the same send goes through with metadata.
        await harness.performer.openGates()
        #expect(await eventually { harness.interactor.attachments.allReady })
        harness.interactor.sendMessage()
        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-1/messages") == 1
        })
        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends == [attachmentSendBody(text: "hold on")])
    }

    @Test func failedSendRetryReSendsTheSameAttachmentsFromTheWireRow() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.performer.script(
            "POST", "/api/sessions/sess-1/messages",
            status: 500, json: #"{"error":"boom"}"#
        )

        harness.interactor.attachments.add(preparedShot())
        #expect(await eventually { harness.interactor.attachments.allReady })
        harness.interactor.setComposerText("try again")
        harness.interactor.sendMessage()
        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .failed
        })

        harness.interactor.retryFailedMessage(localId: "local-1")
        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .sent
        })

        let sends = await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages")
        #expect(sends.count == 2)
        // Attachments round-tripped through the optimistic row's wire JSON —
        // the retry body is byte-identical (canonical sorted keys).
        #expect(sends[0] == sends[1])
        #expect(sends[1].contains("/uploads/shot.jpg"))
    }

    @Test func removingAReadyChipDeletesTheHubUploadAndDiscardDropsTheRest() async throws {
        let harness = try await ChatInteractionHarness()

        harness.interactor.attachments.add(preparedShot(id: "att-1", filename: "a.jpg"))
        #expect(await eventually { harness.interactor.attachments.allReady })
        harness.interactor.attachments.remove("att-1")
        #expect(await eventually {
            await harness.performer.bodies("POST", pathSuffix: "/upload/delete")
                == [#"{"path":"/uploads/a.jpg"}"#]
        })
        #expect(harness.interactor.attachments.items.isEmpty)

        // Un-sent leftovers are discarded when the screen goes away for good.
        harness.interactor.attachments.add(preparedShot(id: "att-2", filename: "b.jpg"))
        #expect(await eventually { harness.interactor.attachments.allReady })
        harness.interactor.discardAttachments()
        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/upload/delete") == 2
        })
        #expect(harness.interactor.attachments.items.isEmpty)
    }

    // MARK: Queued bar

    @Test func idleSendSkipsTheQueuedBarUntilTheGraceExpires() async throws {
        let harness = try await ChatInteractionHarness(directSendGrace: .milliseconds(500))

        harness.interactor.setComposerText("go now")
        harness.interactor.sendMessage()

        #expect(await eventually {
            await harness.row(localId: "local-1")?.status == .sent
        })
        #expect(harness.interactor.directSendLocalIds == ["local-1"])
        #expect(harness.interactor.queuedRows.isEmpty)
        // Still uninvoked after the grace: genuinely waiting, so it queues.
        #expect(await eventually {
            harness.interactor.queuedRows.contains { $0.id == "local-1" }
        })
        #expect(harness.interactor.directSendLocalIds.isEmpty)
    }

    @Test func sendWhileThinkingGoesStraightToTheQueuedBar() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))

        harness.interactor.setComposerText("later")
        harness.interactor.sendMessage()

        #expect(await eventually {
            harness.interactor.queuedRows.contains { $0.id == "local-1" }
        })
        #expect(harness.interactor.directSendLocalIds.isEmpty)
    }

    @Test(arguments: [true, false])
    func hermesOffersRetryOnlyAfterLiveDeliveryBecomesUnknown(thinking: Bool) async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(flavor: "hermes", thinking: thinking), activate: false)
        let window = await harness.window()
        await window.ingestSSEMessages([WindowMessage(wire: queuedServerRow(id: "srv-1", localId: "l-1", text: "/model new"))])
        await harness.performer.gate("POST", pathSuffix: "/messages/queued-state")
        harness.interactor.activate()
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/messages/queued-state") == 1 })
        let pending = #"{"type":"messages-indeterminate","sessionId":"sess-1","localIds":["l-1"],"dispatching":true}"#
        await window.onMessageEvent(try decodeSyncEvent(pending))
        await harness.performer.openGates()
        #expect(await harness.row(localId: "l-1")?.status == .dispatching)
        #expect(await eventually {
            harness.interactor.queuedRows.contains { !$0.indeterminate && !$0.canAct && !$0.canSteer }
        })
        let unknown = #"{"type":"messages-indeterminate","sessionId":"sess-1","localIds":["l-1"]}"#
        await window.onMessageEvent(try decodeSyncEvent(unknown))
        #expect(await eventually { harness.interactor.queuedRows.contains { $0.indeterminate && $0.canAct } })
        await window.markConsumed(localIds: ["l-1"], invokedAt: 900)
        #expect(await eventually { harness.interactor.queuedRows.isEmpty })
    }

    @Test func queuedCancelInvokedRaceIngestsTheAuthoritativeRowAsSent() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.window().ingestSSEMessages([
            WindowMessage(wire: queuedServerRow(id: "srv-1", localId: "l-1", text: "queued text"))
        ])
        #expect(await eventually {
            harness.interactor.queuedRows.contains { $0.id == "srv-1" && $0.canAct }
        })

        await harness.performer.script(
            "DELETE", "/api/sessions/sess-1/messages/srv-1",
            json: #"{"status":"invoked","message":\#(messageJSON(id: "srv-1", localId: "l-1", text: "queued text", invokedAt: 900))}"#
        )
        harness.interactor.cancelQueuedMessage("srv-1")

        #expect(await eventually { harness.interactor.queuedRows.isEmpty })
        #expect(await eventually {
            let row = await harness.row(localId: "l-1")
            return row?.status == .sent && row?.invokedAtNumber == 900
        })
        let cancels = await harness.performer.count("DELETE", pathSuffix: "/messages/srv-1")
        #expect(cancels == 1)
    }

    @Test func steerPostsAndAnInvokedAnswerReconcilesAMissedConsume() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))
        await harness.window().ingestSSEMessages([
            WindowMessage(wire: queuedServerRow(id: "srv-2", localId: "l-2", text: "steer me"))
        ])
        #expect(await eventually {
            harness.interactor.queuedRows.contains { $0.id == "srv-2" && $0.canSteer }
        })

        await harness.performer.script(
            "POST", "/api/sessions/sess-1/messages/srv-2/steer",
            json: #"{"status":"invoked","message":\#(messageJSON(id: "srv-2", localId: "l-2", text: "steer me", invokedAt: 950))}"#
        )
        harness.interactor.steerQueuedMessage("srv-2")

        #expect(await eventually {
            await harness.row(localId: "l-2")?.invokedAtNumber == 950
        })
        let steers = await harness.performer.count("POST", pathSuffix: "/messages/srv-2/steer")
        #expect(steers == 1)
    }

    @Test func editCancelsAndPrefillsTheComposer() async throws {
        let harness = try await ChatInteractionHarness()
        await harness.window().ingestSSEMessages([
            WindowMessage(wire: queuedServerRow(id: "srv-3", localId: "l-3", text: "edit me"))
        ])
        #expect(await eventually {
            harness.interactor.queuedRows.contains { $0.id == "srv-3" && $0.canAct }
        })

        await harness.performer.script(
            "DELETE", "/api/sessions/sess-1/messages/srv-3",
            json: #"{"status":"cancelled","localId":"l-3"}"#
        )
        harness.interactor.editQueuedMessage("srv-3")

        #expect(await eventually { harness.interactor.composerText == "edit me" })
        let cancels = await harness.performer.count("DELETE", pathSuffix: "/messages/srv-3")
        #expect(cancels == 1)
    }

    // MARK: Permissions

    @Test func claudeApproveBodiesMatchTheWebPermissionFooterExactly() async throws {
        let requests: [String: AgentStateRequest] = [
            "r-allow": bashRequest(),
            "r-session": bashRequest("git push"),
            "r-edits": AgentStateRequest(tool: "Edit", arguments: .object(["file_path": .string("/a")])),
            "r-deny": bashRequest(),
        ]
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(flavor: "claude", agentState: AgentState(requests: requests))
        )

        harness.interactor.resolvePermission(requestId: "r-allow", action: .allow)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 1 })
        harness.interactor.resolvePermission(requestId: "r-session", action: .allowForSession)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 2 })
        harness.interactor.resolvePermission(requestId: "r-edits", action: .allowAllEdits)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 3 })
        harness.interactor.resolvePermission(requestId: "r-deny", action: .deny)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/deny") == 1 })

        let approveBodies = await harness.performer.bodies("POST", pathSuffix: "/approve")
        #expect(approveBodies == [
            #"{}"#,
            #"{"allowTools":["Bash(git push)"]}"#,
            #"{"mode":"acceptEdits"}"#,
        ])
        let approvePaths = await harness.performer.paths("POST", pathSuffix: "/approve")
        #expect(approvePaths == [
            "/api/sessions/sess-1/permissions/r-allow/approve",
            "/api/sessions/sess-1/permissions/r-session/approve",
            "/api/sessions/sess-1/permissions/r-edits/approve",
        ])
        let denyBodies = await harness.performer.bodies("POST", pathSuffix: "/deny")
        #expect(denyBodies == [#"{}"#])
    }

    @Test func codexFamilyApproveAndAbortBodiesUseDecisions() async throws {
        let requests: [String: AgentStateRequest] = [
            "r-yes": AgentStateRequest(tool: "CodexBash", arguments: .object(["command": .string("ls")])),
            "r-yes-session": AgentStateRequest(tool: "CodexBash"),
            "r-abort": AgentStateRequest(tool: "CodexBash"),
        ]
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(flavor: "codex", agentState: AgentState(requests: requests))
        )

        harness.interactor.resolvePermission(requestId: "r-yes", action: .allow)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 1 })
        harness.interactor.resolvePermission(requestId: "r-yes-session", action: .allowForSession)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 2 })
        harness.interactor.resolvePermission(requestId: "r-abort", action: .abort)
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/deny") == 1 })

        let approveBodies = await harness.performer.bodies("POST", pathSuffix: "/approve")
        #expect(approveBodies == [
            #"{"decision":"approved"}"#,
            #"{"decision":"approved_for_session"}"#,
        ])
        let denyBodies = await harness.performer.bodies("POST", pathSuffix: "/deny")
        #expect(denyBodies == [#"{"decision":"abort"}"#])
        let denyPaths = await harness.performer.paths("POST", pathSuffix: "/deny")
        #expect(denyPaths == ["/api/sessions/sess-1/permissions/r-abort/deny"])
    }

    @Test func answersPostFlatForAskUserQuestionAndNestedForRequestUserInput() async throws {
        let requests: [String: AgentStateRequest] = [
            "r-ask": AgentStateRequest(tool: "AskUserQuestion"),
            "r-input": AgentStateRequest(tool: "request_user_input"),
        ]
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(flavor: "claude", agentState: AgentState(requests: requests))
        )

        harness.interactor.resolvePermission(
            requestId: "r-ask",
            action: .flatAnswers(["0": ["Option A", "free text"]])
        )
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 1 })
        harness.interactor.resolvePermission(
            requestId: "r-input",
            action: .nestedAnswers(["field1": ["Yes", "user_note: extra note"]])
        )
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 2 })

        let approveBodies = await harness.performer.bodies("POST", pathSuffix: "/approve")
        #expect(approveBodies == [
            #"{"answers":{"0":["Option A","free text"]}}"#,
            #"{"answers":{"field1":{"answers":["Yes","user_note: extra note"]}}}"#,
        ])
    }

    @Test func permission404BecomesTheBenignAlreadyHandledOverride() async throws {
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(agentState: AgentState(requests: ["r-gone": bashRequest()]))
        )
        await harness.performer.script(
            "POST", "/api/sessions/sess-1/permissions/r-gone/approve",
            status: 404, json: #"{"error":"Request not found"}"#
        )

        harness.interactor.resolvePermission(requestId: "r-gone", action: .allow)

        #expect(await eventually {
            harness.interactor.permissionOverrides["r-gone"] == .alreadyHandled
        })
        #expect(harness.events.contains(.notice("Request was already handled")))
    }

    @Test func successfulResolveKeepsTheRowResolvingUntilTheAgentStatePatchSettlesIt() async throws {
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(agentState: AgentState(requests: ["r-live": bashRequest()]))
        )

        harness.interactor.resolvePermission(requestId: "r-live", action: .allow)
        #expect(await eventually {
            harness.interactor.permissionOverrides["r-live"] == .resolving
        })
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/approve") == 1 })
        // Still resolving after the POST succeeded — only the patch settles it.
        #expect(harness.interactor.permissionOverrides["r-live"] == .resolving)

        // The agentState patch lands (request moved to completedRequests).
        try await harness.serveDetail(chatDetail(agentState: AgentState(requests: [:])))
        _ = try await harness.store.loadSessionDetail(chatSessionID)
        #expect(harness.interactor.permissionOverrides.isEmpty)
    }

    // MARK: Config

    @Test func collaborationModeSwitchesIndependentlyOfPermissionsAndSerializesChanges() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(flavor: "codex"), activate: false)
        let interactor = harness.interactor
        #expect(interactor.config.collaborationMode == nil)
        #expect(interactor.config.canChangeCollaborationMode)
        interactor.setCollaborationMode(.default)
        #expect(await harness.performer.count("POST", pathSuffix: "/collaboration-mode") == 0)
        await harness.performer.gate("POST", pathSuffix: "/collaboration-mode")
        defer { Task { await harness.performer.openGates() } }
        interactor.setCollaborationMode(.plan)
        #expect(interactor.config.collaborationMode == .plan)
        #expect(interactor.config.permissionMode == .default)
        #expect(interactor.configOpPending)
        interactor.setCollaborationMode(.default)
        interactor.setModel("other")
        #expect(await eventually { await harness.performer.count("POST", pathSuffix: "/collaboration-mode") == 1 })
        #expect(await harness.performer.count("POST", pathSuffix: "/model") == 0)
        await harness.performer.openGates()
        #expect(await eventually { !interactor.configOpPending })
        interactor.setCollaborationMode(.plan)
        interactor.setCollaborationMode(.default)
        #expect(await eventually { !interactor.configOpPending })
        #expect(await harness.performer.bodies("POST", pathSuffix: "/collaboration-mode") == [#"{"mode":"plan"}"#, #"{"mode":"default"}"#])
        #expect(interactor.config.permissionMode == .default)

        harness.store.applySessionEvent(.sessionUpdated(namespace: nil, sessionId: chatSessionID, data: .patch(SessionPatch(collaborationMode: .plan))))
        #expect(interactor.config.collaborationMode == .plan)
        #expect(await harness.performer.count("POST", pathSuffix: "/collaboration-mode") == 2)
    }

    @Test func collaborationModeRejectsUnavailableSessionsButAllowsConcurrentTerminals() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(flavor: "claude"), activate: false)
        let interactor = harness.interactor
        #expect(!interactor.config.canChangeCollaborationMode)
        interactor.setCollaborationMode(.plan)
        harness.store.updateDetailLocal(chatSessionID) {
            $0.metadata?.flavor = "codex"
            $0.active = false
        }
        #expect(!interactor.config.canChangeCollaborationMode)
        interactor.setCollaborationMode(.plan)
        harness.store.updateDetailLocal(chatSessionID) {
            $0.active = true
            $0.agentState = AgentState(controlledByUser: true)
        }
        #expect(!interactor.config.canChangeCollaborationMode)
        interactor.setCollaborationMode(.plan)
        #expect(await harness.performer.count("POST", pathSuffix: "/collaboration-mode") == 0)
        harness.store.updateDetailLocal(chatSessionID) {
            $0.metadata?.capabilities = SessionCapabilities(concurrentClients: true)
        }
        #expect(interactor.config.canChangeCollaborationMode)
        interactor.setCollaborationMode(.plan)
        #expect(await eventually { !interactor.configOpPending })
        #expect(await harness.performer.count("POST", pathSuffix: "/collaboration-mode") == 1)
        harness.store.releaseDetail(chatSessionID)
        #expect(!interactor.config.canChangeCollaborationMode)
    }

    @Test func rejectedCollaborationModeReloadsServerTruthAndReportsFailure() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(flavor: "codex"), activate: false)
        await harness.performer.script("POST", "/api/sessions/sess-1/collaboration-mode", status: 409, json: #"{"error":"Config rejected"}"#)
        harness.interactor.setCollaborationMode(.plan)
        #expect(harness.interactor.config.collaborationMode == .plan)
        #expect(await eventually { !harness.interactor.configOpPending })
        #expect(harness.interactor.config.collaborationMode == nil)
        #expect(harness.events.contains { if case .notice = $0 { return true }; return false })
    }

    @Test func permissionModeSwitchAppliesOptimisticallyAndRollsBackToServerTruthOnError() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(permissionMode: .default))
        await harness.performer.script(
            "POST", "/api/sessions/sess-1/permission-mode",
            status: 409, json: #"{"error":"apply_failed","code":"apply_failed"}"#
        )

        harness.interactor.setPermissionMode(.acceptEdits)
        // Optimistic flip is visible synchronously in the detail cache.
        #expect(harness.store.detail(for: chatSessionID)?.permissionMode == .acceptEdits)

        // Rollback = reload server truth (served detail carries `default`).
        #expect(await eventually {
            harness.store.detail(for: chatSessionID)?.permissionMode == .default
        })
        #expect(await eventually {
            harness.events.contains { event in
                if case .notice = event { return true }
                return false
            }
        })
        let modeBodies = await harness.performer.bodies("POST", pathSuffix: "/permission-mode")
        #expect(modeBodies == [#"{"mode":"acceptEdits"}"#])
        let detailLoads = await harness.performer.count("GET", pathSuffix: "/api/sessions/sess-1")
        #expect(detailLoads >= 2)
    }

    @Test func modelAndEffortSwitchesRoutePerFlavor() async throws {
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(flavor: "claude", model: "sonnet", effort: nil)
        )

        harness.interactor.setModel("opus")
        #expect(harness.store.detail(for: chatSessionID)?.model == "opus")
        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/model") == 1
                && !harness.interactor.configOpPending
        })
        let modelBodies = await harness.performer.bodies("POST", pathSuffix: "/model")
        #expect(modelBodies == [#"{"model":"opus"}"#])

        harness.interactor.setEffort("high")
        #expect(harness.store.detail(for: chatSessionID)?.effort == "high")
        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/effort") == 1
        })
        let effortBodies = await harness.performer.bodies("POST", pathSuffix: "/effort")
        #expect(effortBodies == [#"{"effort":"high"}"#])
    }

    @Test func codexEffortRoutesToModelReasoningEffort() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(flavor: "codex"))

        harness.interactor.setEffort("medium")

        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/model-reasoning-effort") == 1
        })
        let bodies = await harness.performer.bodies("POST", pathSuffix: "/model-reasoning-effort")
        #expect(bodies == [#"{"modelReasoningEffort":"medium"}"#])
        #expect(harness.store.detail(for: chatSessionID)?.modelReasoningEffort == "medium")
    }

    @Test func codexModelOptionsLoadThroughTheSessionCatalogEndpoint() async throws {
        let harness = try await ChatInteractionHarness(
            detail: chatDetail(flavor: "codex", model: "gpt-5.3-codex")
        )
        await harness.performer.serve(
            "GET", "/api/sessions/sess-1/codex-models",
            json: """
            {"success":true,"models":[{"id":"gpt-5.3-codex","displayName":"GPT-5.3 Codex",\
            "isDefault":true,"supportedReasoningEfforts":["low","medium","high"]}]}
            """
        )

        harness.interactor.loadModelOptions()

        #expect(await eventually {
            harness.interactor.config.modelOptions?.isEmpty == false
        })
        let config = harness.interactor.config
        #expect(config.modelOptions?.count == 1)
        #expect(config.modelOptions?.first?.value == "gpt-5.3-codex")
        #expect(config.modelOptions?.first?.label == "GPT-5.3 Codex · default")
        #expect(config.effortOptions?.map(\.value) == [nil, "low", "medium", "high"])
    }

    // MARK: Codex plans (client actions, not permissions)

    private func planSession() -> Session {
        var detail = chatDetail(flavor: "codex", agentState: AgentState(codexPlanProposalId: "plan-1"))
        detail.metadata?.capabilities = SessionCapabilities(concurrentClients: true)
        detail.collaborationMode = .plan
        return detail
    }

    @Test func codexPlanActionsRequireCurrentSharedActiveCodexProposal() async throws {
        let harness = try await ChatInteractionHarness(detail: planSession(), activate: false)
        let interactor = harness.interactor
        #expect(interactor.codexPlanActions(planId: "plan-1").canAct)
        #expect(!interactor.codexPlanActions(planId: "historical").isVisible)
        #expect(!interactor.codexPlanActions(planId: "child-plan").isVisible)
        for modify: (inout Session) -> Void in [
            { $0.active = false },
            { $0.metadata?.flavor = "claude" },
            { $0.metadata?.capabilities = nil },
            { $0.agentState?.codexPlanProposalId = nil },
            { $0.agentState?.codexPlanProposalId = "newer-plan" },
        ] {
            var detail = planSession()
            modify(&detail)
            harness.store.updateDetailLocal(chatSessionID) { $0 = detail }
            #expect(!interactor.codexPlanActions(planId: "plan-1").isVisible)
            interactor.implementCodexPlan(planId: "plan-1")
            interactor.continueCodexPlan(planId: "plan-1")
        }
        #expect(interactor.composerFocusRequest == 0)
        #expect(await harness.performer.count("POST", pathSuffix: "/codex/plan/implement") == 0)
    }

    @Test func continuePlanningDismissesActionsAndPreservesDraftAndMode() async throws {
        let harness = try await ChatInteractionHarness(detail: planSession(), activate: false)
        harness.interactor.setComposerText("Please refine step two")
        harness.interactor.continueCodexPlan(planId: "plan-1")
        #expect(harness.interactor.composerFocusRequest == 1)
        #expect(harness.interactor.composerText == "Please refine step two")
        #expect(harness.store.detail(for: chatSessionID)?.collaborationMode == .plan)
        #expect(await harness.performer.exchanges.filter { $0.method == "POST" }.isEmpty)
        #expect(!harness.interactor.codexPlanActions(planId: "plan-1").isVisible)
        harness.interactor.continueCodexPlan(planId: "plan-1")
        harness.interactor.implementCodexPlan(planId: "plan-1")
        #expect(harness.interactor.composerFocusRequest == 1)
        harness.store.updateDetailLocal(chatSessionID) { $0 = planSession() }
        #expect(!harness.interactor.codexPlanActions(planId: "plan-1").isVisible)
        harness.store.updateDetailLocal(chatSessionID) {
            $0.agentState?.codexPlanProposalId = "plan-2"
        }
        #expect(harness.interactor.codexPlanActions(planId: "plan-2").canAct)
    }

    @Test func implementingPlanIsSingleFlightAndSurvivesWithdrawalAndStaleRefresh() async throws {
        let harness = try await ChatInteractionHarness(detail: planSession(), activate: false)
        let interactor = harness.interactor
        await harness.performer.gate("POST", pathSuffix: "/codex/plan/implement")
        interactor.setComposerText("Keep this draft")
        interactor.implementCodexPlan(planId: "plan-1")
        interactor.implementCodexPlan(planId: "plan-1")
        interactor.continueCodexPlan(planId: "plan-1")
        #expect(interactor.codexPlanActions(planId: "plan-1").pending)
        #expect(!interactor.codexPlanActions(planId: "plan-1").canAct)
        #expect(interactor.composerFocusRequest == 0)
        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/codex/plan/implement") == 1
        })
        harness.store.applySessionEvent(.sessionUpdated(namespace: nil, sessionId: chatSessionID, data: .patch(SessionPatch(
            agentState: VersionedValue(version: 2, value: AgentState())
        ))))
        #expect(!interactor.codexPlanActions(planId: "plan-1").available)
        #expect(interactor.codexPlanActions(planId: "plan-1").pending)
        await harness.performer.openGates()
        #expect(await eventually { !interactor.codexPlanActions(planId: "plan-1").pending })
        // The GET deliberately still serves the old id; acceptance must win.
        #expect(!interactor.codexPlanActions(planId: "plan-1").isVisible)
        interactor.implementCodexPlan(planId: "plan-1")
        #expect(await harness.performer.bodies("POST", pathSuffix: "/codex/plan/implement") == [#"{"planId":"plan-1"}"#])
        #expect(await harness.performer.exchanges.filter { $0.method == "POST" }.count == 1)
        #expect(await harness.performer.count("GET", pathSuffix: "/api/sessions/sess-1") == 2)
        #expect(interactor.composerText == "Keep this draft")
    }

    @Test(arguments: [(409, "stale_plan"), (409, "unavailable"), (500, "failed"), (503, "indeterminate")])
    func planFailureRemainsVisibleAfterWithdrawalWithoutAutomaticResubmission(status: Int, code: String) async throws {
        let harness = try await ChatInteractionHarness(detail: planSession(), activate: false)
        await harness.performer.script("POST", "/api/sessions/sess-1/codex/plan/implement", status: status,
                                       json: "{\"ok\":false,\"code\":\"\(code)\",\"error\":\"Plan was not confirmed\"}")
        var next = planSession()
        next.agentState?.codexPlanProposalId = nil
        try await harness.serveDetail(next)
        harness.interactor.implementCodexPlan(planId: "plan-1")
        #expect(await eventually { !harness.interactor.codexPlanActions(planId: "plan-1").pending })
        let state = harness.interactor.codexPlanActions(planId: "plan-1")
        #expect(state.error == "Plan was not confirmed")
        #expect(state.isVisible && !state.available && !state.canAct)
        #expect(await harness.performer.count("POST", pathSuffix: "/codex/plan/implement") == 1)
        #expect(await harness.performer.count("GET", pathSuffix: "/api/sessions/sess-1") == 2)
        #expect(harness.store.detail(for: chatSessionID)?.collaborationMode == .plan)
    }

    @Test func confirmedPlanFailureCanBeRetriedExplicitly() async throws {
        let harness = try await ChatInteractionHarness(detail: planSession(), activate: false)
        await harness.performer.script("POST", "/api/sessions/sess-1/codex/plan/implement", status: 500,
                                       json: #"{"ok":false,"code":"failed","error":"Try again"}"#)
        harness.interactor.implementCodexPlan(planId: "plan-1")
        #expect(await eventually { !harness.interactor.codexPlanActions(planId: "plan-1").pending })
        #expect(harness.interactor.codexPlanActions(planId: "plan-1").canAct)
        harness.interactor.implementCodexPlan(planId: "plan-1")
        #expect(harness.interactor.codexPlanActions(planId: "plan-1").error == nil)
        #expect(await eventually { !harness.interactor.codexPlanActions(planId: "plan-1").isVisible })
        #expect(await harness.performer.count("POST", pathSuffix: "/codex/plan/implement") == 2)
    }

    // MARK: Misc

    @Test func draftPersistsOnTypingAndRestoresOnOpen() async throws {
        let harness = try await ChatInteractionHarness(activate: false)
        harness.drafts.storage[chatSessionID] = "restored draft"
        harness.interactor.activate()

        #expect(await eventually { harness.interactor.composerText == "restored draft" })

        harness.interactor.setComposerText("newer draft")
        // Debounced persist (10 ms in this harness).
        #expect(await eventually { harness.drafts.storage[chatSessionID] == "newer draft" })
    }

    @Test func abortPostsConfirmFree() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))

        harness.interactor.abortSession()

        #expect(await eventually {
            await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-1/abort") == 1
        })
    }

    // MARK: Conversation history

    private func historyDetail(thinking: Bool = false, flavor: String = "claude") -> Session {
        var detail = chatDetail(flavor: flavor, thinking: thinking)
        detail.metadata?.capabilities = SessionCapabilities(
            conversationHistory: ConversationHistoryCapabilities(forkCurrent: true, forkAtMessage: true, rewindToMessage: true)
        )
        detail.metadata?.conversationHistoryPoints = ["l1": true]
        return detail
    }

    @Test func forkCurrentAndAtMessagePostAndOpenTheNewSession() async throws {
        let harness = try await ChatInteractionHarness(detail: historyDetail())
        #expect(harness.interactor.canForkCurrentConversation)
        await harness.performer.serve("POST", "/api/sessions/sess-1/fork", json: #"{"sessionId":"fork-1"}"#)

        harness.interactor.forkConversation()
        #expect(await eventually { harness.events.contains(.sessionSuperseded(sessionId: "fork-1")) })
        #expect(await eventually { !harness.interactor.historyActionPending })
        harness.interactor.forkConversation(fromMessageLocalId: "l1")
        #expect(await eventually {
            await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/fork") == ["{}", #"{"messageLocalId":"l1"}"#]
        })
    }

    @Test func messageActionsNeedANativePointAndAnIdleTurn() async throws {
        let idle = try await ChatInteractionHarness(detail: historyDetail())
        #expect(idle.interactor.historyActions(forMessageLocalId: "l1") == (true, true))
        #expect(idle.interactor.historyActions(forMessageLocalId: "l2") == (false, false))
        #expect(idle.interactor.historyActions(forMessageLocalId: nil) == (false, false))

        let running = try await ChatInteractionHarness(detail: historyDetail(thinking: true))
        #expect(running.interactor.historyActions(forMessageLocalId: "l1") == (false, false))
        let runningCodex = try await ChatInteractionHarness(detail: historyDetail(thinking: true, flavor: "codex"))
        #expect(runningCodex.interactor.historyActions(forMessageLocalId: "l1") == (true, false))
        #expect(!runningCodex.interactor.canForkCurrentConversation)
    }

    @Test func ambiguousRewindOffersAForkInstead() async throws {
        let harness = try await ChatInteractionHarness(detail: historyDetail())
        await harness.performer.script(
            "POST", "/api/sessions/sess-1/rewind",
            status: 409, json: #"{"error":"ambiguous","code":"ambiguous_native_boundary_fork_safe","hydrateFailed":false}"#
        )
        harness.interactor.rewindConversation(toMessageLocalId: "l1")
        #expect(await eventually { harness.interactor.rewindForkFallbackLocalId == "l1" })

        harness.interactor.dismissRewindForkFallback()
        await harness.performer.script("POST", "/api/sessions/sess-1/rewind", status: 409, json: #"{"error":"Session busy"}"#)
        harness.interactor.rewindConversation(toMessageLocalId: "l1")
        #expect(await eventually { harness.events.contains(.notice("Session busy")) })
        #expect(harness.interactor.rewindForkFallbackLocalId == nil)
        #expect(await harness.performer.bodies("POST", pathSuffix: "/rewind").first == #"{"messageLocalId":"l1"}"#)
    }

    // MARK: Scheduled send

    @Test func presetScheduleResolvesAtSendAndQueuesWithoutSteer() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))
        harness.interactor.setPendingSchedule(.delay(minutes: 30))
        harness.interactor.setComposerText("ship it")

        harness.interactor.sendMessage(as: .steer)

        #expect(await eventually {
            await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/messages") == [
                #"{"deliveryMode":"queue","localId":"local-1","scheduledAt":1801000,"text":"ship it"}"#,
            ]
        })
        #expect(harness.interactor.pendingSchedule == nil, "the schedule is consumed by the send")
        #expect(harness.interactor.composerText.isEmpty)
        #expect(await eventually { await harness.row(localId: "local-1")?.scheduledAt == 1_801_000 })
    }

    @Test func invalidSchedulesAndAttachmentsKeepTheDraft() async throws {
        let harness = try await ChatInteractionHarness()
        harness.interactor.setComposerText("later")

        harness.interactor.setPendingSchedule(.at(1_000 - 31_000))
        harness.interactor.sendMessage()
        #expect(harness.events.contains(.notice("Scheduled time must be in the future")))

        harness.interactor.setPendingSchedule(.at(1_000 + 8 * 24 * 60 * 60_000))
        harness.interactor.sendMessage()
        #expect(harness.events.contains(.notice("Scheduled sends can be at most 7 days ahead")))

        // Within the 30 s grace a minute-resolution pick still goes out.
        #expect(PendingSchedule.validate(1_000 - 29_000, now: 1_000) == nil)
        #expect(harness.interactor.composerText == "later")
        #expect(harness.interactor.pendingSchedule != nil)
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await harness.performer.count("POST", pathSuffix: "/api/sessions/sess-1/messages") == 0)
    }

    @Test func mentionsPersistAndSendFullReferencesWithoutChangingSurroundingDraft() async throws {
        let harness = try await ChatInteractionHarness()
        var peer = chatDetail(id: "peer-id")
        peer.hasConversationContent = true
        peer.metadata?.name = "Peer [context]"
        harness.store.applySessionEvent(.sessionUpdated(namespace: nil, sessionId: peer.id, data: .session(peer)))
        harness.interactor.setComposerText("Check @Peer, thanks")
        let selection = NSRange(location: "Check @Pe".utf16.count, length: 0)
        let hit = try #require(harness.interactor.mentionSuggestions(selection: selection).first)
        let caret = try #require(harness.interactor.selectMention(hit, selection: selection))
        let expected = "Check [Peer \\[context\\]](/sessions/peer-id) , thanks"
        #expect(harness.interactor.composerText == expected)
        #expect(caret.location == "Check [Peer \\[context\\]](/sessions/peer-id) ".utf16.count)
        #expect(await eventually { harness.drafts.storage[chatSessionID] == expected })
        harness.interactor.sendMessage()
        #expect(await eventually { !harness.interactor.isSending })
        let body = try #require(await harness.performer.bodies("POST", pathSuffix: "/messages").last)
        let request = try HapiJSON.decoder.decode(SendMessageRequest.self, from: Data(body.utf8))
        #expect(request.text == expected)
        #expect(harness.interactor.composerText.isEmpty)
    }

    @Test func mentionFilesUseTheCurrentSessionAPIAndSupplementLiveSessionMatches() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(flavor: "codex"))
        await harness.performer.serve("GET", "/api/sessions/sess-1/files",
            json: #"{"success":true,"files":[{"fileName":"file.swift","filePath":"src","fullPath":"src/file.swift","fileType":"file"}]}"#)
        var peer = chatDetail(id: "file-peer")
        peer.hasConversationContent = true
        peer.metadata?.name = "file session"
        harness.store.applySessionEvent(.sessionUpdated(namespace: nil, sessionId: peer.id, data: .session(peer)))
        harness.interactor.setComposerText("Review @file")
        let caret = NSRange(location: "Review @file".utf16.count, length: 0)
        #expect(harness.interactor.mentionSuggestions(selection: caret).map(\.id) == ["session:file-peer"])
        await harness.interactor.mentionFiles.load(.init(query: "file", flavor: "codex"))
        let hits = harness.interactor.mentionSuggestions(selection: caret)
        #expect(hits.map(\.id) == ["session:file-peer", "file:src/file.swift"])
        #expect(hits.last?.text == "@\"src/file.swift\"")
        harness.interactor.setComposerText("@different")
        #expect(harness.interactor.mentionSuggestions(selection: .init(location: 10, length: 0)).isEmpty)
        harness.interactor.setComposerText("@file")
        harness.interactor.setComposerDestination(.scratchlist)
        #expect(harness.interactor.mentionSuggestions(selection: .init(location: 5, length: 0)).isEmpty)
    }

    // MARK: Slash commands

    @Test func openSlashMenuDropsCommandsFromPreviousHermesChild() async throws {
        var detail = chatDetail(flavor: "hermes")
        detail.metadata?.hermesCatalogRevision = "first"
        detail.metadata?.slashCommands = ["old-only"]
        let harness = try await ChatInteractionHarness(detail: detail)
        await harness.performer.serve(
            "GET", "/api/sessions/sess-1/slash-commands",
            json: #"{"success":true,"commands":[{"name":"old-only","description":"Old","source":"builtin"}]}"#
        )
        harness.interactor.setComposerText("/")
        #expect(await eventually { harness.interactor.slashSuggestions.first?.description == "Old" })
        harness.store.updateDetailLocal(chatSessionID) {
            $0.metadata?.hermesCatalogRevision = "replacement"
            $0.metadata?.slashCommands = []
        }
        #expect(harness.interactor.slashSuggestions.isEmpty)
        await harness.performer.serve(
            "GET", "/api/sessions/sess-1/slash-commands",
            json: #"{"success":true,"commands":[{"name":"help","source":"builtin"}]}"#
        )
        harness.interactor.setComposerText("")
        harness.interactor.setComposerText("/")
        #expect(await eventually { harness.interactor.slashSuggestions.map(\.name) == ["help"] })
    }

    @Test func slashSuggestionsLoadOnceWhenEnteringSlashMode() async throws {
        var detail = chatDetail()
        detail.metadata?.slashCommands = ["deploy"]
        let harness = try await ChatInteractionHarness(detail: detail)
        await harness.performer.serve(
            "GET", "/api/sessions/sess-1/slash-commands",
            json: #"{"success":true,"commands":[{"name":"compact","description":"Summarize","source":"builtin"}]}"#
        )

        harness.interactor.setComposerText("/")
        #expect(harness.interactor.slashSuggestions.map(\.name).first == "deploy")
        #expect(await eventually { harness.interactor.slashSuggestions.map(\.name) == ["deploy", "compact"] })
        harness.interactor.setComposerText("/co")
        harness.interactor.setComposerText("/com")
        #expect(harness.interactor.slashSuggestions.map(\.name) == ["compact"])

        harness.interactor.selectSlashCommand(SlashCommand(name: "compact", source: "builtin"))
        #expect(harness.interactor.composerText == "/compact ")
        #expect(harness.interactor.slashSuggestions.isEmpty, "arguments close the menu")
        harness.interactor.setComposerText("")
        harness.interactor.setComposerText("/")
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await harness.performer.count("GET", pathSuffix: "/slash-commands") == 1)
    }

    // MARK: Discovered agent catalogs

    @Test func grokLoadsModelsAndEffortsAndReloadsEffortsAfterAModelSwitch() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(flavor: "grok", model: "grok-4"))
        await harness.performer.serve(
            "GET", "/api/sessions/sess-1/grok-models",
            json: #"{"success":true,"availableModels":[{"modelId":"grok-4","name":"Grok 4"},{"modelId":"grok-mini"}]}"#
        )
        await harness.performer.serve(
            "GET", "/api/sessions/sess-1/grok-reasoning-effort-options",
            json: #"{"success":true,"options":[{"value":"high","name":"High"}]}"#
        )

        harness.interactor.loadModelOptions()

        #expect(await eventually { harness.interactor.config.modelOptions?.count == 3 })
        #expect(harness.interactor.config.modelOptions?.first == CatalogOption(value: nil, label: "Default"))
        #expect(await eventually { harness.interactor.config.effortOptions?.map(\.value) == [nil, "high"] })

        harness.interactor.setModel("grok-mini")
        #expect(await eventually {
            await harness.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/model") == [#"{"model":"grok-mini"}"#]
        })
        #expect(await eventually {
            await harness.performer.count("GET", pathSuffix: "/grok-reasoning-effort-options") == 2
        })
    }

    @Test func discoveredCatalogsSkipInactiveAndTerminalControlledSessions() async throws {
        let inactive = try await ChatInteractionHarness(detail: chatDetail(flavor: "kimi", active: false))
        inactive.interactor.loadModelOptions()
        var controlled = chatDetail(flavor: "copilot", agentState: AgentState(controlledByUser: true))
        controlled.metadata?.capabilities = nil
        let terminal = try await ChatInteractionHarness(detail: controlled)
        terminal.interactor.loadModelOptions()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await inactive.performer.count("GET", pathSuffix: "/kimi-models") == 0)
        #expect(await terminal.performer.count("GET", pathSuffix: "/copilot-models") == 0)
        #expect(inactive.interactor.config.modelOptions == nil)
    }

    @Test func agyReadsTheMachineCatalogAndPiSwitchesWithAProviderReference() async throws {
        var agyDetail = chatDetail(flavor: "agy")
        agyDetail.metadata?.machineId = "mach-1"
        let agy = try await ChatInteractionHarness(detail: agyDetail)
        await agy.performer.serve(
            "GET", "/api/machines/mach-1/agy-models",
            json: #"{"success":true,"availableModels":[{"modelId":"gemini-3.7-flash-high"}]}"#
        )
        agy.interactor.loadModelOptions()
        #expect(await eventually { agy.interactor.config.modelOptions?.map(\.value) == ["gemini-3.7-flash-high"] })

        let pi = try await ChatInteractionHarness(detail: chatDetail(flavor: "pi", model: "m"))
        await pi.performer.serve(
            "GET", "/api/sessions/sess-1/pi-models",
            json: #"{"success":true,"availableModels":[{"modelId":"m","provider":"a"},{"modelId":"n","provider":"b"}]}"#
        )
        pi.interactor.loadModelOptions()
        #expect(await eventually { pi.interactor.config.model == "a/m" })
        pi.interactor.setModel("b/n")
        #expect(await eventually {
            await pi.performer.bodies("POST", pathSuffix: "/api/sessions/sess-1/model")
                == [#"{"model":{"modelId":"n","provider":"b"}}"#]
        })
        #expect(pi.store.detail(for: chatSessionID)?.metadata?.piSelectedModel == PiModelReference(provider: "b", modelId: "n"))
    }

    // MARK: Session lifecycle

    @Test func renameTrimsAndPatchesTheNameAndAFailureEmitsANotice() async throws {
        let harness = try await ChatInteractionHarness()

        harness.interactor.renameSession("  ")
        harness.interactor.renameSession("  Release prep  ")

        #expect(await eventually {
            await harness.performer.bodies("PATCH", pathSuffix: "/api/sessions/sess-1") == [#"{"name":"Release prep"}"#]
        })
        #expect(harness.store.detail(for: chatSessionID)?.metadata?.name == "Release prep")

        await harness.performer.script("PATCH", "/api/sessions/sess-1", status: 500, json: #"{"error":"boom"}"#)
        harness.interactor.renameSession("Other")
        #expect(await eventually { harness.events.contains(.notice("Failed to rename session")) })
    }

    @Test func translateInputPatchesTheToggleOptimisticallyAndSurfacesTheHubError() async throws {
        let harness = try await ChatInteractionHarness()
        #expect(!harness.interactor.translateInputEnabled)

        harness.interactor.setTranslateInput(true)
        #expect(await eventually {
            await harness.performer.bodies("PATCH", pathSuffix: "/api/sessions/sess-1") == [#"{"translateInput":true}"#]
        })
        #expect(harness.interactor.translateInputEnabled)
        #expect(harness.store.detail(for: chatSessionID)?.metadata?.translateInput == true)

        await harness.performer.script(
            "PATCH", "/api/sessions/sess-1",
            status: 400, json: #"{"error":"Input translation is not configured on this hub"}"#
        )
        harness.interactor.setTranslateInput(false)
        #expect(await eventually {
            harness.events.contains(.notice("Input translation is not configured on this hub"))
        })
    }

    @Test func translateInputFollowsTheHubDefaultUntilTheSessionChooses() async throws {
        let harness = try await ChatInteractionHarness()
        #expect(harness.store.detail(for: chatSessionID)?.metadata?.translateInput == nil)
        harness.interactor.translateInputByDefault = true
        #expect(harness.interactor.translateInputEnabled)

        harness.interactor.setTranslateInput(false)
        #expect(await eventually {
            await harness.performer.bodies("PATCH", pathSuffix: "/api/sessions/sess-1") == [#"{"translateInput":false}"#]
        })
        #expect(!harness.interactor.translateInputEnabled)
    }

    @Test func deleteConflictReportsArchiveFirstAndSuccessFiresTheRemoval() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(active: false))
        var removals: [String] = []
        harness.store.onSessionRemoved = { removals.append($0) }

        await harness.performer.script(
            "DELETE", "/api/sessions/sess-1",
            status: 409, json: #"{"error":"Cannot delete active session. Archive it first."}"#
        )
        harness.interactor.deleteSession()
        #expect(await eventually {
            harness.events.contains(.notice("Active sessions can't be deleted — archive first"))
        })
        #expect(await eventually { !harness.interactor.sessionOpPending })
        #expect(removals.isEmpty)
        #expect(harness.store.detail(for: chatSessionID) != nil, "a failed delete restores the detail")

        await harness.performer.script("DELETE", "/api/sessions/sess-1", json: #"{"ok":true}"#)
        harness.interactor.deleteSession()
        #expect(await eventually { removals == [chatSessionID] })
    }

    @Test func reopenWithASupersedingIdMovesTheDraftAndRenavigates() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(active: false))
        await harness.performer.serve(
            "POST", "/api/sessions/sess-1/reopen",
            json: #"{"ok":true,"sessionId":"sess-2","resumed":true}"#
        )
        harness.interactor.setComposerText("unsent words")

        harness.interactor.reopenSession()

        #expect(await eventually { harness.events.contains(.sessionSuperseded(sessionId: "sess-2")) })
        #expect(harness.drafts.storage["sess-2"] == "unsent words")
        #expect(harness.drafts.storage[chatSessionID] == nil)
        #expect(!harness.interactor.sessionOpPending)
    }

    @Test func reopenInPlaceMarksTheSessionActiveWithoutRenavigating() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(active: false))
        await harness.performer.serve(
            "POST", "/api/sessions/sess-1/reopen",
            json: #"{"ok":true,"sessionId":"sess-1","resumed":true}"#
        )

        harness.interactor.reopenSession()

        #expect(await eventually { harness.store.detail(for: chatSessionID)?.active == true })
        #expect(await eventually { !harness.interactor.sessionOpPending })
        #expect(!harness.events.contains { event in
            if case .sessionSuperseded = event { return true }
            return false
        })
    }

    @Test func reopenMissingMetadataSurfacesTheHubMessage() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(active: false))
        await harness.performer.serve(
            "POST", "/api/sessions/sess-1/reopen",
            status: 422, json: #"{"error":"Session metadata is incomplete","missing":["path","machineId"]}"#
        )

        harness.interactor.reopenSession()

        #expect(await eventually {
            harness.events.contains(.notice("Session metadata is incomplete (missing: path, machineId)"))
        })
    }

    @Test func failedSendDoesNotClobberMessageAlreadyConsumedBySSE() async throws {
        let harness = try await ChatInteractionHarness(detail: chatDetail(thinking: true))
        await harness.performer.script("POST", "/api/sessions/sess-1/messages", status: 504, json: #"{"error":"Gateway timeout"}"#)
        await harness.performer.gate("POST", pathSuffix: "/api/sessions/sess-1/messages")

        harness.interactor.setComposerText("hello")
        harness.interactor.sendMessage()
        #expect(await eventually { await harness.row(localId: "local-1")?.status == .sending })

        // SSE echoes and consumes the message before the HTTP request times out with 504.
        await harness.window().ingestSSEMessages([
            WindowMessage(wire: queuedServerRow(id: "srv-1", localId: "local-1", text: "hello"))
        ])
        await harness.window().markConsumed(localIds: ["local-1"], invokedAt: 999)
        await harness.performer.openGates()

        #expect(await eventually { !harness.interactor.composer.isSending })
        let row = try #require(await harness.row(localId: "local-1"))
        #expect(row.id == "srv-1")
        #expect(row.status == .sent)
        #expect(row.invokedAt == .number(999))
    }
}
