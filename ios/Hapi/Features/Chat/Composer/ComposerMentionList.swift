import HapiClient
import SwiftUI

struct ComposerMentionList: View {
    let suggestions: [ComposerMentionSuggestion]
    let surface: Color
    var highlightedIndex: Int? = nil
    let onSelect: (ComposerMentionSuggestion) -> Void
    @ScaledMetric(relativeTo: .body) private var rowHeight: CGFloat = 58

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(suggestions.enumerated()), id: \.element.id) { index, suggestion in
                        let isHighlighted = highlightedIndex == index
                        Button { onSelect(suggestion) } label: {
                            HStack(spacing: 10) {
                                Image(systemName: suggestion.source == .file ? "doc" : "bubble.left.and.bubble.right")
                                    .foregroundStyle(.secondary)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: suggestion.label)
                                        .font(.body)
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    HStack(spacing: 4) {
                                        if case .session(let active) = suggestion.source {
                                            Text("Session")
                                            Text(verbatim: "·")
                                            if active { Text("Active"); Text(verbatim: "·") }
                                        }
                                        Text(verbatim: suggestion.detail)
                                    }
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                }
                                Spacer(minLength: 0)
                            }
                            .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
                            .padding(.horizontal, 12)
                            .background(isHighlighted ? Color.accentColor.opacity(0.14) : Color.clear)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .id(suggestion.id)
                        .accessibilityIdentifier("composer.mention.\(suggestion.id)")
                    }
                }
            }
            .onChange(of: highlightedIndex) { _, next in
                guard let next, suggestions.indices.contains(next) else { return }
                proxy.scrollTo(suggestions[next].id, anchor: .center)
            }
        }
        .frame(height: min(CGFloat(suggestions.count), 4) * rowHeight)
        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(surface))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .shadow(color: .black.opacity(0.06), radius: 6, y: 2)
        .accessibilityIdentifier("composer.mentions")
    }
}
