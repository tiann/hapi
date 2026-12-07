import Foundation
import HapiProtocol
import XCTest
@testable import HapiClient

final class QuotaPresentationTests: XCTestCase {
    // MARK: - ConciseErrorSummary

    func testConciseErrorExtractsFirstMeaningfulLineFromStackTrace() {
        let raw = """
        RPC call timed out after 5000ms
            at queryCodexQuota (/Users/dev/hapi/cli/src/agent/agentQuotas.ts:595:17)
            at async Promise.all (index 0)
        """
        let concise = ConciseErrorSummary.concise(raw)
        XCTAssertEqual(concise, "RPC call timed out after 5000ms")
        XCTAssertTrue(ConciseErrorSummary.hasExtraDetail(raw: raw, concise: concise))
    }

    func testConciseErrorExtractsNestedJSONMessage() {
        let raw = """
        {
          "error": {
            "type": "rate_limit_error",
            "message": "Too many requests; retry later."
          }
        }
        """
        let concise = ConciseErrorSummary.concise(raw)
        XCTAssertEqual(concise, "Too many requests; retry later.")
        XCTAssertTrue(ConciseErrorSummary.hasExtraDetail(raw: raw, concise: concise))
    }

    func testConciseErrorExtractsPrefixedJSONMessage() {
        let raw = #"HTTP 429: {"error":{"message":"Quota check rate limited"}}"#
        let concise = ConciseErrorSummary.concise(raw)
        XCTAssertEqual(concise, "HTTP 429: Quota check rate limited")
        XCTAssertTrue(ConciseErrorSummary.hasExtraDetail(raw: raw, concise: concise))
    }

    func testConciseErrorLeavesShortSingleLineUntouched() {
        let raw = "Not signed in to Codex"
        let concise = ConciseErrorSummary.concise(raw)
        XCTAssertEqual(concise, raw)
        XCTAssertFalse(ConciseErrorSummary.hasExtraDetail(raw: raw, concise: concise))
    }

    func testConciseErrorTruncatesLongSingleLineCleanly() {
        let raw = String(repeating: "a", count: 160)
        let concise = ConciseErrorSummary.concise(raw, maxLength: 40)
        XCTAssertEqual(concise.count, 40)
        XCTAssertTrue(concise.hasSuffix("…"))
        XCTAssertTrue(ConciseErrorSummary.hasExtraDetail(raw: raw, concise: concise))
    }

    // MARK: - QuotaPresentation

    func testPartitionAccountsSeparatesHealthyFromUnavailable() {
        let bucket = UsageQuotasResponse.Bucket(
            id: "5h",
            label: "5h window",
            window: "5h",
            remainingPercent: 80,
            usedPercent: 20
        )
        let codexOk = UsageQuotasResponse.Account(agent: .codex, status: "ok", buckets: [bucket])
        let custom = UsageQuotasResponse.Account(agent: .claude, status: "custom_provider", note: "API key")
        let agyErr = UsageQuotasResponse.Account(agent: .agy, status: "error", note: "CLI crashed\nstack...")
        let geminiUnauth = UsageQuotasResponse.Account(agent: .gemini, status: "unauthenticated")

        let partition = QuotaPresentation.partitionAccounts([codexOk, custom, agyErr, geminiUnauth])
        XCTAssertEqual(partition.healthy.map(\.agent), [.codex, .claude])
        XCTAssertEqual(partition.unavailable.map(\.agent), [.agy, .gemini])
    }

    func testPlanWithoutPreferredMachineSeparatesHealthyAndFailingMachines() {
        let bucket = UsageQuotasResponse.Bucket(
            id: "5h",
            label: "5h",
            remainingPercent: 75,
            usedPercent: 25
        )
        let okMachine = UsageQuotasResponse.Machine(
            machineId: "m-ok",
            machineName: "MacBook Pro",
            accounts: [.init(agent: .codex, status: "ok", buckets: [bucket])]
        )
        let failedMachine = UsageQuotasResponse.Machine(
            machineId: "m-err",
            machineName: "Linux Box",
            error: "RPC timed out"
        )
        let oldRunner = UsageQuotasResponse.Machine(
            machineId: "m-old",
            machineName: "Old Runner",
            supported: false
        )

        let plan = QuotaPresentation.plan(machines: [okMachine, failedMachine, oldRunner])
        XCTAssertEqual(plan.primaryMachines.map(\.machineId), ["m-ok"])
        XCTAssertEqual(plan.unavailableMachines.map(\.machineId), ["m-err", "m-old"])
        XCTAssertTrue(plan.otherMachines.isEmpty)
    }

    func testPlanWithPreferredMachineTucksOtherMachinesAndErrorsOutOfPrimaryView() {
        let bucket = UsageQuotasResponse.Bucket(
            id: "5h",
            label: "5h",
            remainingPercent: 60,
            usedPercent: 40
        )
        let current = UsageQuotasResponse.Machine(
            machineId: "m-1",
            machineName: "Mac Studio",
            accounts: [
                .init(agent: .codex, status: "ok", buckets: [bucket]),
                .init(agent: .claude, status: "error", note: "Long error\nline 2")
            ]
        )
        let failingOther = UsageQuotasResponse.Machine(
            machineId: "m-2",
            machineName: "Mini",
            error: "RPC failed"
        )

        let plan = QuotaPresentation.plan(machines: [current, failingOther], preferredMachineId: "m-1")
        XCTAssertEqual(plan.primaryMachines.map(\.machineId), ["m-1"])
        XCTAssertTrue(plan.unavailableMachines.isEmpty)
        XCTAssertEqual(plan.otherMachines.map(\.machineId), ["m-2"])
    }

    func testPlanWithFailingPreferredMachineKeepsCurrentMachineFocusedWithoutDumpingOthers() {
        let currentFailing = UsageQuotasResponse.Machine(
            machineId: "m-1",
            machineName: "Mac Studio",
            error: "RPC timed out"
        )
        let healthyOther = UsageQuotasResponse.Machine(
            machineId: "m-2",
            machineName: "MacBook",
            accounts: [.init(agent: .codex, status: "ok", creditsLabel: "Unlimited credits")]
        )

        let plan = QuotaPresentation.plan(machines: [currentFailing, healthyOther], preferredMachineId: "m-1")
        XCTAssertTrue(plan.primaryMachines.isEmpty)
        XCTAssertEqual(plan.unavailableMachines.map(\.machineId), ["m-1"])
        XCTAssertEqual(plan.otherMachines.map(\.machineId), ["m-2"])
    }
}
