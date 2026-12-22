import HapiClient
import HapiProtocol
import SwiftUI

struct UsageQuotasSection: View {
    let api: APIClient
    /// When opened from a chat session, scope the primary view to that
    /// session's machine and tuck other machines into a collapsed disclosure.
    var preferredMachineId: String? = nil

    @State private var response: UsageQuotasResponse?
    @State private var error: String?
    @State private var canRefresh = true
    @State private var isLoading = false

    var body: some View {
        DashboardCard {
            HStack {
                Text("CLI account quotas")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if isLoading {
                    ProgressView()
                        .accessibilityLabel("Loading quotas")
                } else if canRefresh {
                    Button {
                        Task { await load(refresh: true) }
                    } label: {
                        Label("Refresh quotas", systemImage: "arrow.clockwise")
                            .labelStyle(.iconOnly)
                            .frame(minWidth: 44, minHeight: 44)
                    }
                }
            }
            if let error {
                ExpandableQuotaNote(raw: error)
            }
            if let response {
                let plan = QuotaPresentation.plan(
                    machines: response.machines,
                    preferredMachineId: preferredMachineId
                )
                if error != nil && !plan.isEmpty {
                    Text("Last loaded quotas").font(.caption).foregroundStyle(.secondary)
                }
                if plan.isEmpty && error == nil {
                    Text("No online machines reported CLI accounts.")
                        .foregroundStyle(.secondary)
                }
                let showMachineHeader = response.machines.count > 1 || preferredMachineId != nil
                ForEach(plan.primaryMachines, id: \.machineId) { machine in
                    machineSection(machine, showHeader: showMachineHeader || machine.error?.isEmpty == false)
                }
                if !plan.unavailableMachines.isEmpty {
                    if plan.primaryMachines.isEmpty {
                        ForEach(plan.unavailableMachines, id: \.machineId) { machine in
                            unavailableMachineRow(machine, showHeader: showMachineHeader || plan.unavailableMachines.count > 1)
                        }
                    } else {
                        DisclosureGroup {
                            VStack(alignment: .leading, spacing: 10) {
                                ForEach(plan.unavailableMachines, id: \.machineId) { machine in
                                    unavailableMachineRow(machine, showHeader: true)
                                }
                            }
                            .padding(.top, 6)
                        } label: {
                            unavailableMachinesLabel(count: plan.unavailableMachines.count)
                        }
                        .tint(.secondary)
                    }
                }
                if !plan.otherMachines.isEmpty {
                    let otherPlan = QuotaPresentation.plan(machines: plan.otherMachines, preferredMachineId: nil)
                    DisclosureGroup {
                        VStack(alignment: .leading, spacing: 12) {
                            ForEach(otherPlan.primaryMachines, id: \.machineId) { machine in
                                machineSection(machine, showHeader: true)
                            }
                            if !otherPlan.unavailableMachines.isEmpty {
                                if otherPlan.primaryMachines.isEmpty {
                                    ForEach(otherPlan.unavailableMachines, id: \.machineId) { machine in
                                        unavailableMachineRow(machine, showHeader: true)
                                    }
                                } else {
                                    DisclosureGroup {
                                        VStack(alignment: .leading, spacing: 10) {
                                            ForEach(otherPlan.unavailableMachines, id: \.machineId) { machine in
                                                unavailableMachineRow(machine, showHeader: true)
                                            }
                                        }
                                        .padding(.top, 6)
                                    } label: {
                                        unavailableMachinesLabel(count: otherPlan.unavailableMachines.count)
                                    }
                                    .tint(.secondary)
                                }
                            }
                        }
                        .padding(.top, 6)
                    } label: {
                        otherMachinesLabel(count: plan.otherMachines.count)
                    }
                    .tint(.secondary)
                }
            }
        }
        .font(.subheadline)
        .task { await load(refresh: false) }
    }

    @ViewBuilder
    private func machineSection(_ machine: UsageQuotasResponse.Machine, showHeader: Bool) -> some View {
        let label = machine.machineName.isEmpty ? machine.machineId : machine.machineName
        let partition = QuotaPresentation.partitionAccounts(machine.visibleAccounts)
        let machineError = machine.error?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasMachineError = machineError?.isEmpty == false

        VStack(alignment: .leading, spacing: 10) {
            if showHeader {
                Text(verbatim: label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            ForEach(partition.healthy, id: \.agent) { account in
                accountRow(account)
            }
            let issueCount = partition.unavailable.count + (hasMachineError ? 1 : 0)
            if issueCount > 0 {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 8) {
                        if let machineError, !machineError.isEmpty {
                            ExpandableQuotaNote(raw: machineError)
                        }
                        ForEach(partition.unavailable, id: \.agent) { account in
                            unavailableAccountRow(account)
                        }
                    }
                    .padding(.top, 6)
                } label: {
                    unavailableAccountsLabel(count: issueCount)
                }
                .tint(.secondary)
            }
        }
    }

