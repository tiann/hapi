#if canImport(CryptoKit)
import Foundation
@testable import HapiClient
import Testing

struct CloudflareManagedOAuthTests {
    private let origin = URL(string: "https://hub.test")!
    private let callback = "run.hapi.app:/oauth/callback"
    private let issuer = "https://team.cloudflareaccess.com"

    @Test func pairingKeepsRotatedCandidateAcrossARejectedHAPITokenAndRetry() async throws {
        let suite = "OAuthPairing-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = InMemoryCredentialStore()
        let http = RecordingPerformer()
        let oauthHTTP = RecordingPerformer()
        let service = HubPairingService(registry: HubRegistry(defaults: defaults), credentialStore: store, performer: http)
        let grant = CloudflareOAuthGrant(
            id: UUID(), hub: origin, tokenEndpoint: URL(string: issuer + "/cdn-cgi/access/oauth/token")!,
            clientID: "native", accessToken: "oauth:stale", refreshToken: "initial", expiresAt: .distantPast
        )
        let candidate = try #require(CloudflareAccess(hubURL: origin, grant: grant,
                                                       oauthClient: CloudflareManagedOAuth(performer: oauthHTTP)))
        await oauthHTTP.enqueue(json: #"{"access_token":"oauth:rotated","refresh_token":"rotated","token_type":"bearer","expires_in":900}"#)
        let health = #"{"status":"ok","protocolVersion":1}"#
        await http.enqueue(json: health)
        await http.enqueue(status: 401, json: #"{"error":"Invalid access token"}"#)
        await #expect(throws: PairingFailure.invalidAccessToken) {
            try await service.pair(rawHubUrl: origin.absoluteString, accessToken: "wrong", cloudflareOAuth: candidate)
        }
        #expect(try store.credentials(forHub: origin.absoluteString) == nil)
        await http.enqueue(json: health)
        await http.enqueue(json: authResponseJSON(token: makeJWT(exp: Int(Date.now.timeIntervalSince1970) + 3600)))
        await http.enqueue(json: #"{"sessions":[]}"#)
        _ = try await service.pair(rawHubUrl: origin.absoluteString, accessToken: "correct", cloudflareOAuth: candidate)

        let record = try #require(try store.credentials(forHub: origin.absoluteString))
        #expect(record.cloudflareOAuth?.refreshToken == "rotated")
        #expect(record.cloudflareAccessToken == nil)
        let fresh = AuthManager(baseURL: origin, credentialStore: store, performer: http)
        let request = try await fresh.cloudflareAccess?.authorizeCurrent(URLRequest(url: origin))
        #expect(request?.value(forHTTPHeaderField: "CF-Access-Token") == "oauth:rotated")
        #expect(await oauthHTTP.requests.count == 1)
        let requests = await http.requests
        #expect(requests.count == 5)
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "CF-Access-Token") == "oauth:rotated" })
    }

    @Test(arguments: [false, true])
    func authenticatesUsingPKCEAndRefreshesTheSavedGrant(explicitRenewal: Bool) async throws {
        let http = RecordingPerformer()
        await http.enqueue(json: """
        {"resource":"https://hub.test","authorization_servers":["\(issuer)"]}
        """)
        await http.enqueue(json: """
        {"issuer":"\(issuer)",
         "authorization_endpoint":"\(issuer)/cdn-cgi/access/oauth/authorization",
         "registration_endpoint":"\(issuer)/cdn-cgi/access/oauth/registration",
         "token_endpoint":"\(issuer)/cdn-cgi/access/oauth/token",
         "token_endpoint_auth_methods_supported":["none"],
         "code_challenge_methods_supported":["S256"],
         "grant_types_supported":["authorization_code","refresh_token"]}
        """)
        await http.enqueue(status: 201, json: """
        {"client_id":"native-client","redirect_uris":["\(callback)"],"token_endpoint_auth_method":"none"}
        """)
        let oauth = CloudflareManagedOAuth(performer: http)
        let attempt = try await oauth.prepare(hubURL: origin, redirectURI: callback)
        let query = try #require(URLComponents(url: attempt.authorizationURL, resolvingAgainstBaseURL: false)?.queryItems)
        let state = try #require(query.first(where: { $0.name == "state" })?.value)
        #expect(query.contains(URLQueryItem(name: "code_challenge_method", value: "S256")))
        #expect(query.contains(URLQueryItem(name: "resource", value: origin.absoluteString)))
        await #expect(throws: CloudflareManagedOAuth.Failure.callback) {
            try await oauth.complete(attempt, callback: URL(string: callback + "?code=code&state=incorrect")!)
        }
        #expect(await http.requests.count == 3)
        await http.enqueue(json: #"{"access_token":"oauth:app-1","refresh_token":"refresh+one","token_type":"bearer","expires_in":900}"#)
        let first = try await oauth.complete(attempt, callback: URL(string: callback + "?code=code&state=" + state)!)
        let codeRequest = try #require(await http.requests.dropFirst(3).first)
        let codeBody = String(decoding: try #require(codeRequest.httpBody), as: UTF8.self)
        #expect(codeBody.contains("code_verifier="))

        var record = HubCredentials(hubUrl: origin.absoluteString, accessToken: "hapi-token")
        record.cloudflareOAuth = first
        let store = InMemoryCredentialStore()
        try store.store(record)
        let clock = first.expiresAt.addingTimeInterval(explicitRenewal ? -120 : 1)
        let manager = CloudflareOAuthSession(grant: first, store: store, client: oauth, now: { clock })
        let notificationManager = CloudflareOAuthSession(grant: first, store: store, client: oauth, now: { clock })
        await http.enqueue(json: #"{"access_token":"oauth:app-2","refresh_token":"refresh-two","token_type":"bearer","expires_in":900}"#)
        async let notificationRefresh = notificationManager.renew()
        let refreshed = explicitRenewal ? try await manager.renew() : try await manager.current()
        let notificationGrant = try await notificationRefresh
        #expect(notificationGrant == refreshed)
        #expect(refreshed.id == first.id)
        #expect(refreshed.refreshToken == "refresh-two")
        #expect(try store.credentials(forHub: origin.absoluteString)?.cloudflareOAuth == refreshed)
        let renewal = try #require(await http.requests.last)
        #expect(await http.requests.count == 5)
        #expect(renewal.url?.host == "team.cloudflareaccess.com")
        let form = String(decoding: try #require(renewal.httpBody), as: UTF8.self)
        #expect(form.contains("grant_type=refresh_token"))
        #expect(form.contains("refresh_token=refresh%2Bone"))
        var hubRequest = URLRequest(url: origin.appendingPathComponent("api/sessions"))
        hubRequest.setValue("Bearer hapi-origin-jwt", forHTTPHeaderField: "Authorization")
        let protected = refreshed.authorize(hubRequest)
        #expect(protected.value(forHTTPHeaderField: "Authorization") == "Bearer hapi-origin-jwt")
        #expect(protected.value(forHTTPHeaderField: "CF-Access-Token") == "oauth:app-2")
        #expect(CloudflareAccess.redirectedRequest(from: protected, to: URLRequest(url: URL(string: issuer)!)) == nil)
    }

    @Test func renewsAnExpiredGrantSavedByAnotherManager() async throws {
        let http = RecordingPerformer()
        let clock = ManualClock()
        let now: @Sendable () -> Date = { testNow.addingTimeInterval(Double(clock.nowMs()) / 1_000) }
        let grant = CloudflareOAuthGrant(
            id: UUID(), hub: origin, tokenEndpoint: URL(string: issuer + "/cdn-cgi/access/oauth/token")!,
            clientID: "native", accessToken: "oauth:first", refreshToken: "first", expiresAt: now().addingTimeInterval(20)
        )
        let store = InMemoryCredentialStore()
        var record = HubCredentials(hubUrl: origin.absoluteString, accessToken: "hapi-token")
        record.cloudflareOAuth = grant
        try store.store(record)
        let client = CloudflareManagedOAuth(performer: http, now: now)
        let live = CloudflareOAuthSession(grant: grant, store: store, client: client, now: now)
        let notifications = CloudflareOAuthSession(grant: grant, store: store, client: client, now: now)

        await http.enqueue(json: #"{"access_token":"oauth:second","refresh_token":"second","token_type":"bearer","expires_in":60}"#)
        _ = try await notifications.renew()
        clock.advance(byMs: 61_000)
        await http.enqueue(json: #"{"access_token":"oauth:third","refresh_token":"third","token_type":"bearer","expires_in":60}"#)
        let refreshed = try await live.current()

        #expect(refreshed.accessToken == "oauth:third")
        #expect(try store.credentials(forHub: origin.absoluteString)?.cloudflareOAuth == refreshed)
        let requests = await http.requests
        #expect(requests.count == 2)
        let body = try #require(requests.last?.httpBody)
        #expect(String(decoding: body, as: UTF8.self).contains("refresh_token=second"))
    }

    private func makeNearExpirySession(transport: RecordingPerformer, clock: ManualClock)
        -> (grant: CloudflareOAuthGrant, session: CloudflareOAuthSession) {
        let now: @Sendable () -> Date = { testNow.addingTimeInterval(Double(clock.nowMs()) / 1_000) }
        let grant = CloudflareOAuthGrant(
            id: UUID(), hub: origin, tokenEndpoint: URL(string: issuer + "/cdn-cgi/access/oauth/token")!,
            clientID: "native", accessToken: "oauth:current", refreshToken: "refresh", expiresAt: now().addingTimeInterval(20)
        )
        let client = CloudflareManagedOAuth(performer: transport, now: now)
        return (grant, CloudflareOAuthSession(grant: grant, store: nil, client: client, now: now))
    }

    @Test(arguments: [429, 503])
    func temporaryEarlyRenewalFailureUsesTheTokenOnlyUntilExpiry(status: Int) async throws {
        let http = RecordingPerformer()
        let clock = ManualClock()
        let (grant, session) = makeNearExpirySession(transport: http, clock: clock)
        await http.enqueue(status: status)
        #expect(try await session.current() == grant)
        #expect(try await session.current() == grant)
        #expect(await http.requests.count == 1)

        clock.advance(byMs: 5_000)
        await http.enqueue(status: status) { clock.advance(byMs: 15_000) }
        await #expect(throws: URLError(.resourceUnavailable)) { try await session.current() }
        #expect(await http.requests.count == 2)
    }

    @Test func offlineEarlyRenewalUsesTheStillValidToken() async throws {
        let http = RecordingPerformer()
        let (grant, session) = makeNearExpirySession(transport: http, clock: ManualClock())
        await http.setError(URLError(.notConnectedToInternet))
        #expect(try await session.current() == grant)
    }

    @Test func explicitRefreshFailureAndGrantRejectionStillSurface() async throws {
        let http = RecordingPerformer()
        let clock = ManualClock()
        let (_, session) = makeNearExpirySession(transport: http, clock: clock)
        await http.enqueue(status: 503)
        await #expect(throws: URLError(.resourceUnavailable)) { try await session.renew() }
        clock.advance(byMs: 5_000)
        await http.enqueue(status: 400, json: #"{"error":"invalid_grant"}"#)
        await #expect(throws: CloudflareAccessError.signInRequired) { try await session.current() }
    }

    @Test func aRejectedGrantIsNotSentAgain() async throws {
        let http = RecordingPerformer()
        let (_, session) = makeNearExpirySession(transport: http, clock: ManualClock())
        await http.enqueue(status: 400, json: #"{"error":"invalid_grant"}"#)
        await #expect(throws: CloudflareAccessError.signInRequired) { try await session.current() }
        // Stream retries while Reconnect is shown reuse the verdict.
        await #expect(throws: CloudflareAccessError.signInRequired) { try await session.current() }
        await #expect(throws: CloudflareAccessError.signInRequired) { try await session.renew() }
        #expect(await http.requests.count == 1)
    }

    @Test func aHAPITokenExchangeThatRenewsTheGrantSavesBoth() async throws {
        let http = RecordingPerformer()
        let oauthHTTP = RecordingPerformer()
        let store = InMemoryCredentialStore()
        // Both credentials expired, for example overnight.
        let grant = makeGrant(accessToken: "oauth:expired", expiresAt: Date.now.addingTimeInterval(-60))
        var record = HubCredentials(hubUrl: origin.absoluteString, credential: .accessToken("hapi-token"))
        record.cloudflareOAuth = grant
        try store.store(record)
        let access = try #require(CloudflareAccess(hubURL: origin, grant: grant, credentialStore: store,
                                                   oauthClient: CloudflareManagedOAuth(performer: oauthHTTP)))
        let auth = AuthManager(baseURL: origin, credentialStore: store, performer: http, cloudflareAccess: access)
        await oauthHTTP.enqueue(json: #"{"access_token":"oauth:renewed","refresh_token":"rotated","token_type":"bearer","expires_in":900}"#)
        let jwt = makeJWT(exp: Int(Date.now.timeIntervalSince1970) + 3600)
        await http.enqueue(json: authResponseJSON(token: jwt))

        #expect(try await auth.validToken() == jwt)

        let saved = try #require(try store.credentials(forHub: origin.absoluteString))
        #expect(saved.jwt == jwt)
        #expect(saved.cloudflareOAuth?.accessToken == "oauth:renewed")
        #expect(saved.cloudflareOAuth?.refreshToken == "rotated")
    }

    private func pairedRecord(grant: CloudflareOAuthGrant) -> HubCredentials {
        var record = HubCredentials(hubUrl: origin.absoluteString, credential: .accessToken("hapi-token"),
                                    jwt: makeJWT(exp: Int(Date.now.timeIntervalSince1970) + 3600))
        record.cloudflareOAuth = grant
        return record
    }

    private func makeGrant(accessToken: String, expiresAt: Date) -> CloudflareOAuthGrant {
        CloudflareOAuthGrant(
            id: UUID(), hub: origin, tokenEndpoint: URL(string: issuer + "/cdn-cgi/access/oauth/token")!,
            clientID: "native", accessToken: accessToken, refreshToken: "refresh", expiresAt: expiresAt
        )
    }

    enum Renewal: CaseIterable {
        case none, sameManager, anotherManager
    }

    @MainActor
    @Test(arguments: Renewal.allCases)
    func accessDenialRetriesOnlyWhenRenewalReplacedTheToken(renewal: Renewal) async throws {
        let http = RecordingPerformer()
        let oauthHTTP = RecordingPerformer()
        let store = InMemoryCredentialStore()
        let grant = makeGrant(accessToken: "oauth:old", expiresAt: .distantFuture)
        try store.store(pairedRecord(grant: grant))
        let oauth = CloudflareManagedOAuth(performer: oauthHTTP)
        let access = try #require(CloudflareAccess(hubURL: origin, grant: grant, credentialStore: store, oauthClient: oauth))
        // Push registration renews through its own manager for the same hub.
        let pushManager = CloudflareOAuthSession(grant: grant, store: store, client: oauth)
        let auth = AuthManager(baseURL: origin, credentialStore: store, performer: http, cloudflareAccess: access)
        let client = APIClient(baseURL: origin, authManager: auth, performer: http)
        var prompts = 0
        client.onCloudflareSignInRequired = { prompts += 1 }
        await oauthHTTP.enqueue(json: #"{"access_token":"oauth:new","token_type":"bearer","expires_in":900}"#)
        // Another request renews the grant while this one is being refused.
        await http.enqueue(status: 401, headers: [
            "WWW-Authenticate": #"Bearer resource_metadata="https://hub.test/.well-known/oauth-protected-resource""#
        ]) {
            switch renewal {
            case .none: break
            case .sameManager: _ = try? await access.renewManagedOAuth()
            case .anotherManager: _ = try? await pushManager.renew()
            }
        }
        await http.enqueue(json: #"{"sessions":[]}"#)

        var error: (any Error)?
        do { _ = try await client.listSessions() } catch let thrown { error = thrown }
        let sent = await http.requests.map { $0.value(forHTTPHeaderField: "CF-Access-Token") }
        if renewal != .none {
            #expect(error == nil)
            #expect(sent == ["oauth:old", "oauth:new"])
            #expect(prompts == 0)
        } else {
            #expect(error as? CloudflareAccessError == .signInRequired)
            #expect(sent == ["oauth:old"])
            #expect(prompts == 1)
        }
    }

    @MainActor
    @Test func refusalOfATokenThatExpiredOnTheWayRenewsBeforePrompting() async throws {
        let http = RecordingPerformer()
        let oauthHTTP = RecordingPerformer()
        let store = InMemoryCredentialStore()
        let clock = ManualClock()
        let now: @Sendable () -> Date = { testNow.addingTimeInterval(Double(clock.nowMs()) / 1_000) }
        let grant = makeGrant(accessToken: "oauth:expiring", expiresAt: now().addingTimeInterval(40))
        try store.store(pairedRecord(grant: grant))
        let access = try #require(CloudflareAccess(hubURL: origin, grant: grant, credentialStore: store,
                                                   oauthClient: CloudflareManagedOAuth(performer: oauthHTTP, now: now), now: now))
        let auth = AuthManager(baseURL: origin, credentialStore: store, performer: http, cloudflareAccess: access)
        let client = APIClient(baseURL: origin, authManager: auth, performer: http)
        var prompts = 0
        client.onCloudflareSignInRequired = { prompts += 1 }
        await oauthHTTP.enqueue(json: #"{"access_token":"oauth:renewed","refresh_token":"rotated","token_type":"bearer","expires_in":900}"#)
        // The token was still valid when sent but expired before Access checked it.
        await http.enqueue(status: 401, headers: [
            "WWW-Authenticate": #"Bearer resource_metadata="https://hub.test/.well-known/oauth-protected-resource""#
        ]) { clock.advance(byMs: 15_000) }
        await http.enqueue(json: #"{"sessions":[]}"#)

        _ = try await client.listSessions()

        let sent = await http.requests.map { $0.value(forHTTPHeaderField: "CF-Access-Token") }
        #expect(sent == ["oauth:expiring", "oauth:renewed"])
        #expect(await oauthHTTP.requests.count == 1)
        #expect(prompts == 0)
    }

    @Test func probesTheSessionAPIForManagedOAuth() async throws {
        let http = RecordingPerformer()
        let oauth = CloudflareManagedOAuth(performer: http)
        await http.enqueue(status: 401, headers: [
            "WWW-Authenticate": "Bearer realm=OAuth, resource_metadata=https://hub.test/.well-known/oauth-protected-resource"
        ])
        #expect(try await oauth.isEnabled(for: origin))
        await http.enqueue(status: 302, headers: ["Location": issuer + "/cdn-cgi/access/login/hub.test"])
        #expect(try await oauth.isEnabled(for: origin) == false)
        await http.enqueue(status: 401, headers: ["WWW-Authenticate": #"Bearer realm="HAPI""#])
        #expect(try await oauth.isEnabled(for: origin) == false)
        let requests = await http.requests
        #expect(requests.count == 3)
        #expect(requests.allSatisfy { request in
            request.url?.path == "/api/sessions" &&
                request.value(forHTTPHeaderField: "Authorization") == nil &&
                request.value(forHTTPHeaderField: "CF-Access-Token") == nil
        })
    }

    @Test func recognizesOAuthDiscoveryChallengeSeparatelyFromHub401() {
        let oauth = HTTPURLResponse(url: origin, statusCode: 401, httpVersion: nil,
                                    headerFields: ["WWW-Authenticate": "Bearer resource_metadata=\"https://hub.test/.well-known/oauth-protected-resource\""])!
        let hub = HTTPURLResponse(url: origin, statusCode: 401, httpVersion: nil, headerFields: nil)!
        #expect(CloudflareAccess.isSignInResponse(oauth))
        #expect(!CloudflareAccess.isSignInResponse(hub))
    }
}
#endif
