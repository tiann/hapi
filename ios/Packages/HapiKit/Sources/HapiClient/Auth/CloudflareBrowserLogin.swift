#if canImport(Sodium) && canImport(Security)
import Foundation
import Security
import Sodium

/// Cloudflare's encrypted browser-to-client transfer used by `cloudflared`.
/// Each attempt has a new in-memory key. Only the application token is used.
public struct CloudflareBrowserLogin: Sendable {
    public enum Failure: Error, Sendable {
        case discovery, transfer, timeout
    }

    public struct Attempt: Sendable {
        public let authorizationURL: URL
        fileprivate let hubURL: URL
        fileprivate let transferURL: URL
        fileprivate let issuer: URL
        fileprivate let audience: String
        fileprivate let secretKey: [UInt8]
    }

    private let performer: any HTTPPerforming
    private let now: @Sendable () -> Date

    public init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: configuration)
        performer = DirectHTTP(session: session)
        now = { Date() }
    }

    init(performer: any HTTPPerforming, now: @escaping @Sendable () -> Date = { Date() }) {
        self.performer = performer
        self.now = now
    }

    public func prepare(hubURL: URL) async throws -> Attempt {
        guard let origin = HubURLNormalization.normalize(hubURL.absoluteString),
              origin.hasPrefix("https://"),
              let hubURL = URL(string: origin), let host = hubURL.host else { throw Failure.discovery }
        let api = try HubRequestURL.make(baseURL: hubURL, path: CloudflareAccess.discoveryPath, query: [])
        let resourceURL: URL
        let raw: String
        if let metadata = try await discoveryMetadata(at: api) {
            resourceURL = api
            raw = metadata
        } else {
            // The root may be protected even when the session API bypasses Access.
            guard let metadata = try await discoveryMetadata(at: hubURL) else { throw Failure.discovery }
            resourceURL = hubURL
            raw = metadata
        }
        guard let jwt = SignedJWT(raw),
              let metadata = try? JSONDecoder().decode(Metadata.self, from: jwt.payload),
              metadata.type == "match", metadata.hostname.lowercased() == host.lowercased(),
              !metadata.aud.isEmpty,
              let issuer = Self.tenantOrigin(metadata.authDomain) else { throw Failure.discovery }
        let age = now().timeIntervalSince1970 - metadata.iat
        guard (-300...86400).contains(age) else { throw Failure.discovery }
        let keys = try await signingCertificates(for: issuer)
        guard jwt.verify(using: keys), let box = Sodium().box.keyPair() else { throw Failure.discovery }

        let publicKey = Data(box.publicKey).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
        var components = URLComponents(url: resourceURL, resolvingAgainstBaseURL: false)
        let resource = [URLQueryItem(name: "token", value: publicKey), URLQueryItem(name: "aud", value: metadata.aud)]
        components?.queryItems = resource
        guard let callback = components?.url else { throw Failure.discovery }
        components?.path = "/cdn-cgi/access/cli"
        components?.queryItems = resource + [
            URLQueryItem(name: "redirect_url", value: callback.absoluteString),
            URLQueryItem(name: "edge_token_transfer", value: "true"),
        ]
        guard let authorizationURL = components?.url,
              let transferURL = URL(string: "https://login.cloudflareaccess.org/transfer/\(publicKey)") else {
            throw Failure.discovery
        }
        return Attempt(authorizationURL: authorizationURL, hubURL: hubURL, transferURL: transferURL,
                       issuer: issuer, audience: metadata.aud, secretKey: box.secretKey)
    }

    private func discoveryMetadata(at resourceURL: URL) async throws -> String? {
        var probe = URLRequest(url: resourceURL, timeoutInterval: 10)
        probe.httpMethod = "HEAD"
        probe.setValue("true", forHTTPHeaderField: "Cf-Access-Metadata-Request")
        let (_, response) = try await performer.perform(probe)
        if response.statusCode >= 500 || response.statusCode == 429 { throw URLError(.resourceUnavailable) }
        guard response.statusCode == 200 else { return nil }
        return response.value(forHTTPHeaderField: "Cf-Access-Metadata")
    }

    public func finish(_ attempt: Attempt) async throws -> String {
        let clock = ContinuousClock()
        let timeout = clock.now + .seconds(300)
        while clock.now < timeout {
            try Task.checkCancellation()
            let request = URLRequest(url: attempt.transferURL, timeoutInterval: 60)
            do {
                let (data, response) = try await performer.perform(request)
                let status = response.statusCode
                if status == 200, !data.isEmpty {
                    return try await applicationToken(in: data, response: response, attempt: attempt)
                }
                guard [200, 202, 204, 404, 408, 429].contains(status) else { throw Failure.transfer }
            } catch let error as URLError where error.code == .timedOut {
                // A long poll can expire before the user completes MFA.
            }
            try await Task.sleep(for: .seconds(1))
        }
        throw Failure.timeout
    }

    private func applicationToken(in data: Data, response: HTTPURLResponse, attempt: Attempt) async throws -> String {
        guard data.count <= 128 * 1024,
              let encrypted = Data(base64Encoded: data),
              let sender = response.value(forHTTPHeaderField: "Service-Public-Key"),
              let senderKey = Data(cloudflareBase64URL: sender), senderKey.count == 32,
              let message = Sodium().box.open(nonceAndAuthenticatedCipherText: Array(encrypted),
                                              senderPublicKey: Array(senderKey), recipientSecretKey: attempt.secretKey) else {
            throw Failure.transfer
        }
        let plaintext = Data(message)
        // Cloudflare can return an app-only JWT or an object containing app_token.
        let token = (try? JSONDecoder().decode(ApplicationTokenEnvelope.self, from: plaintext))?.appToken
            ?? String(data: plaintext, encoding: .utf8)
        guard let token, let access = CloudflareAccess(hubURL: attempt.hubURL, token: token),
              let jwt = SignedJWT(access.token),
              let claims = try? JSONDecoder().decode(ApplicationClaims.self, from: jwt.payload),
              claims.type == "app", claims.iss == attempt.issuer.absoluteString, claims.aud.contains(attempt.audience),
              claims.exp > now().timeIntervalSince1970 else { throw Failure.transfer }
        let certificates = try await signingCertificates(for: attempt.issuer)
        guard jwt.verify(using: certificates) else { throw Failure.transfer }
        return access.token
    }

    private func signingCertificates(for issuer: URL) async throws -> [SigningCertificate] {
        let url = issuer.appendingPathComponent("cdn-cgi/access/certs")
        let (body, response) = try await performer.perform(URLRequest(url: url, timeoutInterval: 10))
        guard response.statusCode == 200, body.count <= 128 * 1024,
              let store = try? JSONDecoder().decode(Certificates.self, from: body) else { throw Failure.discovery }
        return store.publicCerts
    }

    private static func tenantOrigin(_ value: String) -> URL? {
        let host = value.lowercased()
        guard host.range(of: #"^[a-z0-9-]+\.cloudflareaccess\.com$"#, options: .regularExpression) != nil else { return nil }
        return URL(string: "https://\(host)")
    }

    private struct Metadata: Decodable {
        let aud: String
        let hostname: String
        let authDomain: String
        let iat: TimeInterval
        let type: String

        enum CodingKeys: String, CodingKey {
            case aud, hostname, iat, type
            case authDomain = "auth_domain"
        }
    }

    private struct ApplicationClaims: Decodable {
        let type: String
        let iss: String
        let aud: [String]
        let exp: TimeInterval
    }

    private struct ApplicationTokenEnvelope: Decodable {
        let appToken: String
        enum CodingKeys: String, CodingKey { case appToken = "app_token" }
    }

    private struct Certificates: Decodable {
        let publicCerts: [SigningCertificate]
        enum CodingKeys: String, CodingKey { case publicCerts = "public_certs" }
    }

    private struct SigningCertificate: Decodable {
        let kid: String
        let cert: String
    }

    private struct SignedJWT {
        private struct Header: Decodable {
            let alg: String
            let kid: String
        }

        private let header: Header
        private let signed: Data
        private let signature: Data
        let payload: Data

        init?(_ value: String) {
            let parts = value.split(separator: ".", omittingEmptySubsequences: false)
            guard parts.count == 3,
                  let header = Data(cloudflareBase64URL: String(parts[0])),
                  let payload = Data(cloudflareBase64URL: String(parts[1])),
                  let signature = Data(cloudflareBase64URL: String(parts[2])),
                  let decoded = try? JSONDecoder().decode(Header.self, from: header),
                  decoded.alg == "RS256" else { return nil }
            self.header = decoded
            self.signed = Data(parts.prefix(2).joined(separator: ".").utf8)
            self.signature = signature
            self.payload = payload
        }

        func verify(using certificates: [SigningCertificate]) -> Bool {
            guard let pem = certificates.first(where: { $0.kid == header.kid })?.cert,
                  let der = Data(base64Encoded: pem.split(whereSeparator: \.isNewline)
                    .filter { !$0.hasPrefix("-----") }.joined()),
                  let certificate = SecCertificateCreateWithData(nil, der as CFData),
                  let key = SecCertificateCopyKey(certificate) else { return false }
            return SecKeyVerifySignature(key, .rsaSignatureMessagePKCS1v15SHA256,
                                         signed as CFData, signature as CFData, nil)
        }
    }

    private struct DirectHTTP: HTTPPerforming {
        let session: URLSession

        func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let (data, response) = try await session.data(for: request, delegate: RejectRedirects())
            guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            return (data, response)
        }
    }

    private final class RejectRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
        ) {
            completionHandler(nil)
        }
    }
}
#endif
