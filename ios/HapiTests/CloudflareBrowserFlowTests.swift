import HapiClient
import XCTest
@testable import Hapi

@MainActor
final class CloudflareBrowserFlowTests: XCTestCase {
    func testClosingBrowserBeforeTransferCompletesStillAppliesToken() async throws {
        let flow = CloudflareBrowserFlow()
        let applied = expectation(description: "The pending credential was applied")
        flow.start { credential in
            guard case .applicationToken(let token) = credential else {
                XCTFail("Expected the encrypted-transfer application token")
                return
            }
            XCTAssertEqual(token, "new-application-token")
            applied.fulfill()
        } fetchCredential: { id in
            flow.browserClosed(for: id)
            XCTAssertTrue(flow.isFinishing)
            await Task.yield()
            try Task.checkCancellation()
            return .applicationToken("new-application-token")
        }
        await fulfillment(of: [applied], timeout: 2)
        XCTAssertFalse(flow.isRunning)
        XCTAssertNil(flow.error)
    }

    func testHubVerificationFailureIsReported() async {
        let flow = CloudflareBrowserFlow()
        let verification = expectation(description: "The hub was asked to verify the candidate")
        flow.start { _ in
            XCTAssertTrue(flow.isFinishing)
            verification.fulfill()
            throw CloudflareSignInFailure.verification
        } fetchCredential: { _ in .applicationToken("candidate-token") }

        await fulfillment(of: [verification], timeout: 2)
        XCTAssertFalse(flow.isRunning)
        XCTAssertEqual(flow.error, CloudflareSignInFailure.verification.localizedDescription)
    }

    func testClosingBrowserWithoutATokenTimesOutAndAllowsRetry() async throws {
        let flow = CloudflareBrowserFlow()
        let stopped = expectation(description: "The transfer stops after the grace period")
        flow.start { _ in
            XCTFail("An incomplete sign-in must not apply a token")
        } fetchCredential: { id in
            flow.browserClosed(for: id, gracePeriod: .zero)
            do {
                try await Task.sleep(for: .seconds(30))
            } catch {
                stopped.fulfill()
                throw error
            }
            return .applicationToken("")
        }
        await fulfillment(of: [stopped], timeout: 2)
        XCTAssertFalse(flow.isRunning)
        XCTAssertNotNil(flow.error)
    }
}
