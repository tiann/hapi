import HapiUI
import SwiftUI
import UIKit
import XCTest
@testable import Hapi

/// Table rows must grow with cells that wrap at the column width cap,
/// instead of keeping a one-line height while the text overflows below.
@MainActor
final class MarkdownTableLayoutTests: XCTestCase {
    private static let longCell = String(
        repeating: "键盘推动布局：先在 gallery 里加一个会被键盘推起的输入框，再对齐 frame 与通知。",
        count: 3
    )

    private static let sample = """
    第二轮已派出，候选 1、2、4、5 分给原来的三个成员。

    | 成员 | 这一轮做什么 |
    | --- | --- |
    | [UIKit gallery 成员](https://example.com) | **1 键盘推动布局**：\(longCell) |
    | [UIKit 应用成员](https://example.com) | **2 根页面空导航栏多占 54 pt**(What's New)：通知面、连带 Aidoku History 和 Settings。 |
    | [SwiftUI 成员](https://example.com) | 短 |

    两点说明：

    - **键盘的范围**：只对齐应用能观察到的东西（frame、通知、layout guide、inset）。键盘自身的按键绘制不做。
    - **可能的冲突**：应用成员和 SwiftUI 成员都可能碰 UIKit 的导航栏代码。
      - 嵌套：合并时由我处理。
    - [x] 已确认 checkbox item

    9. 第九项（两位数标记要对齐）
    10. 第十项，换行很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长的一行
    11. 第十一项
    """

    private func host(_ markdown: String, width: CGFloat, theme: HapiTheme = .dark,
                      topInset: CGFloat = 0) -> UIHostingController<some View> {
        UIHostingController(rootView: MarkdownView(markdown: markdown)
            .padding(.horizontal, 16)
            .padding(.top, topInset)
            .frame(width: width, alignment: .leading)
            .background(theme.background)
            .hapiTypography()
            .hapiTheme(theme)
            .environment(\.colorScheme, theme.isDark ? .dark : .light)
            .ignoresSafeArea())
    }

    private func height(_ markdown: String, width: CGFloat) -> CGFloat {
        host(markdown, width: width).sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height
    }

    func testRowsGrowWithCellsWrappedAtTheColumnCap() {
        let table = { (cell: String) in "| A | B |\n| --- | --- |\n| x | \(cell) |" }
        let short = height(table("短"), width: 390)
        let long = height(table(Self.longCell), width: 390)
        // ~110 CJK characters wrap to 6+ lines inside the 300 pt column.
        XCTAssertGreaterThan(long - short, 80, "A wrapped cell must make its row taller")
    }

    /// Opt-in specimen: `TEST_RUNNER_HAPI_MARKDOWN_CAPTURE=/tmp/…`.
    func testCaptureTableAndListSpecimen() async throws {
        let path = ProcessInfo.processInfo.environment["HAPI_MARKDOWN_CAPTURE"]
        try XCTSkipIf(path == nil, "Opt in with TEST_RUNNER_HAPI_MARKDOWN_CAPTURE=/tmp/…")
        let directory = URL(fileURLWithPath: try XCTUnwrap(path), isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        // Accessibility sizes are covered by TypographySnapshotTests, which
        // hosts the transcript in a scroll view like the chat screen does.
        for (name, theme) in [("markdown-dark", HapiTheme.dark), ("markdown-light", HapiTheme.light)] {
            let width: CGFloat = 390
            let controller = host(Self.sample, width: width, theme: theme, topInset: 60)
            let size = controller.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude))
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(origin: .zero, size: CGSize(width: width, height: ceil(size.height) + 32))
            window.rootViewController = controller
            window.makeKeyAndVisible()
            defer { window.isHidden = true }
            controller.view.frame = window.bounds
            controller.view.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(250))
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent(name + ".png"))
        }
    }
}
