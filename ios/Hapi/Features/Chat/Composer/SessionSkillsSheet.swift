import HapiProtocol
import SwiftUI

/// Searchable skill selector sheet invoked from the chat composer toolbar.
/// Selecting a skill inserts `$skillName ` into the composer, matching Web's
/// skill invocation syntax (`HappyComposer.tsx`).
struct SessionSkillsSheet: View {
    let skills: [SkillSummary]
    let onSelect: (SkillSummary) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var filtered: [SkillSummary] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return skills }
        return skills.filter { skill in
            skill.name.localizedCaseInsensitiveContains(trimmed)
                || (skill.description?.localizedCaseInsensitiveContains(trimmed) == true)
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if filtered.isEmpty {
                    ContentUnavailableView.search(text: query)
                } else {
                    ForEach(filtered, id: \.name) { skill in
                        Button {
                            HapiHaptics.light()
                            onSelect(skill)
                            dismiss()
                        } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(verbatim: "$\(skill.name)")
                                    .font(.subheadline.monospaced().weight(.semibold))
                                    .foregroundStyle(.primary)
                                if let description = skill.description, !description.isEmpty {
                                    Text(description)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(3)
                                }
                            }
                            .padding(.vertical, 2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .listStyle(.plain)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Filter skills…"))
            .navigationTitle("Skills")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
