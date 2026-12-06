import XCTest
@testable import V4iOS

final class APIDecodingTests: XCTestCase {
    func testAuthResultDecodesTokensFromCamelCaseAndUserFromSnakeCase() throws {
        let result = try decode(AuthResult.self, Fixtures.authResult)
        XCTAssertEqual(result.tokens, TokenPair(accessToken: "access-1", refreshToken: "refresh-1"))
        XCTAssertEqual(result.user, PublicUser(id: "u-1", username: "conor"))
    }

    func testAuthModeDecodesBothServerModes() throws {
        XCTAssertEqual(try decode(AuthModeResponse.self, #"{"mode":"local-testing"}"#).mode, .localTesting)
        XCTAssertEqual(try decode(AuthModeResponse.self, #"{"mode":"password"}"#).mode, .password)
    }

    func testHealthDecodes() throws {
        XCTAssertEqual(try decode(HealthResponse.self, Fixtures.health),
                       HealthResponse(status: "ok", apiLevel: 3, gitSha: "3ad25bf099da", builtAt: "2026-12-06T13:07:37Z"))
    }

    func testInventoryRowsDecodeWithTitlesProjectsAndActivity() throws {
        let rows = try decode([ThreadSummary].self, Fixtures.inventory)
        XCTAssertEqual(rows.map(\.displayTitle), ["Fix the preview proxy", "Release notes", "Old thing"])
        XCTAssertEqual(rows.map(\.projectName), ["terminal-v4", "site", "old"])
        XCTAssertEqual(rows.map(\.activity), [.working, .attention, .idle])
        XCTAssertEqual(rows.map(\.isPinned), [false, true, false])
        XCTAssertNotNil(rows[0].lastActivity, "fractional-second timestamps parse")
    }

    func testThreadsSortPinnedFirstThenMostRecent() throws {
        let rows = try decode([ThreadSummary].self, Fixtures.inventory)
        XCTAssertEqual(ThreadsStore.sorted(rows.reversed()).map(\.id), ["s-attention", "s-working", "s-idle"])
    }

    func testSnapshotDecodesEveryEventInTheTurn() throws {
        let snapshot = try decode(SessionSnapshot.self, Fixtures.snapshot())
        XCTAssertEqual(snapshot.events.map(\.seq), Array(1...13))
        XCTAssertEqual(snapshot.events.filter { $0.kind == .unknown }.count, 0)
        XCTAssertEqual(snapshot.events[8].content, .array([.object(["type": .string("text"), "text": .string("a.txt")])]))
    }

    func testUnknownEventTypeDecodesInsteadOfFailing() {
        let event = Fixtures.event(#"{"type":"something_new","ts":1,"seq":9,"extra":{"a":[1,true,null]}}"#)
        XCTAssertEqual(event.kind, .unknown)
        XCTAssertEqual(event.seq, 9)
    }

    func testCatalogKeepsOnlyAgentsThatCanStartConversations() throws {
        let catalog = try decode(AgentCatalog.self, Fixtures.catalog)
        XCTAssertEqual(catalog.agents.filter(\.canStartConversation).map(\.id), ["codex", "claude"])
        XCTAssertEqual(catalog.agents[1].defaultModel?.id, "sonnet")
    }

    func testProjectsMergeSidebarRecentPinnedAndScanWithoutDuplicates() throws {
        let settings = try decode(UserSettingsResponse.self, """
        {"theme":"dark","sidebarCollapsed":false,"recentFolders":["/a/web","/a/api"],"pinnedFolders":["/a/api","/a/docs"],
         "sidebarProjects":[{"path":"/a/api","name":"API"}]}
        """)
        let merged = NewThreadSheet.mergeProjects(settings: settings, scanned: [Project(path: "/a/web", name: "web"), Project(path: "/b/x", name: "x")])
        XCTAssertEqual(merged, [
            Project(path: "/a/api", name: "API"), Project(path: "/a/web", name: "web"),
            Project(path: "/a/docs", name: "docs"), Project(path: "/b/x", name: "x"),
        ])
    }

    func testRequestBodiesUseOnlyTheServersCamelCaseFields() throws {
        func json(_ value: some Encodable) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as! [String: Any]
        }
        XCTAssertEqual(Set(try json(SendMessageBody(text: "hi", requestId: "r")).keys), ["text", "requestId"])
        XCTAssertEqual(Set(try json(ApproveBody(approved: true, approvalId: "a", answers: ["q": ["x"]], forSession: false)).keys),
                       ["approved", "approvalId", "answers", "forSession"])
        XCTAssertEqual(Set(try json(ApproveBody(approved: false, approvalId: nil, answers: nil, forSession: false)).keys),
                       ["approved", "forSession"])
        var reserved = ApproveBody(approved: true, approvalId: "a", answers: nil, forSession: false)
        reserved.reservationId = "res"; reserved.reservationToken = "tok"
        XCTAssertEqual(Set(try json(reserved).keys), ["approved", "approvalId", "forSession", "reservationId", "reservationToken"])
        XCTAssertEqual(Set(try json(CreateSessionBody(cwd: "/a", provider: "codex", model: nil)).keys), ["cwd", "provider"])
        XCTAssertEqual(Set(try json(RefreshBody(refreshToken: "r")).keys), ["refreshToken"])
    }

    func testCodexApprovalCapabilityAndReservationDecode() throws {
        let capability = try decode(ApprovalCapability.self, #"{"protocol":1,"mode":"reservation","outstanding":false}"#)
        XCTAssertEqual([capability.mode, "\(capability.protocol)", "\(capability.outstanding)"], ["reservation", "1", "false"])
        let reservation = try decode(ApprovalReservation.self, #"{"status":"reserved","approvalId":"a","reservationId":"r","deliveryToken":"t"}"#)
        XCTAssertEqual([reservation.status, reservation.approvalId, reservation.reservationId, reservation.deliveryToken], ["reserved", "a", "r", "t"])
    }

    func testSocketFramesDecode() {
        let delta = #"{"type":"message_delta","ts":5,"seq":5,"role":"assistant","content":"Hi"}"#
        XCTAssertEqual(SocketFrame.decode(Data(Fixtures.frame(delta).utf8)), .event(Fixtures.event(delta)))
        XCTAssertEqual(SocketFrame.decode(Data(#"{"__terminal_meta":true,"type":"heartbeat"}"#.utf8)), .heartbeat)
        XCTAssertEqual(SocketFrame.decode(Data(#"{"__terminal_meta":true,"type":"events_lost","count":12}"#.utf8)), .eventsLost(12))
        XCTAssertEqual(SocketFrame.decode(Data(#"{"__terminal_meta":true,"type":"command_rejected","requestId":"r","error":{"code":"invalid","message":"Nope"}}"#.utf8)),
                       .commandRejected(requestId: "r", message: "Nope"))
        XCTAssertEqual(SocketFrame.decode(Data(#"{"type":"heartbeat"}"#.utf8)), .ignored, "frames without __terminal_meta are not V4 frames")
        XCTAssertEqual(SocketFrame.decode(Data("not json".utf8)), .ignored)
    }
}
