import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(CryptoKit)
import CryptoKit
#endif

public struct CloudflareOAuthGrant: Codable, Equatable, Sendable {
    public let id: UUID
    let hub: URL
    let tokenEndpoint: URL
    let clientID: String
    let accessToken: String
    let refreshToken: String
    public let expiresAt: Date
    func authorize(_ original: URLRequest) -> URLRequest {
        var request = original
        request.setValue(accessToken, forHTTPHeaderField: CloudflareAccess.header)
        return request
    }
}

/// Cloudflare Managed OAuth for a public native client.
public struct CloudflareManagedOAuth: Sendable {
    public enum Failure: Error {
        case discovery, registration, callback, tokenExchange
    }

    public struct Attempt: Sendable {
        public let authorizationURL: URL
        fileprivate let hub: URL
        fileprivate let tokenEndpoint: URL
        fileprivate let clientID: String
        fileprivate let redirectURI: String
        fileprivate let verifier: String
        fileprivate let state: String
    }

    private let performer: any HTTPPerforming
    private let now: @Sendable () -> Date

    public init() {
        self.init(performer: OAuthHTTP())
    }

    init(performer: any HTTPPerforming, now: @escaping @Sendable () -> Date = { Date() }) {
        self.performer = performer
        self.now = now
    }

    /// Cloudflare advertises Managed OAuth on unauthenticated non-browser requests.
    public func isEnabled(for hubURL: URL) async throws -> Bool {
        guard let origin = HubURLNormalization.normalize(hubURL.absoluteString),
              origin.hasPrefix("https://"), let hub = URL(string: origin) else { throw Failure.discovery }
        // Health can be public for monitoring even when session requests require Access.
        let sessions = try HubRequestURL.make(
            baseURL: hub, path: CloudflareAccess.discoveryPath, query: [.init(name: "limit", value: "1")]
        )
        let request = URLRequest(url: sessions,
                                 cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        let (_, response) = try await performer.perform(request)
        if response.statusCode >= 500 || response.statusCode == 429 { throw URLError(.resourceUnavailable) }
        return CloudflareAccess.isManagedOAuthChallenge(response)
    }

    public func prepare(hubURL: URL, redirectURI: String) async throws -> Attempt {
        #if canImport(CryptoKit)
        guard let origin = HubURLNormalization.normalize(hubURL.absoluteString),
              origin.hasPrefix("https://"), let hub = URL(string: origin) else { throw Failure.discovery }
        let resource: Resource = try await get(hub.appendingPathComponent(".well-known/oauth-protected-resource"))
        guard HubURLNormalization.normalize(resource.resource) == origin, resource.authorizationServers.count == 1,
              let issuer = resource.authorizationServers.first, Self.isCloudflareIssuer(issuer) else { throw Failure.discovery }
        let metadata: Server = try await get(issuer.appendingPathComponent(".well-known/oauth-authorization-server"))
        guard metadata.issuer == issuer,
              let authorization = Self.endpoint(metadata.authorizationEndpoint, issuer: issuer, operation: "authorization"),
              let registration = Self.endpoint(metadata.registrationEndpoint, issuer: issuer, operation: "registration"),
              let token = Self.endpoint(metadata.tokenEndpoint, issuer: issuer, operation: "token"),
              metadata.tokenEndpointAuthMethodsSupported.contains("none"),
              metadata.codeChallengeMethodsSupported.contains("S256"),
              metadata.grantTypesSupported.contains("refresh_token") else { throw Failure.discovery }
        var request = URLRequest(url: registration, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "client_name": "HAPI",
            "redirect_uris": [redirectURI],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "resource": resource.resource,
        ])
        let (body, response) = try await performer.perform(request)
        guard (200..<300).contains(response.statusCode), body.count < 65536,
              let result = try? JSONDecoder().decode(Registration.self, from: body),
              !result.clientID.isEmpty, result.tokenEndpointAuthMethod == "none",
              result.redirectURIs == [redirectURI] else { throw Failure.registration }

        let verifier = Self.randomURLString()
        let state = Self.randomURLString()
        let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        var components = URLComponents(url: authorization, resolvingAgainstBaseURL: false)
        components?.queryItems = [
            .init(name: "client_id", value: result.clientID),
            .init(name: "response_type", value: "code"),
            .init(name: "redirect_uri", value: redirectURI),
            .init(name: "resource", value: resource.resource),
            .init(name: "state", value: state),
            .init(name: "code_challenge", value: challenge),
            .init(name: "code_challenge_method", value: "S256"),
        ]
        guard let authorizationURL = components?.url else { throw Failure.discovery }
        return Attempt(authorizationURL: authorizationURL, hub: hub, tokenEndpoint: token,
                       clientID: result.clientID, redirectURI: redirectURI, verifier: verifier, state: state)
        #else
        throw Failure.discovery
        #endif
    }

