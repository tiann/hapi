import Darwin
import HapiClient
import HapiProtocol
import Observation
import SwiftUI
import UIKit
import XCTest
@testable import Hapi
@testable import HapiUI

/// Runs on a real iPad or iPhone Duo simulator, using the production split
/// shell and list.
/// No pairing, saved credentials or live hub: HTTP is faked, SSE uses closed
/// loopback. Synthetic detail pages exercise native nested navigation; the
/// chat test renders the real ChatView/composer/anchored transcript.
@MainActor
final class SessionSplitPresentationTests: XCTestCase {
    private enum Page: Hashable { case files }

    @Observable fileprivate final class Probe {
        var instances: [String: UUID] = [:]
        /// The detail column's size class; ChatView keys folded-Duo chrome on it.
        var detailSizeClass: UserInterfaceSizeClass?
    }

    /// SwiftUI accessibility elements need not be UIViews. Use native probes
    /// for app-hosted presence assertions rather than treating AX IDs as views.
    private struct Presence: UIViewRepresentable {
        let id: String
        func makeUIView(context: Context) -> UIView {
            let view = UIView()
            view.accessibilityIdentifier = id
            return view
        }
        func updateUIView(_ view: UIView, context: Context) { view.accessibilityIdentifier = id }
    }

    private struct DetailProbe: View {
        let sessionId: String
        let probe: Probe
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
        @State private var instance = UUID()
        @State private var draft = ""

        var body: some View {
            Form {
                Text(verbatim: sessionId).accessibilityIdentifier("detail-\(sessionId)")
                TextField("Draft", text: $draft)
                NavigationLink("Files", value: Page.files)
            }
            .navigationTitle(Text(verbatim: sessionId))
            .overlay { Presence(id: "detail-\(sessionId)").frame(width: 1, height: 1).allowsHitTesting(false) }
            .navigationDestination(for: Page.self) { _ in
                Text("Files")
                    .overlay { Presence(id: "detail-files").frame(width: 1, height: 1).allowsHitTesting(false) }
            }
            .onAppear { probe.instances[sessionId] = instance }
            .onChange(of: horizontalSizeClass, initial: true) { _, sizeClass in
                probe.detailSizeClass = sizeClass
            }
        }
    }

    private struct Harness: View {
        let navigation: SessionNavigationState
        let list: SessionListModel
        let probe: Probe

        var body: some View {
            SessionSplitView(navigation: navigation, onNewSession: { navigation.open("created") }) {
                SessionListView(model: list, selection: Binding(
                    get: { navigation.selectedSessionId },
                    set: { if let id = $0 { navigation.open(id) } }
                ), onOpenSession: navigation.open)
                .navigationTitle("Sessions")
                .overlay { Presence(id: "home.sessions").frame(width: 1, height: 1).allowsHitTesting(false) }
            } detail: { id in
                DetailProbe(sessionId: id, probe: probe)
            }
            .hapiTypography()
            .hapiTheme(.light)
        }
    }

    func testWideSelectionSurvivesFilteringAndNestedNavigationAcrossCollapse() async throws {
        try await requireSplitDevice()
        let navigation = SessionNavigationState()
        let probe = Probe()
        let sessions = HomeFilterTestSessions([
            HomeFilterTestData.summary("a", machine: "mac"),
            HomeFilterTestData.summary("b", machine: "debian"),
        ])
        let list = HomeFilterTestData.model(sessions: sessions)
        let (window, host) = try makeWindow(Harness(navigation: navigation, list: list, probe: probe),
                                          width: wide.width, height: wide.height)
        defer { releaseTestWindow(window) }
        try await settle { list.hasRefreshedOnce }
        XCTAssertTrue(probe.instances.isEmpty, "An empty detail must not start/mark a chat read")
        let split = try XCTUnwrap(findController(UISplitViewController.self, in: host))
        XCTAssertFalse(split.isCollapsed)

        navigation.open("a")
        try await settle { probe.instances["a"] != nil }
        let identity = try XCTUnwrap(probe.instances["a"])
        XCTAssertEqual(probe.detailSizeClass, .regular, "A side-by-side detail must not get folded-screen chrome")
        let primaryView = try XCTUnwrap(split.viewController(for: .primary)?.view)
        let sidebar = try XCTUnwrap(self.findCollection(in: primaryView))
        let primaryFrame = primaryView.convert(primaryView.bounds, to: window)
        let sidebarFrame = sidebar.convert(sidebar.bounds, to: window)
        // NavigationSplitView treats the requested column width as a preferred
        // range. The balanced iPad style may expand it beyond the 360pt request
        // on a wide window, so assert the actual responsive invariant instead
        // of coupling the test to one UIKit measurement or OS release.
        XCTAssertEqual(sidebarFrame.width, primaryFrame.width, accuracy: 1)
        XCTAssertGreaterThanOrEqual(primaryFrame.width, 280)
        XCTAssertLessThanOrEqual(primaryFrame.width, window.bounds.width / 2)

        list.selectMachine("debian")
        try await settle { list.rows.map(\.id) == ["b"] }
        XCTAssertEqual(navigation.selectedSessionId, "a")
        navigation.detailPath.append(Page.files)
        try await settle { self.findView("detail-files", in: window) != nil }
#if !targetEnvironment(macCatalyst)
        resize(window, host: host, width: 390, height: 844, compact: true)
        try await settle { split.isCollapsed }
        XCTAssertEqual(probe.detailSizeClass, .compact)
        XCTAssertEqual(navigation.selectedSessionId, "a")
        XCTAssertEqual(navigation.detailPath.count, 1)
        XCTAssertNotNil(findView("detail-files", in: window))
#endif

        resize(window, host: host, width: wide.width, height: wide.height, compact: false)
        try await settle { !split.isCollapsed }
        navigation.detailPath.removeLast()
        try await settle { self.findView("detail-a", in: window) != nil }
        XCTAssertEqual(probe.instances["a"], identity)
        XCTAssertEqual(list.activeMachineFilter, "debian")
        // Neither filtering nor geometry should refresh the sidebar again.
        XCTAssertEqual(sessions.refreshCount, 1)
    }

