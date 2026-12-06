import XCTest
@testable import V4iOS

final class MarkdownTests: XCTestCase {
    func testBlocksAreSplitByStructure() {
        let source = """
        # Plan
        Some **bold** text
        on two lines.

        - one
        - two
          continued
        1. first
        2) second

        > quoted

        ```swift
        let x = 1

        print(x)
        ```
        ---
        """
        XCTAssertEqual(MarkdownBlock.parse(source), [
            .heading(level: 1, text: "Plan"),
            .paragraph("Some **bold** text\non two lines."),
            .bullets(["one", "two continued"]),
            .numbered(["first", "second"]),
            .quote("quoted"),
            .code(language: "swift", text: "let x = 1\n\nprint(x)"),
            .rule,
        ])
    }

    func testUnclosedFenceStillRendersWhileStreaming() {
        XCTAssertEqual(MarkdownBlock.parse("Run:\n```\nnpm test"), [.paragraph("Run:"), .code(language: nil, text: "npm test")])
    }

    func testHashWithoutSpaceIsNotAHeading() {
        XCTAssertEqual(MarkdownBlock.parse("#hashtag"), [.paragraph("#hashtag")])
    }

    func testInlineStylingIsParsed() {
        let attributed = InlineMarkdown.attributed("A `code` and *em*")
        XCTAssertEqual(String(attributed.characters), "A code and em")
    }
}
