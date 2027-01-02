import HapiUI
import SwiftUI

let toolTextPageSize = 20_000

/// Character boundaries preserve Unicode exactly; concatenating pages is the
/// original payload, including newlines and trailing whitespace.
func toolTextPages(_ text: String) -> [String] {
    var pages: [String] = []
    var start = text.startIndex
    while start < text.endIndex {
        let end = text.index(start, offsetBy: toolTextPageSize, limitedBy: text.endIndex) ?? text.endIndex
        pages.append(String(text[start..<end]))
        start = end
    }
    return pages
}

struct ToolTextContent: View {
    let language: String?
    let code: String
    var terminal = false
    var isError = false
    var wrap = false

    var body: some View {
        if code.count <= toolTextPageSize {
            if terminal {
                TerminalTextView(text: code, isError: isError)
            } else {
                CodeBlockView(language: language, code: code, wrap: wrap)
            }
        } else {
            PagedToolText(language: language, code: code, terminal: terminal, isError: isError, wrap: wrap)
                .id(code)
        }
    }
}

private struct PagedToolText: View {
    let language: String?
    let code: String
    let terminal: Bool
    let isError: Bool
    let wrap: Bool
    @State private var pages: [String] = []
    @State private var visiblePages = 1
    @Environment(\.hapiPasteboard) private var pasteboard

    var body: some View {
        // Pending approvals must be readable before background pagination finishes.
        let displayed = pages.isEmpty && wrap ? [String(code.prefix(toolTextPageSize))] : Array(pages.prefix(visiblePages))
        LazyVStack(alignment: .leading, spacing: 8) {
            Button("Copy full content", systemImage: "doc.on.doc") { pasteboard.copy(code) }
                .frame(minHeight: 44)
            if displayed.isEmpty { ProgressView() }
            ForEach(Array(displayed.enumerated()), id: \.offset) { _, page in
                if terminal {
                    TerminalTextView(text: page, isError: isError)
                } else {
                    CodeBlockView(language: language, code: page, wrap: wrap)
                }
            }
            if visiblePages < pages.count {
                Text(String(format: String(localized: "Showing %lld of %lld parts"),
                            Int64(visiblePages), Int64(pages.count)))
                    .font(.footnote).foregroundStyle(.secondary)
                Button("Load more content") { visiblePages += 1 }
                    .frame(minHeight: 44)
            }
        }
        .task(id: code) {
            let code = code
            let next = await Task.detached(priority: .userInitiated) { toolTextPages(code) }.value
            guard !Task.isCancelled else { return }
            pages = next
        }
    }
}
