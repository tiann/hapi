import HapiClient
import HapiProtocol
import HapiUI
import SwiftUI

/// In-conversation full-text search sheet backed by
/// `GET /api/sessions/:id/content-search`.
struct ChatContentSearchSheet: View {
    let api: APIClient
    let sessionId: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.hapiPasteboard) private var pasteboard
    @State private var query = ""
    @State private var matches: [SessionContentMatch] = []
    @State private var total = 0
    @State private var isLoading = false
    @State private var hasSearched = false
    @State private var errorMessage: String?
    @State private var copiedId: String?

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        NavigationStack {
            Group {
                if trimmedQuery.isEmpty {
                    ContentUnavailableView(
                        "Search Conversation",
                        systemImage: "magnifyingglass",
                        description: Text("Find messages across the entire conversation history.")
                    )
                } else if isLoading && matches.isEmpty {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let errorMessage {
                    ContentUnavailableView(
                        "Search Failed",
                        systemImage: "exclamationmark.triangle",
                        description: Text(errorMessage)
                    )
                } else if hasSearched && matches.isEmpty {
                    ContentUnavailableView.search(text: trimmedQuery)
                } else {
                    List {
                        Section {
                            ForEach(matches) { match in
                                matchRow(match)
                            }
                        } header: {
                            Text("\(total, specifier: "%lld") matches")
                        }
                    }
                    .listStyle(.plain)
                }
            }
            .navigationTitle("Find in Conversation")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search messages…"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task(id: trimmedQuery) {
                await runSearch(for: trimmedQuery)
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func matchRow(_ match: SessionContentMatch) -> some View {
        Button {
            pasteboard.copy(match.snippet)
            copiedId = match.id
            Task {
                try? await Task.sleep(for: .seconds(1.2))
                if copiedId == match.id { copiedId = nil }
            }
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Text(match.role == "user" ? String(localized: "You") : String(localized: "Agent"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(match.role == "user" ? Color.accentColor : Color.secondary)
                    Text(Date(timeIntervalSince1970: Double(match.createdAt) / 1000.0)
                        .formatted(.relative(presentation: .named)))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Spacer()
                    if copiedId == match.id {
                        Label("Copied", systemImage: "checkmark")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.green)
                    } else {
                        Text(verbatim: "#\(match.seq)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.tertiary)
                    }
                }
                Text(highlightedSnippet(match.snippet, query: trimmedQuery))
                    .font(.subheadline)
                    .foregroundStyle(.primary)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func runSearch(for term: String) async {
        guard !term.isEmpty else {
            matches = []
            total = 0
            hasSearched = false
            errorMessage = nil
            isLoading = false
            return
        }
        try? await Task.sleep(for: .milliseconds(250))
        guard !Task.isCancelled else { return }
        isLoading = true
        errorMessage = nil
        do {
            let response = try await api.searchSessionContent(sessionId: sessionId, query: term, limit: 100)
            guard !Task.isCancelled else { return }
            matches = response.matches
            total = response.total
            hasSearched = true
            isLoading = false
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            errorMessage = error.localizedDescription
            isLoading = false
        }
    }

    private func highlightedSnippet(_ snippet: String, query: String) -> AttributedString {
        var attributed = AttributedString(snippet)
        guard !query.isEmpty else { return attributed }
        var searchStart = attributed.startIndex
        while searchStart < attributed.endIndex,
              let range = attributed[searchStart...].range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) {
            attributed[range].backgroundColor = Color.accentColor.opacity(0.22)
            attributed[range].inlinePresentationIntent = .stronglyEmphasized
            searchStart = range.upperBound
        }
        return attributed
    }
}