    @ViewBuilder
    private func unavailableMachineRow(_ machine: UsageQuotasResponse.Machine, showHeader: Bool) -> some View {
        let label = machine.machineName.isEmpty ? machine.machineId : machine.machineName
        VStack(alignment: .leading, spacing: 6) {
            if QuotaPresentation.isRunnerUnsupported(machine) {
                Text("\(label): Update the runner to view quotas.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                if showHeader {
                    Text(verbatim: label)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                }
                if let machineError = machine.error, !machineError.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    ExpandableQuotaNote(raw: machineError)
                }
                let partition = QuotaPresentation.partitionAccounts(machine.visibleAccounts)
                ForEach(partition.unavailable, id: \.agent) { account in
                    unavailableAccountRow(account)
                }
            }
        }
    }

    private func unavailableAccountRow(_ account: UsageQuotasResponse.Account) -> some View {
        let name = account.agent.isKnown ? account.agent.displayLabel : account.agent.rawValue
        let note = statusNote(account) ?? String(localized: "Quota unavailable")
        return VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: name)
                .font(.caption.weight(.medium))
            ExpandableQuotaNote(raw: note)
        }
    }

    private func unavailableAccountsLabel(count: Int) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.circle")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(
                count == 1
                    ? String(localized: "1 unavailable")
                    : String(format: String(localized: "%lld unavailable"), Int64(count))
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private func unavailableMachinesLabel(count: Int) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.circle")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(
                count == 1
                    ? String(localized: "1 machine unavailable")
                    : String(format: String(localized: "%lld machines unavailable"), Int64(count))
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private func otherMachinesLabel(count: Int) -> some View {
        Text(
            count == 1
                ? String(localized: "1 other machine")
                : String(format: String(localized: "%lld other machines"), Int64(count))
        )
        .font(.caption)
        .foregroundStyle(.secondary)
    }

    private func accountRow(_ account: UsageQuotasResponse.Account) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(account.agent.isKnown ? account.agent.displayLabel : account.agent.rawValue)
                .font(.subheadline.weight(.medium))
            let detail = [account.accountLabel, account.planLabel, account.creditsLabel]
                .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            if !detail.isEmpty {
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
            ForEach(account.buckets, id: \.id) { bucket in
                let pace = QuotaPace.evaluate(bucket)
                VStack(alignment: .leading, spacing: 4) {
                    Text(bucket.label)
                    Text("\(Int(bucket.remainingPercent.rounded()))% remaining · \(Int(bucket.usedPercent.rounded()))% used")
                        .font(.caption)
                    ProgressView(value: min(100, max(0, bucket.remainingPercent)), total: 100)
                        .accessibilityHidden(true)
                    HStack(spacing: 6) {
                        if let reset = bucket.resetDate {
                            Text("Resets \(reset.formatted(.dateTime.month(.abbreviated).day().hour().minute()))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        paceTag(pace)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            if let note = statusNote(account) {
                ExpandableQuotaNote(raw: note)
            }
        }
    }

    @ViewBuilder
    private func paceTag(_ pace: QuotaPace) -> some View {
        switch pace {
        case .unknown:
            EmptyView()
        case .onTrack:
            Text("On track")
                .font(.caption2.weight(.medium))
                .foregroundStyle(.green)
        case .tight:
            Text("Pace: tight")
                .font(.caption2.weight(.medium))
                .foregroundStyle(.orange)
        case .runsOut(let date):
            Text("Runs out \(date.formatted(.dateTime.month(.abbreviated).day().hour().minute()))")
                .font(.caption2.weight(.medium))
                .foregroundStyle(.orange)
        case .reached:
            Text("Limit reached")
                .font(.caption2.weight(.medium))
                .foregroundStyle(.red)
        }
    }

    private func statusNote(_ account: UsageQuotasResponse.Account) -> String? {
        if let note = account.note, !note.isEmpty { return note }
        switch account.status {
        case "unauthenticated": return String(localized: "Not signed in")
        case "custom_provider": return String(localized: "Custom endpoint / API key")
        case "ok" where !account.buckets.isEmpty || account.creditsLabel?.isEmpty == false: return nil
        default: return String(localized: "Quota unavailable")
        }
    }

    @MainActor
    private func load(refresh: Bool) async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        error = nil
        do {
            let fresh = try await api.usageQuotas(refresh: refresh)
            try Task.checkCancellation()
            response = fresh
            canRefresh = true
        } catch {
            guard !Task.isCancelled else { return }
            let status = (error as? APIError)?.status
            let authError = error as? AuthError
            if status == 401 || authError == .notPaired || authError == .reauthenticationRequired {
                response = nil
                canRefresh = false
                self.error = String(localized: "Not signed in")
                return
            }
            switch status {
            case 403:
                response = nil
                canRefresh = false
                self.error = String(localized: "Only the hub owner can view CLI account quotas.")
            case 404:
                response = nil
                canRefresh = true
                self.error = String(localized: "Update the hub to view CLI account quotas.")
            default:
                self.error = error.localizedDescription
            }
        }
    }
}

/// Concise quota error/status note with tap-to-expand raw diagnostics only
/// when the original message carries multi-line or truncated detail.
private struct ExpandableQuotaNote: View {
    let raw: String
    @State private var isExpanded = false

    var body: some View {
        let concise = ConciseErrorSummary.concise(raw)
        let display = concise.isEmpty ? raw : concise
        let hasMore = ConciseErrorSummary.hasExtraDetail(raw: raw, concise: display)

        if hasMore {
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: display)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(
                    isExpanded
                        ? String(localized: "Hide full details")
                        : String(localized: "Show full details")
                )

                if isExpanded {
                    Text(verbatim: raw.trimmingCharacters(in: .whitespacesAndNewlines))
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                        .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 8))
                }
            }
        } else {
            Text(verbatim: display)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
