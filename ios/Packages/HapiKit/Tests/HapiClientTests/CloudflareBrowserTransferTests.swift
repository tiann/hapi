#if canImport(Sodium) && canImport(Security)
import Foundation
@testable import HapiClient
import Sodium
import Testing

@Suite("Cloudflare application-only browser transfer")
struct CloudflareBrowserTransferTests {
    private let hub = URL(string: "https://hub.example")!
    // Signed offline fixtures verified against the fixed test clock.
    private let metadata = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImZpeHR1cmUifQ.eyJ0eXBlIjoibWF0Y2giLCJob3N0bmFtZSI6Imh1Yi5leGFtcGxlIiwiYXVkIjoiaHViLWFwcCIsImF1dGhfZG9tYWluIjoiZml4dHVyZS5jbG91ZGZsYXJlYWNjZXNzLmNvbSIsImlhdCI6MTgwMDAwMDAwMH0.M4Wsud0cJml90peMTT-fJxdfb39MFyNLgWs14a7gMvC9wqsq6NWmY6k_aXWgm_8bXOX9AAXnnGTTIR1r6akgz8lw3VVbGL6XFtme_bFT8fj8Wu0HPnYBVMsFpyN496PUsgGdmY_FKk36v3U4xv-lEyMoVpcueeLvnflmmoFooiojuIv4HDMapNqxl9jkQ9uzTThMsNqa7dNBohQkyMrMSTq4egRidazjSXnhflPFGnJKdffQ6fz6MDGeTICSrYEGdVjdPEtRU9tUI7bSE6s5yRWOY8vKnbxIcCqc_oM-m8Z3TyEDjnh6bzpEkEzhFeXm9vrtOLwJ90HQ9zv9q2_LuQ"
    private let application = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImZpeHR1cmUifQ.eyJ0eXBlIjoiYXBwIiwiaXNzIjoiaHR0cHM6Ly9maXh0dXJlLmNsb3VkZmxhcmVhY2Nlc3MuY29tIiwiYXVkIjpbImh1Yi1hcHAiXSwiZXhwIjoxODAwMDg2NDAwfQ.s5yXG2eNQtjGMb408Dkvj1ourv30tXgiYOedEq0D0Y8jlj9jiVWQOuWoWRcLgu2_bfk0Yw3yifnoL0NSZkD-hwqWsDvsYUaMVxXrdlyFyHtlejuXUxWjM6c09lXOgLXYvE0EzUdqZarnTh_nHLVeJ5HO4n5wJvRNDeFrOu11ekotURLWmD0-pZKAPU380RBqT1pFYwKNX7rCu91kV58bThfg50RfbfM9GM1ei03h_qmGzMi1-rk2Qdz-_R7stiS6EJXdMrLPGOEpOuze06hy5ur37gFBHJEw1DUhH9bl87wGOgF_vUb4uwdQF2aJRWQDMJREpXxrMg6bCQYJet3vgA"
    private let certificates = #"{"public_certs":[{"kid":"fixture","cert":"MIIC+DCCAeCgAwIBAgIUc4TbwfXpRI4/eLMoSiqwrIkxH7YwDQYJKoZIhvcNAQELBQAwHDEaMBgGA1UEAwwRSEFQSSBvZmZsaW5lIHRlc3QwHhcNMjYxMTI5MjIwMTQ5WhcNMzYxMTI2MjIwMTQ5WjAcMRowGAYDVQQDDBFIQVBJIG9mZmxpbmUgdGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALvPiVaI4dq/BbqYONNN1Vhps4HTQ8bjlGHL7S9E4EoUIqFxyetwXhpRFbotee4SqVe2KAq1uhCX1MepdCvCABaWatF/1Asg3VjW9VPJMZ5YQTLhyXCOUgTrLiN3WBRVFDMBpeodGOGVRxm+at5mY53bn5ZwTXNlu0yaqHrFTtbKTbSMqxhyiMYjmeGgi5nyyzKlCtZykjr94bcAMfkh2NY2zqKCBlox8tzlBbjDPbArNt+TkZ86tIrZE0TXKIJf5qcapPZ0dvIg6eV5XJQ5OR1oes7SAwyIjS8y9pKC7PpEeKzWszEaJbqpPDXmK0l4l1xDwrMpqGaLM4MmxpIdS7cCAwEAAaMyMDAwHQYDVR0OBBYEFAmeGH5ZYwFLIrLjDQ+bZUn7TdhfMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAIAuTKzy+qqLS+XQixfPG8m0pxHH1SPsVAtnAvSbVqrHG1UjTVOkEXgBORZB4tLqcF411v7/jyEEHS438zRPmXZBGYAw1a41oT+fIAWOxj9I+EJTokMrMtWZit5/k7IsBo4aalU93y4Z6HxSHVQRsUu5X1np36bBAIWXK9ZSS3+WV409yLbBzOcwfnBlkL4w/oT2xdXGfLNMgXDyYP1Qk4Os4yf6gIHf4AnHvf3i1GEaDX3nsJrWp2cx44zm19lI9zOPzoShIazrYTCVvNPgodx31Js1L0ptLSWwRkD3GkZ5L4u0U89VFc/hKkyHjyVzKNOpuWWYrUL4ayKBW3d17fQ="}]}"#

    @Test(arguments: [false, true], [false, true])
    func decryptsAndVerifiesOnlyTheApplicationToken(jsonEnvelope: Bool, rootOnly: Bool) async throws {
        let http = RecordingPerformer()
        if rootOnly { await http.enqueue(status: 401) }
        await http.enqueue(headers: ["Cf-Access-Metadata": metadata])
        await http.enqueue(json: certificates)
        let client = CloudflareBrowserLogin(performer: http, now: { Date(timeIntervalSince1970: 1_800_000_000) })
        let attempt = try await client.prepare(hubURL: hub)
        let query = try #require(URLComponents(url: attempt.authorizationURL, resolvingAgainstBaseURL: false)?.queryItems)
        let callbackURL = try #require(query.first { $0.name == "redirect_url" }?.value)
        let resource = try #require(URL(string: callbackURL))
        #expect(resource.host == hub.host)
        #expect(resource.path == (rootOnly ? hub.path : "/api/sessions"))
        #expect(attempt.authorizationURL.path == "/cdn-cgi/access/cli")
        let probes = await http.requests.filter { $0.httpMethod == "HEAD" }
        #expect(probes.compactMap { $0.url?.path } == (rootOnly ? ["/api/sessions", hub.path] : ["/api/sessions"]))
        #expect(probes.allSatisfy { $0.value(forHTTPHeaderField: "Cf-Access-Metadata-Request") == "true" })
        #expect(!query.contains { $0.name == "send_org_token" })
        let encodedKey = try #require(query.first { $0.name == "token" }?.value)
        let publicKey = try #require(Data(cloudflareBase64URL: encodedKey))
        let box = Sodium().box
        let sender = try #require(box.keyPair())
        let payload = jsonEnvelope ? try JSONEncoder().encode(["app_token": application]) : Data(application.utf8)
        let ciphertext: [UInt8] = try #require(box.seal(message: Array(payload), recipientPublicKey: Array(publicKey),
                                                       senderSecretKey: sender.secretKey))
        await http.enqueue(json: Data(ciphertext).base64EncodedString(),
                           headers: ["Service-Public-Key": Data(sender.publicKey).base64EncodedString()])
        await http.enqueue(json: certificates)

        #expect(try await client.finish(attempt) == application)
    }
}
#endif
