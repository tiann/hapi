import HapiClient
import HapiProtocol
import SwiftUI

/// Browse and import local CLI transcripts (Claude, Codex, Cursor, OpenCode, Pi)
/// from an online runner machine into HAPI, then jump straight into the session.
struct ImportLocalSessionSheet: View {
    let session: HubSession
    let onImported: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var selectedSource: LocalSessionSource = .claude
    @State private var selectedMachineId: String?
    @State private var query = ""
    @State private var sessions: [LocalSessionSummaryItem] = []
    @State private var isLoading = false
    @State private var importingId: String?
    @State private var errorMessage: String?

    private var onlineMachines: [Machine] {
        session.machineStore.machines.filter(\.active)
    }

    private var filteredSessions: [LocalSessionSummaryItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let sorted = sessions.sorted { $0.modifiedAt > $1.modifiedAt }
        guard !trimmed.isEmpty else { return sorted }
        return sorted.filter { item in
            item.displayTitle.localizedCaseInsensitiveContains(trimmed)
                || (item.cwd?.localizedCaseInsensitiveContains(trimmed) == true)
                || (item.lastUserMessage?.localizedCaseInsensitiveContains(trimmed) == true)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                controlsBar
                Divider()
                content
            }
            .navigationTitle("Import Local Session")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Filter local sessions…"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await loadSessions() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(isLoading || onlineMachines.isEmpty)
                    .accessibilityLabel("Refresh")
                }
            }
            .onAppear {
                if selectedMachineId == nil {
                    selectedMachineId = onlineMachines.first?.id
                }
            }
            .task(id: "\(selectedSource.rawValue)|\(selectedMachineId ?? "")") {
                await loadSessions()
            }
        }
        .presentationDetents([.large])
    }

    private var controlsBar: some View {
        VStack(spacing: 8) {
            Picker("Agent", selection: $selectedSource) {
                ForEach(LocalSessionSource.allCases) { source in
                    Text(verbatim: source.displayName).tag(source)
                }
            }
            .pickerStyle(.segmented)

            if onlineMachines.count > 1 {
                HStack {
                    Text("Machine")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Picker("Machine", selection: Binding(
                        get: { selectedMachineId ?? onlineMachines.first?.id ?? "" },
                        set: { selectedMachineId = $0 }
                    )) {
                        ForEach(onlineMachines, id: \.id) { machine in
                            Text(verbatim: machineLabel(machine)).tag(machine.id)
                        }
                    }
                    .pickerStyle(.menu)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    @ViewBuilder
    private var content: some View {
        if onlineMachines.isEmpty {
            ContentUnavailableView(
                "No Online Machines",
                systemImage: "desktopcomputer.trianglebadge.exclamationmark",
                description: Text("Connect a runner machine to browse and import local CLI sessions.")
            )
        } else if isLoading && sessions.isEmpty {
            ProgressView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let errorMessage, sessions.isEmpty {
            ContentUnavailableView(
                "Unavailable",
                systemImage: "exclamationmark.triangle",
                description: Text(errorMessage)
            )
        } else if filteredSessions.isEmpty {
            ContentUnavailableView(
                "No Local Sessions",
                systemImage: "tray",
                description: Text("No local \(selectedSource.displayName) sessions were found on this machine.")
            )
        } else {
            List {
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
                ForEach(filteredSessions) { item in
                    sessionRow(item)
                }
            }
            .listStyle(.plain)
        }
    }

    private func sessionRow(_ item: LocalSessionSummaryItem) -> some View {
        let isImporting = importingId == item.id
        return Button {
            importItem(item)
        } label: {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(verbatim: item.displayTitle)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.primary)
                            .lineLimit(2)
                        if item.hapiSessionId != nil {
                            Text("Imported")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(.tint.opacity(0.14), in: Capsule())
                                .foregroundStyle(.tint)
                        }
                    }
                    HStack(spacing: 6) {
                        if let dir = item.directoryName {
                            Text(verbatim: dir)
                                .lineLimit(1)
                        }
                        if let count = item.messageCount {
                            Text(verbatim: "·")
                            Text("\(count, specifier: "%lld") msgs")
                        }
                        Text(verbatim: "·")
                        Text(item.modifiedDate.formatted(.relative(presentation: .named)))
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                Spacer(minLength: 4)
                if isImporting {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: item.hapiSessionId == nil ? "square.and.arrow.down" : "arrow.right.circle")
                        .foregroundStyle(.tint)
                }
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(importingId != nil)
    }

    private func machineLabel(_ machine: Machine) -> String {
        if let name = machine.metadata?.displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return machine.metadata?.host ?? String(machine.id.prefix(8))
    }

    private func loadSessions() async {
        guard !onlineMachines.isEmpty else {
            sessions = []
            return
        }
        let machineId = selectedMachineId ?? onlineMachines.first?.id
        isLoading = true
        errorMessage = nil
        do {
            let response = try await session.api.listLocalSessions(source: selectedSource, machineId: machineId)
            guard !Task.isCancelled else { return }
            if response.success {
                sessions = response.sessions ?? []
                errorMessage = nil
            } else {
                sessions = []
                errorMessage = response.error ?? String(localized: "Failed to load local sessions")
            }
            isLoading = false
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            sessions = []
            errorMessage = error.localizedDescription
            isLoading = false
        }
    }

    private func importItem(_ item: LocalSessionSummaryItem) {
        guard importingId == nil else { return }
        importingId = item.id
        errorMessage = nil
        let source = selectedSource
        let machineId = selectedMachineId ?? onlineMachines.first?.id
        Task {
            defer { importingId = nil }
            do {
                let response = try await session.api.importLocalSessions(
                    source: source,
                    sessionIds: [item.id],
                    machineId: machineId,
                    cwd: item.cwd
                )
                if let targetId = response.firstImportedSessionId ?? item.hapiSessionId {
                    HapiHaptics.success()
                    try? await session.sessionStore.refresh()
                    dismiss()
                    onImported(targetId)
                } else {
                    errorMessage = response.firstErrorMessage ?? String(localized: "Failed to import session")
                }
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}
