import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A Cloudflare credential sent only to its paired HTTPS origin.
public struct CloudflareAccess: Sendable, Equatable {
    static let header = "CF-Access-Token"
    static let discoveryPath = "/api/sessions"
    private let origin: String
    let token: String
    private let oauthSession: CloudflareOAuthSession?

    public init?(hubURL: URL, grant: CloudflareOAuthGrant, credentialStore: (any CredentialStoring)? = nil) {
        self.init(hubURL: hubURL, grant: grant, credentialStore: credentialStore, oauthClient: nil)
    }

    init?(hubURL: URL, grant: CloudflareOAuthGrant, credentialStore: (any CredentialStoring)? = nil,
          oauthClient: CloudflareManagedOAuth?, now: @escaping @Sendable () -> Date = { Date() }) {
        guard let origin = HubURLNormalization.normalize(hubURL.absoluteString), origin.hasPrefix("https://"),
              origin == grant.hub.absoluteString, CloudflareManagedOAuth.validOpaqueToken(grant.accessToken) else { return nil }
        self.origin = origin
        token = grant.accessToken
        oauthSession = CloudflareOAuthSession(grant: grant, store: credentialStore,
                                              client: oauthClient ?? CloudflareManagedOAuth(), now: now)
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.origin == rhs.origin && lhs.token == rhs.token && lhs.oauthSession === rhs.oauthSession
    }

    /// The grant currently held by this session, including any rotation
    /// during verification. Reading it avoids another token exchange.
    public func latestManagedOAuthGrant(for hubURL: URL) async -> CloudflareOAuthGrant? {
        guard HubURLNormalization.normalize(hubURL.absoluteString) == origin else { return nil }
        return await oauthSession?.grant
    }

    /// Renews the grant now, even before expiry.
    func renewManagedOAuth() async throws -> Bool {
        guard let oauthSession else { return false }
        _ = try await oauthSession.renew()
        return true
    }

    /// Checks that Access lets this credential through to the hub, before it
    /// replaces a saved one. The request carries no HAPI token, so only the
    /// hub's own answer (`hub/src/web/middleware/auth.ts`) proves it got past
    /// Access. Throws ``CloudflareAccessError/signInRequired`` when Access
    /// refuses it.
    public func verify(performer: any HTTPPerforming = URLSessionHTTPPerformer.shared) async throws {
        guard let hub = URL(string: origin) else { throw URLError(.badURL) }
        let url = try HubRequestURL.make(baseURL: hub, path: Self.discoveryPath, query: [.init(name: "limit", value: "1")])
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        let (data, response) = try await Self.perform(request, access: self, performer: performer)
        guard response.statusCode == 401,
              APIError(status: response.statusCode, responseBody: data).code == "Missing authorization token" else {
            throw URLError(.badServerResponse)
        }
    }

    public var expiresAt: Date? {
        guard oauthSession == nil else { return nil }
        struct Claims: Decodable { let exp: TimeInterval }
        let parts = token.split(separator: ".")
        guard parts.count == 3, let body = Data(cloudflareBase64URL: String(parts[1])),
              let claims = try? JSONDecoder().decode(Claims.self, from: body),
              claims.exp > 0, claims.exp < 4_102_444_800 else { return nil }
        return Date(timeIntervalSince1970: claims.exp)
    }

    public init?(hubURL: URL, token: String) {
        guard let origin = HubURLNormalization.normalize(hubURL.absoluteString),
              origin.hasPrefix("https://") else { return nil }
        let token = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        let base64URL = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        guard parts.count == 3,
              parts.allSatisfy({ !$0.isEmpty && $0.unicodeScalars.allSatisfy(base64URL.contains) }) else {
            return nil
        }
        self.origin = origin
        self.token = token
        oauthSession = nil
    }

    func authorizeCurrent(_ request: URLRequest) async throws -> URLRequest {
        guard let oauthSession else { return authorize(request) }
        guard let url = request.url, HubURLNormalization.normalize(url.absoluteString) == origin else { return request }
        return try await oauthSession.current().authorize(request)
    }

    func authorize(_ request: URLRequest) -> URLRequest {
        guard let url = request.url,
              HubURLNormalization.normalize(url.absoluteString) == origin else { return request }
        var authorized = request
        authorized.setValue(token, forHTTPHeaderField: Self.header)
        return authorized
    }