    func testCompactProgrammaticOpenAndBackAfterAFilePush() async throws {
#if targetEnvironment(macCatalyst)
        throw XCTSkip("Mac Catalyst does not expose the compact collapsed split covered by this test")
#else
        try await requireSplitDevice()
        let navigation = SessionNavigationState()
        let probe = Probe()
        let list = HomeFilterTestData.model(sessions: HomeFilterTestSessions([
            HomeFilterTestData.summary("a", machine: nil), HomeFilterTestData.summary("b", machine: nil),
        ]))
        let (window, host) = try makeWindow(Harness(navigation: navigation, list: list, probe: probe),
                                          width: 390, height: 844, compact: true)
        defer { releaseTestWindow(window) }
        let split = try XCTUnwrap(findController(UISplitViewController.self, in: host))
        try await settle { split.isCollapsed }
        // A notification/new session need not have a matching sidebar row.
        navigation.open("not-in-list")
        try await settle { self.findView("detail-not-in-list", in: window) != nil }
        navigation.detailPath.append(Page.files)
        try await settle { self.findView("detail-files", in: window) != nil }
        navigation.detailPath.removeLast()
        try await settle { self.findView("detail-not-in-list", in: window) != nil }
        try nativeBack(in: host)
        try await settle { self.findView("home.sessions", in: window) != nil }
        try await finishTransition(in: split, before: "opening b")
        navigation.open("b")
        try await settle { self.findView("detail-b", in: window) != nil }
        try await finishTransition(in: split, before: "removing b")
        XCTAssertEqual(navigation.selectedSessionId, "b")
        XCTAssertTrue(navigation.detailPath.isEmpty)
        navigation.remove("b")
        let failuresBeforeSidebar = testRun?.failureCount ?? 0
        try await settle { self.findView("home.sessions", in: window) != nil }
        if (testRun?.failureCount ?? 0) > failuresBeforeSidebar {
            recordCompactNavigationState(navigation, split: split, window: window)
        }
        XCTAssertNil(navigation.selectedSessionId)
#endif
    }

    private struct ChatHarness: View {
        let navigation: SessionNavigationState
        let list: SessionListModel
        let hub: HubSession
        let model: ChatModel

        var body: some View {
            SessionSplitView(navigation: navigation, onNewSession: {}) {
                SessionListView(model: list, selection: Binding(
                    get: { navigation.selectedSessionId },
                    set: { if let id = $0 { navigation.open(id) } }
                ), onOpenSession: navigation.open)
                .navigationTitle("Sessions")
            } detail: { _ in
                ChatView(session: hub, model: model)
            }
            .hapiTypography()
            .hapiTheme(.light)
        }
    }

