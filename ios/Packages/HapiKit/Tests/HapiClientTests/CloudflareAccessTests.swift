import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import HapiClient

struct CloudflareAccessTests {
    @Test(arguments: [false, true])
    func listRefreshDistinguishesCloudflareBlocksFromHubDenials(isHubDenial: Bool) async throws {
        let harness = try makeHarness(jwt: freshJWT(), cloudflareAccessToken: "header.payload.signature")
        let body = isHubDenial ? #"{"error":"Session access denied"}"# : "<html>Access denied</html>"
        await harness.performer.enqueue(status: 403, json: body, headers: ["CF-Ray": "test"])

        let error = await capturedError { try await harness.client.listSessions() }
        if isHubDenial {
            #expect((error as? APIError)?.status == 403)
        } else {
            #expect(error is CloudflareAccessError)
        }
    }

    enum HubAnswer: CaseIterable {
        case hub, accessBlock, edgeChallenge, rateLimit
    }

    @Test(arguments: HubAnswer.allCases)
    func verificationSendsOnlyTheAccessCredential(_ answer: HubAnswer) async throws {
        let token = "header.payload.signature"
        let hub = try #require(URL(string: testHubURLString))
        let access = try #require(CloudflareAccess(hubURL: hub, token: token))
        let performer = RecordingPerformer()
        switch answer {
        case .hub:
            await performer.enqueue(status: 401, json: #"{"error":"Missing authorization token"}"#)
        case .accessBlock:
            await performer.enqueue(status: 403, json: "<html>Access denied</html>", headers: ["CF-Ray": "test"])
        case .edgeChallenge:
            await performer.enqueue(status: 403, json: "<html>Just a moment...</html>",
                                    headers: ["CF-Ray": "test", "CF-Mitigated": "challenge"])
        case .rateLimit:
            await performer.enqueue(status: 429, json: #"{"error":"Too many requests"}"#)
        }

        let error = await capturedError { try await access.verify(performer: performer) }

        // Only HAPI's own answer proves the credential got past Access.
        #expect((error == nil) == (answer == .hub))
        #expect((error as? CloudflareAccessError == .signInRequired) == (answer == .accessBlock))
        let request = try #require(await performer.requests.first)
        #expect(request.url?.path == "/api/sessions")
        #expect(request.value(forHTTPHeaderField: "CF-Access-Token") == token)
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test func readsExpirationFromUnpaddedAccessJWT() throws {
        let hub = try #require(URL(string: "https://hub.test"))
        let payload = Data(#"{"exp":1800000000}"#.utf8).base64EncodedString()
            .replacingOccurrences(of: "=", with: "")
        let access = try #require(CloudflareAccess(hubURL: hub, token: "header.\(payload).signature"))
        #expect(access.expiresAt == Date(timeIntervalSince1970: 1_800_000_000))
        #expect(CloudflareAccess(hubURL: hub, token: "header.payload.signature")?.expiresAt == nil)
    }

    @Test func applicationTokenStaysOnItsHTTPSOrigin() throws {
        let hub = try #require(URL(string: "https://hub.test"))
        let token = "header.payload.signature"
        let access = try #require(CloudflareAccess(hubURL: hub, token: token))
        let original = access.authorize(URLRequest(url: hub))
        #expect(original.value(forHTTPHeaderField: "CF-Access-Token") == token)

        let sameOrigin = URLRequest(url: try #require(URL(string: "https://hub.test:443/api/events")))
        #expect(CloudflareAccess.redirectedRequest(from: original, to: sameOrigin)?
            .value(forHTTPHeaderField: "CF-Access-Token") == token)

        for address in ["http://hub.test", "https://hub.test:8443", "https://other.test"] {
            let request = URLRequest(url: try #require(URL(string: address)))
            #expect(access.authorize(request).value(forHTTPHeaderField: "CF-Access-Token") == nil)
            #expect(CloudflareAccess.redirectedRequest(from: original, to: request) == nil)
        }
        #expect(CloudflareAccess(hubURL: hub, token: "header.payload.signature\r\nNew-Header: x") == nil)
    }

    @Test(arguments: [String?.none, "header.payload.original"])
    func refreshingHapiAuthKeepsTheNewerCloudflareCredential(originalAccessToken: String?) async throws {
        let hub = try #require(URL(string: "https://hub.test"))
        let store = InMemoryCredentialStore()
        let performer = RecordingPerformer()
        let original = HubCredentials(
            hubUrl: hub.absoluteString,
            credential: .accessToken("hapi-token"),
            cloudflareAccessToken: originalAccessToken
        )
        try store.store(original)
        var renewed = original
        renewed.cloudflareAccessToken = "header.payload.renewed"
        let issued = freshJWT()
        await performer.enqueue(json: authResponseJSON(token: issued))
        let auth = AuthManager(
            baseURL: hub,
            credentialStore: store,
            performer: PairWhileRefreshing(store: store, pairing: renewed, downstream: performer)
        )

        #expect(try await auth.validToken() == issued)

        let requests = await performer.requests
        #expect(requests.first?.value(forHTTPHeaderField: "CF-Access-Token") == original.cloudflareAccessToken)
        #expect(try store.credentials(forHub: hub.absoluteString) == renewed)
    }

    private struct PairWhileRefreshing: HTTPPerforming {
        let store: InMemoryCredentialStore
        let pairing: HubCredentials
        let downstream: RecordingPerformer

        func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            try store.store(pairing)
            return try await downstream.perform(request)
        }
    }
}