    public func complete(_ attempt: Attempt, callback: URL) async throws -> CloudflareOAuthGrant {
        guard var url = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              let fields = url.queryItems, url.fragment == nil else { throw Failure.callback }
        url.query = nil
        guard url.string == attempt.redirectURI,
              fields.filter({ $0.name == "state" }).map(\.value) == [attempt.state],
              !fields.contains(where: { $0.name == "error" }),
              fields.filter({ $0.name == "code" }).count == 1,
              let code = fields.first(where: { $0.name == "code" })?.value, !code.isEmpty else { throw Failure.callback }
        let response = try await exchange(attempt.tokenEndpoint, fields: [
            ("grant_type", "authorization_code"), ("client_id", attempt.clientID),
            ("redirect_uri", attempt.redirectURI), ("code", code),
            ("code_verifier", attempt.verifier), ("resource", attempt.hub.absoluteString),
        ], refreshing: false)
        guard let refresh = response.refreshToken, !refresh.isEmpty else { throw Failure.tokenExchange }
        return CloudflareOAuthGrant(id: UUID(), hub: attempt.hub, tokenEndpoint: attempt.tokenEndpoint,
                                    clientID: attempt.clientID, accessToken: response.accessToken,
                                    refreshToken: refresh, expiresAt: now().addingTimeInterval(response.expiresIn))
    }

    func refresh(_ grant: CloudflareOAuthGrant) async throws -> CloudflareOAuthGrant {
        let response = try await exchange(grant.tokenEndpoint, fields: [
            ("grant_type", "refresh_token"), ("client_id", grant.clientID), ("refresh_token", grant.refreshToken),
        ], refreshing: true)
        return CloudflareOAuthGrant(id: grant.id, hub: grant.hub, tokenEndpoint: grant.tokenEndpoint,
                                    clientID: grant.clientID, accessToken: response.accessToken,
                                    refreshToken: response.refreshToken ?? grant.refreshToken,
                                    expiresAt: now().addingTimeInterval(response.expiresIn))
    }

