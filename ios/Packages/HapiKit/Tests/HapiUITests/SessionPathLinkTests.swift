import Foundation
import HapiUI
import Testing

/// Session citation links (`/sessions/<id>` explicit + bare autolinks) and
/// `hapi-session://` URL round-trip tests.
@Suite("SessionPathLink")
struct SessionPathLinkTests {
    private func paragraphText(_ node: MarkdownBlockNode) -> AttributedString? {
        if case .paragraph(let text) = node { return text }
        return nil
    }

    private func runs(_ attributed: AttributedString) -> [(text: String, link: URL?)] {
        attributed.runs.map { (String(attributed.characters[$0.range]), $0.link) }
    }

    @Test func urlRoundTripsSessionId() throws {
        let link = SessionPathLink(sessionId: "abc-123-def")
        let url = try #require(link.url)
        #expect(url.scheme == "hapi-session")
        #expect(SessionPathLink(url: url) == link)

        let https = try #require(URL(string: "https://example.com/?id=abc"))
        #expect(SessionPathLink(url: https) == nil)
    }

    @Test func explicitSessionMarkdownLinkRewritesToHapiSession() throws {
        let blocks = MarkdownBlockTree.build(from: "Check [Fix login](/sessions/member-123) for details.")
        let text = try #require(paragraphText(blocks[0]))
        let linked = runs(text).filter { $0.link != nil }
        #expect(linked.count == 1)
        #expect(linked[0].text == "Fix login")
        #expect(SessionPathLink(url: try #require(linked[0].link)) == SessionPathLink(sessionId: "member-123"))
    }

    @Test func bareSessionPathAutolinksWithoutStealingSourceFiles() throws {
        let blocks = MarkdownBlockTree.build(
            from: "See (/sessions/abc-def) and web/src/routes/sessions/chat.tsx for context."
        )
        let text = try #require(paragraphText(blocks[0]))
        let linked = runs(text).compactMap { run -> (String, URL)? in
            guard let link = run.link else { return nil }
            return (run.text, link)
        }
        #expect(linked.count == 2)
        #expect(linked[0].0 == "/sessions/abc-def")
        #expect(SessionPathLink(url: linked[0].1) == SessionPathLink(sessionId: "abc-def"))
        #expect(linked[1].0 == "web/src/routes/sessions/chat.tsx")
        #expect(FilePathLink(url: linked[1].1) == FilePathLink(path: "web/src/routes/sessions/chat.tsx", line: nil))
    }

    @Test func blocksSpoofedInternalSchemesInMarkdown() throws {
        let blocks = MarkdownBlockTree.build(from: "[spoof](hapi-session://?id=victim) and hapi-session://?id=raw")
        let text = try #require(paragraphText(blocks[0]))
        #expect(runs(text).allSatisfy { $0.link == nil })
    }

    @Test func rejectsNonSessionPaths() {
        #expect(MarkdownTransforms.sessionLinkTarget(forExplicitHref: "/settings") == nil)
        #expect(MarkdownTransforms.sessionLinkTarget(forExplicitHref: "https://hapi.run/sessions/abc") == nil)
        #expect(MarkdownTransforms.sessionLinkTarget(forExplicitHref: "routes/sessions/chat.tsx") == nil)
        #expect(MarkdownTransforms.sessionLinkTarget(forExplicitHref: "/app/sessions/sess-1/") == SessionPathLink(sessionId: "sess-1"))
    }
}