    /// Whether a request that Access refused can be retried with a newer
    /// token: one a concurrent renewal issued, or one renewed now because the
    /// refused token was about to expire. Throws when that renewal fails.
    func renewedAfterRefusal(of request: URLRequest) async throws -> Bool {
        guard let oauthSession, let sent = request.value(forHTTPHeaderField: Self.header) else { return false }
        if await oauthSession.hasReplaced(sent) { return true }
        return try await oauthSession.renewIfExpiring(sent)
    }

    /// Sends a hub request with the current credential. Access refuses a
    /// request before it reaches the hub, so a refusal of a token that was
    /// replaced, or was about to expire and renews now, is retried once.
    static func perform(_ request: URLRequest, access: CloudflareAccess?,
                        performer: any HTTPPerforming) async throws -> (Data, HTTPURLResponse) {
        var retried = false
        while true {
            let authorized = try await access?.authorizeCurrent(request) ?? request
            let (data, response) = try await performer.perform(authorized)
            guard isSignInResponse(response) || isAccessBlock(response, body: data, for: authorized) else {
                return (data, response)
            }
            guard !retried, try await access?.renewedAfterRefusal(of: authorized) == true else {
                throw CloudflareAccessError.signInRequired
            }
            retried = true
        }
    }

    static func isManagedOAuthChallenge(_ response: HTTPURLResponse) -> Bool {
        guard response.statusCode == 401,
              let challenge = response.value(forHTTPHeaderField: "WWW-Authenticate")?.lowercased() else { return false }
        return challenge.hasPrefix("bearer ") && challenge.contains("resource_metadata=")
    }

    static func isSignInResponse(_ response: HTTPURLResponse) -> Bool {
        if isManagedOAuthChallenge(response) { return true }
        if isSignInURL(response.url) { return true }
        guard (300..<400).contains(response.statusCode),
              let location = response.value(forHTTPHeaderField: "Location") else { return false }
        return isSignInURL(URL(string: location, relativeTo: response.url)?.absoluteURL)
    }

    static let blockBodyLimit = 4096

    static func mayBeAccessBlock(_ response: HTTPURLResponse, for request: URLRequest) -> Bool {
        response.statusCode == 403
            && request.value(forHTTPHeaderField: header) != nil
            && response.value(forHTTPHeaderField: "CF-Ray") != nil
            && response.value(forHTTPHeaderField: "CF-Mitigated") == nil
    }

    static func isAccessBlock(_ response: HTTPURLResponse, body: Data, for request: URLRequest) -> Bool {
        guard mayBeAccessBlock(response, for: request) else { return false }
        // HAPI's permission errors are JSON, including when forwarded by Cloudflare.
        let prefix = String(decoding: body.prefix(blockBodyLimit), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return body.isEmpty || prefix.hasPrefix("<")
    }

    static func redirectedRequest(from original: URLRequest?, to request: URLRequest) -> URLRequest? {
        if isSignInURL(request.url) { return nil }
        guard let original, let token = original.value(forHTTPHeaderField: header) else { return request }
        guard let source = original.url, let destination = request.url,
              let origin = HubURLNormalization.normalize(source.absoluteString), origin.hasPrefix("https://"),
              HubURLNormalization.normalize(destination.absoluteString) == origin else { return nil }
        var redirected = request
        redirected.setValue(token, forHTTPHeaderField: header)
        return redirected
    }

    private static func isSignInURL(_ url: URL?) -> Bool {
        guard let url, url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(), host.hasSuffix(".cloudflareaccess.com") else { return false }
        return url.path == "/cdn-cgi/access/login" || url.path.hasPrefix("/cdn-cgi/access/login/")
    }
}

public enum CloudflareAccessError: Error {
    case signInRequired
}

extension Data {
    init?(cloudflareBase64URL value: String) {
        let decoded = value.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let padding = (4 - decoded.utf8.count % 4) % 4
        self.init(base64Encoded: decoded + String(repeating: "=", count: padding))
    }
}

class CloudflareAccessRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(CloudflareAccess.redirectedRequest(from: task.originalRequest, to: request))
    }
}