    func testRootRoutesNotificationsRemovalsAndHubSwitches() async throws {
        try await requireSplitDevice()
        let suite = "ipad-root-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let registry = HubRegistry(defaults: defaults)
        let credentials = InMemoryCredentialStore()
        let payload = Data(#"{"uid":1,"exp":4102444800,"ns":"test"}"#.utf8).base64EncodedString()
        for url in ["http://127.0.0.1:1", "http://127.0.0.1:2"] {
            registry.register(url)
            try credentials.store(HubCredentials(hubUrl: url, accessToken: "test", jwt: "e30.\(payload).test"))
        }
        let model = AppModel(registry: registry, credentialStore: credentials, performer: SplitTestHTTP())
        let firstHub = try XCTUnwrap(model.session)
        let (window, host) = try makeWindow(RootView().environment(model), width: current.size.width,
                                            height: current.size.height, compact: current.compact)
        defer {
            releaseTestWindow(window)
            model.session?.shutdown()
            firstHub.shutdown()
        }
        try await settle { firstHub.sessionStore.sessions.count == 2 }
        XCTAssertNil(firstHub.openChatSessionId)
        XCTAssertNotNil(findController(UISplitViewController.self, in: host), "Home must use the split shell")
        XCTAssertNil(findController(TranscriptCollectionController<TranscriptRow>.self, in: host))
        model.pendingOpenSessionId = "a"
        try await settle { firstHub.openChatSessionId == "a" && self.findController(TranscriptCollectionController<TranscriptRow>.self, in: host) != nil }
        XCTAssertNil(model.pendingOpenSessionId)
        try capture(window, name: "ipad-home")
        try await finishTabletTransition(in: host, before: "changing appearance")
        host.overrideUserInterfaceStyle = .dark
        try await settle { host.traitCollection.userInterfaceStyle == .dark }
        try capture(window, name: "ipad-home-dark")

        firstHub.sessionStore.applySessionEvent(.sessionRemoved(namespace: nil, sessionId: "b"))
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(firstHub.openChatSessionId, "a")
        try await finishTabletTransition(in: host, before: "removing the selected session")
        firstHub.sessionStore.applySessionEvent(.sessionRemoved(namespace: nil, sessionId: "a"))
        try await settle { firstHub.openChatSessionId == nil }
        XCTAssertNil(findController(TranscriptCollectionController<TranscriptRow>.self, in: host))

        try await finishTabletTransition(in: host, before: "switching hub")
        model.switchHub(to: "http://127.0.0.1:2")
        let secondHub = try XCTUnwrap(model.session)
        try await settle { secondHub.sessionStore.sessions.count == 2 }
        XCTAssertNil(secondHub.openChatSessionId)
        model.pendingOpenSessionId = "b"
        try await settle { secondHub.openChatSessionId == "b" }
        XCTAssertNil(firstHub.openChatSessionId)
    }

    func testSigningInToCloudflareAgainRebuildsTheHubSession() async throws {
        let suite = "cloudflare-root-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let registry = HubRegistry(defaults: defaults)
        let credentials = InMemoryCredentialStore()
        let hub = "https://127.0.0.1:1"
        let original = "header.payload.original"
        let renewed = "header.payload.renewed"
        registry.register(hub)
        try credentials.store(HubCredentials(hubUrl: hub, credential: .accessToken("hapi-token"),
                                             jwt: SplitTestHTTP.hubJWT, cloudflareAccessToken: original))
        let http = SplitTestHTTP(firstListResponse: { 302 })
        let model = AppModel(registry: registry, credentialStore: credentials, performer: http)
        let firstHub = try XCTUnwrap(model.session)
        let (window, _) = try makeWindow(RootView().environment(model), width: 390, height: 844, compact: true)
        defer { window.isHidden = true; model.session?.shutdown() }
        try await settle { firstHub.cloudflareSignInRequired }
        let initialTokens = await http.sessionListTokens
        XCTAssertTrue(initialTokens.contains(original))
        XCTAssertFalse(initialTokens.contains(renewed))

        try await model.applyCloudflareSignIn(for: firstHub, credential: .applicationToken(renewed))

        // Like pairing again, the hub's session starts over with the new credential.
        try await settle { model.session.map { $0 !== firstHub } == true }
        let renewedHub = try XCTUnwrap(model.session)
        XCTAssertEqual(renewedHub.hubUrl, hub)
        XCTAssertFalse(renewedHub.cloudflareSignInRequired)
        let stored = try XCTUnwrap(credentials.credentials(forHub: hub))
        XCTAssertEqual(stored.credential, .accessToken("hapi-token"))
        XCTAssertEqual(stored.jwt, SplitTestHTTP.hubJWT)
        XCTAssertEqual(stored.cloudflareAccessToken, renewed)
        try await settle { await http.sessionListTokens.last == renewed && renewedHub.sessionStore.sessions.count == 2 }
        // Access was checked without the HAPI token before the credential was saved.
        let probes = await http.sessionListRequests.filter { $0.value(forHTTPHeaderField: "Authorization") == nil }
        XCTAssertEqual(probes.map { $0.value(forHTTPHeaderField: "CF-Access-Token") }, [renewed])

        // Re-pairing the same URL also replaces the visible hub session.
        let repairedToken = "header.payload.repaired"
        try await model.pair(hubUrl: hub, accessToken: "other-hapi-token", cloudflareAccessToken: repairedToken)
        try await settle { await http.sessionListTokens.last == repairedToken }
        let repairedHub = try XCTUnwrap(model.session)
        XCTAssertFalse(repairedHub === renewedHub)
        XCTAssertEqual(repairedHub.sessionStore.sessions.count, 2)
    }

    func testLiveRESTSignInRedirectShowsReconnectWithoutAnSSEFailure() async throws {
        try await assertLiveRESTSignInShowsReconnect(status: 302)
    }

    func testLiveRESTAccessBlockShowsReconnectBeforeTokenExpiry() async throws {
        try await assertLiveRESTSignInShowsReconnect(status: 403)
    }

    private func assertLiveRESTSignInShowsReconnect(status: Int) async throws {
        let expiry = Int(Date().timeIntervalSince1970) + 3600
        let payload = Data(#"{"exp":\#(expiry)}"#.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let accessToken = "e30.\(payload).signature"
        let credentials = HubCredentials(hubUrl: "https://127.0.0.1:9", credential: .accessToken("hapi-token"),
                                         jwt: SplitTestHTTP.hubJWT, cloudflareAccessToken: accessToken)
        let http = SplitTestHTTP(firstListResponse: { status })
        let (model, _, hub) = try makeCloudflarePairing(credentials, performer: http)
        defer { model.session?.shutdown() }
        let expiryDate = try XCTUnwrap(hub.authManager.cloudflareAccess?.expiresAt)
        XCTAssertGreaterThan(expiryDate, Date())
        XCTAssertFalse(hub.cloudflareSignInRequired)
        do {
            try await hub.sessionStore.refresh()
            XCTFail("Expected the gateway to require sign-in")
        } catch CloudflareAccessError.signInRequired {
            XCTAssertTrue(hub.cloudflareSignInRequired)
        }
        let tokens = await http.sessionListTokens
        XCTAssertEqual(tokens, [accessToken])

        try await model.applyCloudflareSignIn(for: hub, credential: .applicationToken("header.payload.renewed"))
        try await settle { model.session.map { $0 !== hub } == true }
        let renewed = try XCTUnwrap(model.session)
        XCTAssertFalse(renewed.cloudflareSignInRequired)
        try await renewed.sessionStore.refresh()
    }

    func testACredentialThatAccessRefusesKeepsThePairing() async throws {
        let rejected = "header.payload.rejected"
        let previous = HubCredentials(hubUrl: "https://127.0.0.1:7",
                                      credential: .passkeySession("existing-pairing"), jwt: SplitTestHTTP.hubJWT,
                                      cloudflareAccessToken: "header.payload.original")
        let http = SplitTestHTTP(blockedAccessToken: rejected)
        let (model, store, original) = try makeCloudflarePairing(previous, performer: http)
        defer { model.session?.shutdown() }

        let flow = CloudflareBrowserFlow()
        let checked = expectation(description: "The pasted token was checked against the paired hub")
        flow.submitManualToken(" \n\(rejected) \n") { credential in
            defer { checked.fulfill() }
            try await model.applyCloudflareSignIn(for: original, credential: credential)
        }
        await fulfillment(of: [checked], timeout: 2)

        XCTAssertEqual(flow.error, CloudflareSignInFailure.verification.localizedDescription)
        XCTAssertTrue(model.session === original)
        XCTAssertEqual(try store.credentials(forHub: previous.hubUrl), previous)
        let requests = await http.sessionListRequests
        XCTAssertEqual(requests.count, 1)
        let exchanges = await http.authExchanges
        XCTAssertTrue(exchanges.isEmpty)
        let probe = try XCTUnwrap(requests.first)
        XCTAssertEqual(probe.url?.path, "/api/sessions")
        XCTAssertEqual(probe.value(forHTTPHeaderField: "CF-Access-Token"), rejected)
        XCTAssertNil(probe.value(forHTTPHeaderField: "Authorization"))
    }

    func testARevokedHAPITokenAfterCloudflareSignInOffersPairingAgain() async throws {
        // No cached HAPI token: the rebuilt session exchanges the stored one.
        let previous = HubCredentials(hubUrl: "https://127.0.0.1:39", credential: .accessToken("rotated-away"),
                                      cloudflareAccessToken: "header.payload.expired")
        let http = SplitTestHTTP(rejectsHAPICredential: true)
        let (model, store, original) = try makeCloudflarePairing(previous, performer: http)
        defer { model.session?.shutdown() }
        original.requestCloudflareSignIn()

        try await model.applyCloudflareSignIn(for: original, credential: .applicationToken("header.payload.renewed"))
        try await settle { model.session.map { $0 !== original } == true }
        model.session?.enterForeground()

        // Access accepts the new token and the hub rejects the HAPI token,
        // which ends the pairing the way it does without Cloudflare.
        try await settle { model.session == nil }
        XCTAssertEqual(model.authFailureNotice, previous.hubUrl)
        XCTAssertNil(try store.credentials(forHub: previous.hubUrl))
        let exchanges = await http.authExchanges
        XCTAssertEqual(exchanges.map { $0.value(forHTTPHeaderField: "CF-Access-Token") }, ["header.payload.renewed"])
    }

    private func makeCloudflarePairing(
        _ credentials: HubCredentials,
        performer: SplitTestHTTP
    ) throws -> (AppModel, InMemoryCredentialStore, HubSession) {
        let suite = "cloudflare-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let registry = HubRegistry(defaults: defaults)
        registry.register(credentials.hubUrl)
        let store = InMemoryCredentialStore()
        try store.store(credentials)
        let model = AppModel(registry: registry, credentialStore: store, performer: performer)
        return (model, store, try XCTUnwrap(model.session))
    }

    func testRealChatResizePreservesTranscriptDraftAttachmentsAndSingleSurface() async throws {
        try await requireSplitDevice()
        let credentials = InMemoryCredentialStore()
        let payload = Data(#"{"uid":1,"exp":4102444800,"ns":"test"}"#.utf8).base64EncodedString()
        try credentials.store(HubCredentials(hubUrl: "http://127.0.0.1:1", accessToken: "test", jwt: "e30.\(payload).test"))
        let http = SplitTestHTTP()
        let hub = try XCTUnwrap(HubSession(hubUrl: "http://127.0.0.1:1/ipad-chat-\(UUID())",
                                         credentialStore: credentials, performer: http))
        let model = ChatModel(session: hub, sessionId: "a")
        let navigation = SessionNavigationState()
        navigation.open("a")
        let sessions = HomeFilterTestSessions([
            HomeFilterTestData.summary("a", machine: "mac"), HomeFilterTestData.summary("b", machine: "debian"),
        ])
        let list = HomeFilterTestData.model(sessions: sessions)
        let (window, host) = try makeWindow(ChatHarness(navigation: navigation, list: list, hub: hub, model: model),
                                          width: wide.width, height: wide.height)
        defer {
            releaseTestWindow(window)
            model.stop()
            hub.shutdown()
        }
        try await settle { !model.isInitialLoading && !model.blocks.isEmpty && !model.isSyncingTail }
        let transcript = try XCTUnwrap(findController(TranscriptCollectionController<TranscriptRow>.self, in: host))
        let collection = try XCTUnwrap(findCollection(in: transcript.view))
        model.interactor.setComposerText("检查 iPad 分栏与窗口缩放；这段草稿不能丢失。")
        model.interactor.attachments.add(PreparedAttachment(filename: "layout.txt", mimeType: "text/plain", bytes: Data("iPad".utf8)))
        try await settle { model.interactor.attachments.items.first?.status == .ready }
        let attachment = try XCTUnwrap(model.interactor.attachments.items.first)
        let requests = await http.messageRequests
        try capture(window, name: "ipad-wide")

        collection.delegate?.scrollViewWillBeginDragging?(collection)
        collection.scrollToItem(at: IndexPath(item: 20, section: 0), at: .top, animated: false)
        try await settle { !model.followsTail }
        let cell = try XCTUnwrap(collection.cellForItem(at: IndexPath(item: 20, section: 0)))
        let anchorID = cell.accessibilityIdentifier
        let anchorY = cell.frame.minY - collection.contentOffset.y

        for (width, height, compact) in [(820.0, 1180.0, false), (600, 900, false), (390, 844, true), (1194, 834, false)] {
            resize(window, host: host, width: width, height: height, compact: compact)
            try await settle { self.findController(TranscriptCollectionController<TranscriptRow>.self, in: host) != nil }
            XCTAssertTrue(findController(TranscriptCollectionController<TranscriptRow>.self, in: host) === transcript)
            let restored = try XCTUnwrap(collection.visibleCells.first { $0.accessibilityIdentifier == anchorID })
            XCTAssertEqual(restored.frame.minY - collection.contentOffset.y, anchorY, accuracy: 2)
            XCTAssertEqual(model.interactor.composerText, "检查 iPad 分栏与窗口缩放；这段草稿不能丢失。")
            XCTAssertEqual(model.interactor.attachments.items.first?.id, attachment.id)
            XCTAssertEqual(model.visibleSurfaces, ["chat"])
            XCTAssertEqual(hub.openChatSessionId, "a")
            let rowWidth = try XCTUnwrap(collection.layoutAttributesForItem(at: IndexPath(item: 20, section: 0))).size.width
            XCTAssertLessThanOrEqual(rowWidth, 720)
            if compact { try capture(window, name: "ipad-compact") }
            try await finishTabletTransition(in: host, before: "the next window change")
        }
        navigation.columnVisibility = .detailOnly
#if targetEnvironment(macCatalyst)
        // NavigationSplitView column visibility is platform-dependent. Mac
        // Catalyst may keep the split presentation while the window chrome
        // owns the sidebar transition, so keep the expanded-width invariant
        // in the iPad simulator run and verify the binding/identity here.
        try await settle { navigation.columnVisibility == .detailOnly }
#else
        try await settle { collection.bounds.width > 1000 }
        XCTAssertGreaterThan(collection.bounds.width, 1000)
#endif
        navigation.columnVisibility = .all
#if targetEnvironment(macCatalyst)
        try await settle { navigation.columnVisibility == .all }
#else
        try await settle { collection.bounds.width < 1000 }
        XCTAssertLessThan(collection.bounds.width, 1000)
#endif
        XCTAssertTrue(findController(TranscriptCollectionController<TranscriptRow>.self, in: host) === transcript)
        let finalRequests = await http.messageRequests
        XCTAssertEqual(finalRequests, requests, "Geometry must not cold-start the chat's message window")
        XCTAssertEqual(sessions.refreshCount, 1)

        // A genuinely hidden chat must stop claiming visibility/marking read,
        // unlike a detail that only moved during a window resize.
        resize(window, host: host, width: 390, height: 844, compact: true)
        try await settle { self.findController(UISplitViewController.self, in: host)?.isCollapsed == true }
        try nativeBack(in: host)
        try await settle { model.visibleSurfaces.isEmpty && hub.openChatSessionId == nil }
        try await finishTabletTransition(in: host, before: "reopening the chat")
        navigation.open("a")
        try await settle { model.visibleSurfaces == ["chat"] && hub.openChatSessionId == "a" }
        XCTAssertEqual(model.interactor.attachments.items.first?.id, attachment.id)
    }

    /// Landscape iPad Air, or the unfolded iPhone Duo inner screen. The test
    /// simulator may boot folded (466×678pt, compact), so this is not read
    /// from the current screen.
    private var wide: CGSize {
        isSplitIdiom
            ? CGSize(width: 1194, height: 834)
            : CGSize(width: 951, height: 669)
    }

    /// iPad keeps its fixed wide window; a foldable uses its current screen and
    /// size class so captures match the folded or unfolded device.
    private var current: (size: CGSize, compact: Bool) {
        guard !isSplitIdiom,
              let scene = hostScene
        else { return (wide, false) }
        return (scene.screen.bounds.size, scene.traitCollection.horizontalSizeClass == .compact)
    }

    /// The visible scene; an unfolded Duo also connects one for its outer display.
    private var hostScene: UIWindowScene? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    }

    /// iPad and Mac (Catalyst) windows always use the split.
    private var isSplitIdiom: Bool {
        [.pad, .mac].contains(UIDevice.current.userInterfaceIdiom)
    }

    /// iPad, Mac, or a foldable iPhone once its hinge has been reported.
    private func requireSplitDevice() async throws {
#if targetEnvironment(simulator)
        if UIDevice.current.userInterfaceIdiom == .pad {
            try await waitForTabletHeadroom()
        }
#endif
        if isSplitIdiom || FoldableDevice.shared.hasHinge { return }
        let (window, _) = try makeWindow(HingeProbe(), width: 390, height: 844)
        defer { window.isHidden = true }
        for _ in 0..<50 where !FoldableDevice.shared.hasHinge {
            try await Task.sleep(for: .milliseconds(20))
        }
        try XCTSkipIf(!FoldableDevice.shared.hasHinge,
                      "Run with HAPI_TEST_DEVICE_TYPE=iPad-Air-11-inch-M2 or iPhone-Duo")
    }

#if targetEnvironment(simulator)
    // First boot can leave the simulator's renderer competing with UIKit for memory.
    // Only defer the initial window, never an assertion. If the host signal isn't
    // available, or pressure persists, run the same test under its original deadline.
    private func waitForTabletHeadroom() async throws {
        func pressure() -> Int32? {
            var level: Int32 = 0
            var size = MemoryLayout.size(ofValue: level)
            guard sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &size, nil, 0) == 0 else {
                return nil
            }
            return level
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        var current = pressure()
        while let level = current, (level == 2 || level == 4), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(250))
            current = pressure()
        }
    }
#endif