    private func exchange(_ endpoint: URL, fields: [(String, String)], refreshing: Bool) async throws -> TokenResponse {
        guard let host = endpoint.host, let issuer = URL(string: "https://\(host)"),
              Self.isCloudflareIssuer(issuer), Self.endpoint(endpoint, issuer: issuer, operation: "token") != nil else {
            throw Failure.discovery
        }
        var form = URLComponents()
        form.queryItems = fields.map { URLQueryItem(name: $0.0, value: $0.1) }
        var request = URLRequest(url: endpoint, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data((form.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
        let (data, response) = try await performer.perform(request)
        guard data.count < 65536 else { throw Failure.tokenExchange }
        if refreshing, let error = try? JSONDecoder().decode(OAuthError.self, from: data),
           ["invalid_grant", "invalid_client", "access_denied", "interaction_required", "login_required"].contains(error.error) {
            throw CloudflareAccessError.signInRequired
        }
        if response.statusCode >= 500 || response.statusCode == 429 { throw URLError(.resourceUnavailable) }
        guard response.statusCode == 200, let tokens = try? JSONDecoder().decode(TokenResponse.self, from: data),
              tokens.tokenType.lowercased() == "bearer", tokens.expiresIn.isFinite, tokens.expiresIn > 0,
              Self.validOpaqueToken(tokens.accessToken),
              tokens.refreshToken.map({ !$0.isEmpty && !$0.utf8.contains(10) && !$0.utf8.contains(13) }) != false else {
            throw Failure.tokenExchange
        }
        return tokens
    }

    private func get<T: Decodable>(_ url: URL) async throws -> T {
        let (data, response) = try await performer.perform(URLRequest(url: url, timeoutInterval: 15))
        guard response.statusCode == 200, data.count < 65536,
              let value = try? JSONDecoder().decode(T.self, from: data) else { throw Failure.discovery }
        return value
    }

    static func validOpaqueToken(_ token: String) -> Bool {
        token.hasPrefix("oauth:") && token.count > 6 && token.utf8.allSatisfy { (33...126).contains($0) && $0 != 59 && $0 != 44 }
    }

    private static func isCloudflareIssuer(_ url: URL) -> Bool {
        guard url.scheme == "https", let host = url.host, url.absoluteString == "https://\(host)" else { return false }
        return host.range(of: #"^[a-z0-9-]+\.cloudflareaccess\.com$"#, options: .regularExpression) != nil
    }

    private static func endpoint(_ endpoint: URL, issuer: URL, operation: String) -> URL? {
        endpoint == issuer.appendingPathComponent("cdn-cgi/access/oauth/\(operation)") ? endpoint : nil
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func randomURLString() -> String {
        base64URL(Data((0..<32).map { _ in UInt8.random(in: .min ... .max) }))
    }

    private struct Resource: Decodable {
        let resource: String
        let authorizationServers: [URL]
        enum CodingKeys: String, CodingKey { case resource; case authorizationServers = "authorization_servers" }
    }

    private struct Server: Decodable {
        let issuer: URL
        let authorizationEndpoint, registrationEndpoint, tokenEndpoint: URL
        let tokenEndpointAuthMethodsSupported, codeChallengeMethodsSupported, grantTypesSupported: [String]
        enum CodingKeys: String, CodingKey {
            case issuer
            case authorizationEndpoint = "authorization_endpoint", registrationEndpoint = "registration_endpoint"
            case tokenEndpoint = "token_endpoint", tokenEndpointAuthMethodsSupported = "token_endpoint_auth_methods_supported"
            case codeChallengeMethodsSupported = "code_challenge_methods_supported", grantTypesSupported = "grant_types_supported"
        }
    }

    private struct Registration: Decodable {
        let clientID, tokenEndpointAuthMethod: String
        let redirectURIs: [String]
        enum CodingKeys: String, CodingKey {
            case clientID = "client_id", tokenEndpointAuthMethod = "token_endpoint_auth_method", redirectURIs = "redirect_uris"
        }
    }

    private struct TokenResponse: Decodable {
        let accessToken, tokenType: String
        let refreshToken: String?
        let expiresIn: TimeInterval
        enum CodingKeys: String, CodingKey {
            case accessToken = "access_token", tokenType = "token_type", refreshToken = "refresh_token", expiresIn = "expires_in"
        }
    }

    private struct OAuthError: Decodable { let error: String }

    private struct OAuthHTTP: HTTPPerforming {
        let session: URLSession = {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.httpShouldSetCookies = false
            configuration.httpCookieStorage = nil
            configuration.urlCache = nil
            return URLSession(configuration: configuration, delegate: RejectRedirects(), delegateQueue: nil)
        }()

        func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            return (data, http)
        }
    }

    private final class RejectRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}

/// An AuthManager and its REST and SSE transports share the current grant.
actor CloudflareOAuthSession {
    private static let refreshes = CloudflareOAuthRefreshes()
    private(set) var grant: CloudflareOAuthGrant
    private let store: (any CredentialStoring)?
    private let client: CloudflareManagedOAuth
    private let now: @Sendable () -> Date
    private var currentRefresh: Task<CloudflareOAuthGrant, Error>?
    private var retryProactiveRefreshAt: Date?
    /// Cloudflare refused to renew this grant. Only a new sign-in replaces it.
    private var rejectedGrant: CloudflareOAuthGrant?

    init(grant: CloudflareOAuthGrant, store: (any CredentialStoring)?,
         client: CloudflareManagedOAuth = CloudflareManagedOAuth(),
         now: @escaping @Sendable () -> Date = { Date() }) {
        self.grant = grant
        self.store = store
        self.client = client
        self.now = now
    }

    func current() async throws -> CloudflareOAuthGrant {
        let reference = now()
        let remaining = grant.expiresAt.timeIntervalSince(reference)
        if currentRefresh == nil, remaining > 0,
           remaining > 30 || retryProactiveRefreshAt.map({ reference < $0 }) == true {
            return grant
        }
        do {
            return try await renew()
        } catch let error as URLError where Self.isTemporary(error.code) {
            try Task.checkCancellation()
            guard grant.expiresAt > now() else { throw error }
            return grant
        }
    }

    func renew() async throws -> CloudflareOAuthGrant {
        if let currentRefresh { return try await currentRefresh.value }
        if rejectedGrant == grant { throw CloudflareAccessError.signInRequired }
        retryProactiveRefreshAt = nil
        let refreshing = grant
        let task = Task {
            do {
                return try await self.refresh()
            } catch let error as URLError where Self.isTemporary(error.code) {
                // Avoid attempting another early refresh for every hub request.
                self.retryProactiveRefreshAt = self.now().addingTimeInterval(5)
                throw error
            } catch CloudflareAccessError.signInRequired {
                // Do not send the rejected refresh token again on every retry.
                self.rejectedGrant = refreshing
                throw CloudflareAccessError.signInRequired
            }
        }
        currentRefresh = task
        defer { currentRefresh = nil }
        return try await task.value
    }

    /// Renews when Access refused the current token within the proactive
    /// window, for example after it expired on the way to Cloudflare.
    func renewIfExpiring(_ token: String) async throws -> Bool {
        guard grant.accessToken == token, grant.expiresAt.timeIntervalSince(now()) <= 30 else { return false }
        _ = try await renew()
        return true
    }

    /// Whether renewal replaced `token`, after any renewal already in flight.
    /// Adopts a grant that another manager for this hub has renewed.
    func hasReplaced(_ token: String) async -> Bool {
        if let currentRefresh { _ = try? await currentRefresh.value }
        if let store {
            let held = grant
            if let newer = await Self.refreshes.newerGrant(than: held, store: store, now: now()), grant == held {
                grant = newer
            }
        }
        return grant.accessToken != token
    }

    private static func isTemporary(_ code: URLError.Code) -> Bool {
        switch code {
        case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
             .dnsLookupFailed, .notConnectedToInternet, .resourceUnavailable, .dataNotAllowed, .internationalRoamingOff:
            return true
        default:
            return false
        }
    }

    private func refresh() async throws -> CloudflareOAuthGrant {
        let updated: CloudflareOAuthGrant
        if let store {
            updated = try await Self.refreshes.renew(grant, store: store, client: client, now: now)
        } else {
            updated = try await client.refresh(grant)
        }
        grant = updated
        return updated
    }
}

/// Notification work can create another AuthManager for the same hub, and
/// sign-out cleanup works from a copy of the record. They share each token
/// exchange, so no manager reuses a rotated refresh token, and each saves
/// the result to its own store.
private actor CloudflareOAuthRefreshes {
    private typealias Rotation = (from: CloudflareOAuthGrant, to: CloudflareOAuthGrant)
    private var inFlight: [UUID: (from: CloudflareOAuthGrant, task: Task<CloudflareOAuthGrant, Error>)] = [:]
    /// Each rotation is held only long enough for a manager that started
    /// with the previous grant, such as sign-out cleanup, to join late.
    private var latest: [UUID: Rotation] = [:]
    private static let rotationRetention: Duration = .seconds(60)

    func renew(_ grant: CloudflareOAuthGrant, store: any CredentialStoring,
               client: CloudflareManagedOAuth, now: @Sendable () -> Date) async throws -> CloudflareOAuthGrant {
        let hub = grant.hub.absoluteString
        guard let saved = try store.credentials(forHub: hub)?.cloudflareOAuth, saved.id == grant.id else {
            throw CancellationError()
        }
        if saved != grant, saved.expiresAt > now() { return saved }

        let renewed = try await exchange(saved, client: client)
        // Other writers may have updated the hub JWT while the exchange ran.
        for _ in 0..<4 {
            guard var record = try store.credentials(forHub: hub) else { throw CancellationError() }
            if record.cloudflareOAuth == renewed { return renewed }
            guard record.cloudflareOAuth == saved else { throw CancellationError() }
            let expected = record
            record.cloudflareOAuth = renewed
            if try store.replace(record, ifCurrent: expected) { return renewed }
        }
        throw CloudflareManagedOAuth.Failure.tokenExchange
    }

    /// The grant that replaced `grant`, after any exchange in flight for it.
    func newerGrant(than grant: CloudflareOAuthGrant, store: any CredentialStoring,
                    now: Date) async -> CloudflareOAuthGrant? {
        if let flight = inFlight[grant.id], let renewed = try? await flight.task.value, flight.from == grant {
            return renewed
        }
        if let rotation = latest[grant.id], rotation.from == grant { return rotation.to }
        guard let saved = try? store.credentials(forHub: grant.hub.absoluteString)?.cloudflareOAuth,
              saved.id == grant.id, saved != grant, saved.expiresAt > now else { return nil }
        return saved
    }

    /// One exchange per grant. A manager that joins after it finished receives
    /// the same rotation instead of sending the rotated refresh token again.
    private func exchange(_ grant: CloudflareOAuthGrant, client: CloudflareManagedOAuth) async throws -> CloudflareOAuthGrant {
        if let rotation = latest[grant.id], rotation.from == grant { return rotation.to }
        if let flight = inFlight[grant.id], flight.from == grant { return try await flight.task.value }
        let task = Task { try await client.refresh(grant) }
        inFlight[grant.id] = (grant, task)
        defer { if inFlight[grant.id]?.from == grant { inFlight[grant.id] = nil } }
        let renewed = try await task.value
        latest[grant.id] = (grant, renewed)
        Task {
            try? await Task.sleep(for: Self.rotationRetention)
            await self.forget(rotationFrom: grant)
        }
        return renewed
    }

    private func forget(rotationFrom grant: CloudflareOAuthGrant) {
        if latest[grant.id]?.from == grant { latest[grant.id] = nil }
    }
}
