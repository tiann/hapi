import Foundation
import Testing
@testable import HapiProtocol

/// Port parity with Android `DisplayLinksHrefTest` / shared `isDisplayableHttpHref`.
@Suite("Display-links href validation")
struct DisplayLinksHrefTests {
    @Test func rejectsUnencodedPathBrackets() {
        #expect(!isDisplayableHttpHref("https://example.com/reports/[draft].pdf"))
        #expect(isDisplayableHttpHref("https://example.com/reports/%5Bdraft%5D.pdf"))
    }

    @Test func acceptsBracketedIpv6Hosts() {
        #expect(isDisplayableHttpHref("http://[2001:db8::1]:3000/report"))
        #expect(isDisplayableHttpHref("http://[::1]/"))
        #expect(!isDisplayableHttpHref("http://[2001:db8::1]:3000/reports/[draft].pdf"))
    }

    @Test func acceptsUnescapedSpacesLikeWeb() {
        #expect(isDisplayableHttpHref("https://example.com/report Q3.pdf"))
    }

    @Test func keepsTrailingNonBreakingSpaceDisplayable() {
        #expect(isDisplayableHttpHref("https://example.com/report\u{00A0}"))
        #expect(isDisplayableHttpHref("  https://example.com/report\u{00A0}  "))
        #expect("  https://example.com/report\u{00A0}  ".displayLinkHrefPaddingStripped == "https://example.com/report\u{00A0}")
    }

    @Test func rejectsJavascriptScheme() {
        #expect(!isDisplayableHttpHref("javascript:alert(1)"))
    }

    @Test func rejectsAsciiControlsInHref() {
        #expect(!isDisplayableHttpHref("https://example.com:8\t0/path"))
        #expect(!isDisplayableHttpHref("https://example.com/a\nb"))
        #expect(!isDisplayableHttpHref("https://example.com/path\u{0085}"))
    }

    @Test func rejectsSameSchemeRelativeWithoutAuthority() {
        #expect(!isDisplayableHttpHref("https:example.com/report"))
    }

    @Test func rejectsEmptyAuthorityExtraSlash() {
        #expect(!isDisplayableHttpHref("https:///example.com/report"))
    }

    @Test func rejectsMultiAtAuthoritiesThatAndroidCannotHostParse() {
        #expect(!isDisplayableHttpHref("https://alex@example.net@example.com/report"))
        #expect(!isDisplayableHttpHref("https://user name@realm@example.com/report"))
        #expect(isDisplayableHttpHref("https://user:pass@example.com/report"))
        #expect(isDisplayableHttpHref("https://example.com/report Q3.pdf"))
    }

    @Test func rejectsRawBackslashInPath() {
        #expect(!isDisplayableHttpHref("https://example.com/reports\\q3.pdf"))
    }

    @Test func rejectsIncompletePercentEscapes() {
        #expect(!isDisplayableHttpHref("https://example.com/reports/100% done"))
        #expect(!isDisplayableHttpHref("https://example.com/reports/100%"))
        #expect(!isDisplayableHttpHref("https://example.com/reports/%2"))
        #expect(!isDisplayableHttpHref("https://example.com/reports/%zz"))
        #expect(isDisplayableHttpHref("https://example.com/reports/%5Bdraft%5D.pdf"))
    }

    @Test func rejectsRawQueryBraces() {
        #expect(!isDisplayableHttpHref("http://example.com/?q={summary}"))
        #expect(isDisplayableHttpHref("http://example.com/?q=%7Bsummary%7D"))
        #expect(!isDisplayableHttpHref("https://example.com/path/{id}"))
        #expect(isDisplayableHttpHref("https://example.com/path/%7Bid%7D"))
    }

    @Test func rejectsRawQueryPipesAndDelims() {
        #expect(!isDisplayableHttpHref("http://example.com/?fields=title|author"))
        #expect(isDisplayableHttpHref("http://example.com/?fields=title%7Cauthor"))
        #expect(!isDisplayableHttpHref("http://example.com/?q=a^b"))
        #expect(isDisplayableHttpHref("http://example.com/?q=a%5Eb"))
    }
}