    private func releaseTestWindow(_ window: UIWindow) {
#if targetEnvironment(simulator)
        if UIDevice.current.userInterfaceIdiom == .pad {
            window.endEditing(true)
            window.isHidden = true
            window.rootViewController = nil
            window.windowScene = nil
            CATransaction.flush()
            return
        }
#endif
        window.isHidden = true
    }

    private func makeWindow<V: View>(_ view: V, width: CGFloat, height: CGFloat, compact: Bool = false) throws -> (UIWindow, UIHostingController<V>) {
        let scene = try XCTUnwrap(hostScene)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: view)
        window.rootViewController = host
        resize(window, host: host, width: width, height: height, compact: compact)
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        return (window, host)
    }

    private func resize(_ window: UIWindow, host: UIViewController, width: CGFloat, height: CGFloat, compact: Bool) {
        host.traitOverrides.horizontalSizeClass = compact ? .compact : .regular
        window.frame = CGRect(x: 0, y: 0, width: width, height: height)
        window.layoutIfNeeded()
        host.view.layoutIfNeeded()
    }

    private func settle(_ condition: @MainActor () async -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        for _ in 0..<150 {
            try await Task.sleep(for: .milliseconds(20))
            if await condition() {
                try await Task.sleep(for: .milliseconds(350))
                return
            }
        }
        XCTFail("iPad navigation/layout did not settle", file: file, line: line)
    }

    private func findView(_ id: String, in view: UIView) -> UIView? {
        guard !view.isHidden else { return nil }
        if view.accessibilityIdentifier == id { return view }
        return view.subviews.firstMatchResult { self.findView(id, in: $0) }
    }

    private func findCollection(in view: UIView) -> UICollectionView? {
        if let result = view as? UICollectionView { return result }
        return view.subviews.firstMatchResult { self.findCollection(in: $0) }
    }

    private func findController<T: UIViewController>(_ type: T.Type, in controller: UIViewController) -> T? {
        if let result = controller as? T { return result }
        return controller.children.firstMatchResult { self.findController(type, in: $0) }
    }

    private func finishTabletTransition(
        in host: UIViewController, before action: String, file: StaticString = #filePath, line: UInt = #line
    ) async throws {
#if targetEnvironment(simulator)
        guard UIDevice.current.userInterfaceIdiom == .pad else { return }
        try await finishTransition(in: host, before: action, file: file, line: line)
#endif
    }

    // The incoming marker can be in the window while UIKit is still pushing
    // or popping that column. Only wait if the original settle ended mid-transition.
    private func finishTransition(
        in container: UIViewController, before action: String, file: StaticString = #filePath, line: UInt = #line
    ) async throws {
        func transitioning(_ controller: UIViewController) -> Bool {
            guard controller.viewIfLoaded?.window != nil else { return false }
            return controller.transitionCoordinator != nil || controller.children.contains { transitioning($0) }
        }
        guard transitioning(container) else { return }
        print("Split navigation transition still active before \(action)")
        try await settle({ !transitioning(container) }, file: file, line: line)
    }

    private func recordCompactNavigationState(
        _ navigation: SessionNavigationState, split: UISplitViewController, window: UIWindow
    ) {
        func controllers(_ controller: UIViewController, depth: Int = 0) -> [String] {
            let view = controller.viewIfLoaded
            let summary = "\(type(of: controller)) attached=\(view?.window === window) hidden=\(view?.isHidden.description ?? "nil") frame=\(String(describing: view?.frame))"
            return [String(repeating: " ", count: depth) + summary]
                + controller.children.flatMap { controllers($0, depth: depth + 1) }
        }
        func identifiers(_ view: UIView) -> [String] {
            let current = view.accessibilityIdentifier.map { ["\($0) hidden=\(view.isHidden) alpha=\(view.alpha) frame=\(view.frame)"] } ?? []
            return current + view.subviews.flatMap(identifiers)
        }
        let state = "selection=\(String(describing: navigation.selectedSessionId)) path=\(navigation.detailPath.count) compact=\(navigation.preferredCompactColumn) visibility=\(navigation.columnVisibility) collapsed=\(split.isCollapsed) displayMode=\(split.displayMode) key=\(window.isKeyWindow)"
        let report = ([state] + controllers(split) + identifiers(window)).joined(separator: "\n")
        print("Compact navigation failure state:\n\(report)")
        let attachment = XCTAttachment(string: report)
        attachment.name = "compact-navigation-after-removal"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func nativeBack(in controller: UIViewController) throws {
        func navigations(_ parent: UIViewController) -> [UINavigationController] {
            ((parent as? UINavigationController).map { [$0] } ?? [])
                + parent.children.flatMap(navigations)
        }
        let navigation = try XCTUnwrap(navigations(controller).last {
            $0.view.window != nil && $0.viewControllers.count > 1
        })
        XCTAssertNotNil(navigation.popViewController(animated: true))
    }

    private func capture(_ window: UIWindow, name: String) throws {
        guard let path = ProcessInfo.processInfo.environment["HAPI_IPAD_CAPTURE"] else { return }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent("\(name).png"))
    }
}

