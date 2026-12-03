import SwiftUI

/// Single selectable option inside `SearchableModelPickerSheet`.
struct ModelPickerOption: Identifiable, Equatable {
    let id: String
    /// `nil` represents the agent/hub default choice.
    let value: String?
    let label: String
    /// Optional raw identifier shown beneath `label` when distinct.
    let detail: String?

    init(value: String?, label: String, detail: String? = nil) {
        self.id = value ?? "__default__"
        self.value = value
        self.label = label
        if let detail, !detail.isEmpty, detail != label {
            self.detail = detail
        } else if let value, !value.isEmpty, value != label {
            self.detail = value
        } else {
            self.detail = nil
        }
    }
}

/// Searchable modal picker for large model catalogs (Claude, Codex, OpenCode, Pi, etc.),
/// shared between `SessionConfigView` and `NewSessionView`.
struct SearchableModelPickerSheet: View {
    let title: LocalizedStringKey
    let options: [ModelPickerOption]
    let selectedValue: String?
    let onSelect: (String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var filtered: [ModelPickerOption] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return options }
        return options.filter { option in
            option.label.localizedCaseInsensitiveContains(trimmed)
                || (option.detail?.localizedCaseInsensitiveContains(trimmed) == true)
                || (option.value?.localizedCaseInsensitiveContains(trimmed) == true)
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if filtered.isEmpty {
                    ContentUnavailableView.search(text: query)
                } else {
                    ForEach(filtered) { option in
                        Button {
                            onSelect(option.value)
                            dismiss()
                        } label: {
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: option.label)
                                        .font(.body)
                                        .foregroundStyle(.primary)
                                    if let detail = option.detail {
                                        Text(verbatim: detail)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer(minLength: 8)
                                if option.value == selectedValue {
                                    Image(systemName: "checkmark")
                                        .font(.body.weight(.semibold))
                                        .foregroundStyle(.tint)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("session-config-model-\(option.value ?? "default")")
                    }
                }
            }
            .listStyle(.plain)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search models…"))
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