private actor SplitTestHTTP: HTTPPerforming {
    static let hubJWT = "e30.\(Data(#"{"uid":1,"exp":4102444800,"ns":"test"}"#.utf8).base64EncodedString()).test"
    private(set) var messageRequests = 0
    private(set) var requests: [URLRequest] = []
    private var authenticatedListRequests = 0
    private let firstListResponse: (@Sendable () async -> Int)?
    private let blockedAccessToken: String?
    private let rejectsHAPICredential: Bool

    var sessionListRequests: [URLRequest] {
        requests.filter { $0.url?.lastPathComponent == "sessions" }
    }

    var authExchanges: [URLRequest] {
        requests.filter { $0.url?.lastPathComponent == "auth" }
    }

    /// Cloudflare tokens of the list requests the hub session made.
    var sessionListTokens: [String] {
        sessionListRequests.filter { $0.cachePolicy == .useProtocolCachePolicy }
            .compactMap { $0.value(forHTTPHeaderField: "CF-Access-Token") }
    }

    init(blockedAccessToken: String? = nil, rejectsHAPICredential: Bool = false,
         firstListResponse: (@Sendable () async -> Int)? = nil) {
        self.blockedAccessToken = blockedAccessToken
        self.rejectsHAPICredential = rejectsHAPICredential
        self.firstListResponse = firstListResponse
    }

    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        requests.append(request)
        let accessToken = request.value(forHTTPHeaderField: "CF-Access-Token")
        var status = 200
        let data: Data
        if let blockedAccessToken, accessToken == blockedAccessToken {
            // Access refuses the credential before the request reaches the hub.
            status = 403
            data = Data("<html>Access denied</html>".utf8)
        } else {
            switch url.lastPathComponent {
            case "health":
                data = Data(#"{"status":"ok","protocolVersion":1}"#.utf8)
            case "auth" where rejectsHAPICredential:
                // The operator rotated the HAPI access token.
                status = 401
                data = Data(#"{"error":"Invalid access token"}"#.utf8)
            case "auth":
                data = Data(#"{"token":"\#(Self.hubJWT)","user":{"id":1}}"#.utf8)
            case "messages":
                messageRequests += 1
                let rows = (1...80).map { index in
                    DecryptedMessage(id: "message-\(index)", seq: index,
                        content: ["role": "agent", "content": ["type": "codex", "data": [
                            "type": "message", "message": .string("布局检查 \(index) · iPad workspace\n\n" + String(repeating: "Keep the conversation readable while resizing the window. ", count: 3))
                        ]]], createdAt: index * 1000, invokedAt: index * 1000)
                }
                data = try JSONEncoder().encode(MessagesResponse(messages: rows, page: MessagesPage(
                    direction: .latest, limit: 200, epoch: 1, reset: false,
                    nextBeforeSeq: 1, nextBeforeAt: 1000, snapshotHeadSeq: 80, snapshotHeadAt: 80000, hasMore: false
                )))
            case "a", "b":
                data = try JSONEncoder().encode(["session": sample(url.lastPathComponent)])
            case "sessions" where request.value(forHTTPHeaderField: "Authorization") == nil:
                // HAPI rejects a request without its token (`hub/src/web/middleware/auth.ts`).
                status = 401
                data = Data(#"{"error":"Missing authorization token"}"#.utf8)
            case "sessions":
                authenticatedListRequests += 1
                if authenticatedListRequests == 1, let firstListResponse {
                    status = await firstListResponse()
                    data = status == 403 ? Data("<html>Access denied</html>".utf8) : Data()
                } else {
                    data = try JSONEncoder().encode(["sessions": ["a", "b"].map { SummaryPatching.toSessionSummary(sample($0)) }])
                }
            case "machines":
                data = Data(#"{"machines":[]}"#.utf8)
            case "upload":
                data = Data(#"{"success":true,"path":"/tmp/layout.txt"}"#.utf8)
            case "delete":
                data = Data(#"{"success":true}"#.utf8)
            default:
                status = 404
                data = Data(#"{"error":"unused test endpoint"}"#.utf8)
            }
        }
        var headers: [String: String]?
        if status == 302 {
            headers = ["Location": "https://example.cloudflareaccess.com/cdn-cgi/access/login/test"]
        } else if status == 403 {
            headers = ["CF-Ray": "test"]
        }
        return (data, try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: headers)))
    }

    private func sample(_ id: String) -> Session {
        Session(id: id, namespace: "test", seq: 1, createdAt: 0, updatedAt: Int(Date.now.timeIntervalSince1970 * 1000),
            active: true, activeAt: 80000,
            metadata: SessionMetadata(path: "/workspace/hapi", host: "Mac", name: id == "a" ? "iPad 布局适配" : "Review navigation tests",
                                      machineId: id == "a" ? "mac" : "debian", flavor: "codex"),
            metadataVersion: 1, agentStateVersion: 1, thinking: false, thinkingAt: 0)
    }
}
