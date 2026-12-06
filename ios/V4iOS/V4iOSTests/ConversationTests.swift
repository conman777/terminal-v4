import XCTest
@testable import V4iOS

final class ConversationTests: XCTestCase {
    private func replay(_ json: String) -> Conversation {
        var conversation = Conversation()
        XCTAssertEqual(conversation.ingest(Fixtures.events(json)), .applied)
        return conversation
    }

    func testFullTurnReplaysIntoUserMessageToolAndFinalAssistantText() {
        let conversation = replay(Fixtures.turnEvents)
        let tool = ToolActivity(id: "c-1", toolName: "Bash", toolInput: .object(["command": .string("ls -la")]),
                                toolCallId: "c-1", turnId: "t-1", output: "a.txt\n", result: "a.txt\nb.txt", isError: false, isRunning: false)
        XCTAssertEqual(conversation.items.map(\.kind), [
            .user("List the files", pending: false),
            .assistant("Let me check. There are **two** files.", streaming: false),
            .tool(tool),
        ])
        XCTAssertFalse(conversation.isWorking)
        XCTAssertEqual(conversation.liveTools, [])
        XCTAssertEqual(conversation.lastSeq, 13)
        XCTAssertEqual(conversation.status, "idle")
        XCTAssertEqual(conversation.contextUsage?["inputTokens"], .number(1200))
    }

    func testDeltasAppendToTheStreamingAssistantMessageWhileWorking() {
        let conversation = replay("""
        [{"type":"turn_started","ts":1,"seq":1,"turnId":"t"},
         {"type":"message_delta","ts":2,"seq":2,"messageId":"m","turnId":"t","role":"assistant","content":"Hel"},
         {"type":"message_delta","ts":3,"seq":3,"messageId":"m","turnId":"t","role":"assistant","content":"lo"}]
        """)
        XCTAssertEqual(conversation.items.map(\.kind), [.assistant("Hello", streaming: true)])
        XCTAssertTrue(conversation.isWorking)
    }

    func testDeltasWithoutMessageIdContinueOnlyAStreamingMessage() {
        let conversation = replay("""
        [{"type":"message_delta","ts":1,"seq":1,"role":"assistant","content":"One"},
         {"type":"message_completed","ts":2,"seq":2,"role":"assistant","content":"One."},
         {"type":"message_delta","ts":3,"seq":3,"role":"assistant","content":"Two"}]
        """)
        XCTAssertEqual(conversation.items.map(\.kind), [.assistant("One.", streaming: false), .assistant("Two", streaming: true)])
    }

    func testTurnCompletedStopsStreamingMessagesOfThatTurn() {
        let conversation = replay("""
        [{"type":"turn_started","ts":1,"seq":1,"turnId":"t"},
         {"type":"message_delta","ts":2,"seq":2,"messageId":"m","turnId":"t","role":"assistant","content":"Partial"},
         {"type":"turn_completed","ts":3,"seq":3,"turnId":"t","status":"cancelled"}]
        """)
        XCTAssertEqual(conversation.items.map(\.kind), [.assistant("Partial", streaming: false)])
        XCTAssertFalse(conversation.isWorking)
    }

    func testReasoningIsKeptSeparateFromTheReply() {
        let conversation = replay("""
        [{"type":"message_delta","ts":1,"seq":1,"messageId":"r","role":"reasoning","content":"Think"},
         {"type":"message_delta","ts":2,"seq":2,"messageId":"r","role":"reasoning","content":"ing"},
         {"type":"message_completed","ts":3,"seq":3,"messageId":"a","role":"assistant","content":"Done"}]
        """)
        XCTAssertEqual(conversation.items.map(\.kind), [.work(role: "reasoning", text: "Thinking", streaming: true), .assistant("Done", streaming: false)])
    }

    func testDuplicateSequencesAreIgnoredAndGapsAreReported() {
        var conversation = Conversation()
        let first = Fixtures.event(#"{"type":"message_delta","ts":1,"seq":1,"messageId":"m","role":"assistant","content":"A"}"#)
        XCTAssertEqual(conversation.ingest(first), .applied)
        XCTAssertEqual(conversation.ingest(first), .duplicate)
        XCTAssertEqual(conversation.ingest(Fixtures.event(#"{"type":"status","ts":1,"seq":5,"status":"idle"}"#)), .gap)
        XCTAssertEqual(conversation.items.map(\.kind), [.assistant("A", streaming: true)])
        XCTAssertEqual(conversation.lastSeq, 1)
    }

    func testPendingUserMessageIsReplacedWhenTheServerAcceptsIt() {
        var conversation = Conversation()
        conversation.addPendingUserMessage("Hi", requestId: "r-9")
        XCTAssertEqual(conversation.items.map(\.kind), [.user("Hi", pending: true)])
        conversation.ingest(Fixtures.event(#"{"type":"user_message_accepted","ts":1,"seq":1,"requestId":"r-9","turnId":"t","messageId":"m","content":"Hi"}"#))
        XCTAssertEqual(conversation.items.map(\.kind), [.user("Hi", pending: false)])
        XCTAssertTrue(conversation.isWorking)
    }

    func testApprovalsQueueAndTheNextIsShownWhenOneResolves() {
        var conversation = replay("""
        [{"type":"approval_required","ts":1,"seq":1,"approvalId":"a1","turnId":"t","toolName":"Bash","toolInput":{"command":"rm x"},"description":"Run rm x","outsideFolder":{"path":"~/Other","grantable":true}},
         {"type":"approval_required","ts":2,"seq":2,"approvalId":"a2","turnId":"t","toolName":"Write","toolInput":{},"description":"Write file"}]
        """)
        XCTAssertEqual(conversation.pendingApproval?.approvalId, "a1")
        XCTAssertEqual(conversation.pendingApproval?.outsideFolder, "~/Other")
        XCTAssertEqual(conversation.approvalQueue.map(\.approvalId), ["a2"])
        conversation.ingest(Fixtures.event(#"{"type":"approval_resolved","ts":3,"seq":3,"approvalId":"a1","turnId":"t","approved":true}"#))
        XCTAssertEqual(conversation.pendingApproval?.approvalId, "a2")
        XCTAssertEqual(conversation.approvalQueue, [])
        conversation.ingest(Fixtures.event(#"{"type":"approval_resolved","ts":4,"seq":4,"approvalId":"a2","turnId":"t","approved":false,"reason":"Approval expired"}"#))
        XCTAssertNil(conversation.pendingApproval)
        XCTAssertEqual(conversation.items.map(\.kind), [.error("The Write approval expired before anyone answered it. Ask again if it is still needed.")])
    }

    func testLocallyResolvedApprovalPromotesTheNextOne() {
        var conversation = replay("""
        [{"type":"input_required","ts":1,"seq":1,"prompt":"Password?"},
         {"type":"approval_required","ts":2,"seq":2,"toolName":"Bash","toolInput":{},"description":"no id"}]
        """)
        XCTAssertEqual(conversation.pendingApproval?.toolName, "Bash", "approvals without ids replace the current card")
        conversation.resolveLocally(conversation.pendingApproval!)
        XCTAssertNil(conversation.pendingApproval)
    }

    func testAskUserApprovalBecomesQuestions() {
        let conversation = replay("""
        [{"type":"approval_required","ts":1,"seq":1,"approvalId":"q","turnId":"t","toolName":"ask_user","description":"Pick",
          "toolInput":{"questions":[{"id":"devices","question":"Which?","multiSelect":true,"options":[{"label":"Phone"},{"label":"Desktop","description":"Big screen"}]},
                                    {"id":"name","question":"Name it"}]}}]
        """)
        XCTAssertEqual(conversation.pendingApproval?.kind, .questions([
            AgentQuestion(id: "devices", question: "Which?", header: nil, multiSelect: true, options: [
                QuestionOption(label: "Phone", value: "Phone", description: nil),
                QuestionOption(label: "Desktop", value: "Desktop", description: "Big screen"),
            ]),
            AgentQuestion(id: "name", question: "Name it", header: nil, multiSelect: false, options: []),
        ]))
    }

    func testTurnCompletionClearsThatTurnsApproval() {
        let conversation = replay("""
        [{"type":"turn_started","ts":1,"seq":1,"turnId":"t"},
         {"type":"approval_required","ts":2,"seq":2,"approvalId":"a","turnId":"t","toolName":"Bash","toolInput":{},"description":""},
         {"type":"turn_completed","ts":3,"seq":3,"turnId":"t","status":"cancelled"}]
        """)
        XCTAssertNil(conversation.pendingApproval)
    }

    func testErrorEventsAppearAndStopWork() {
        let conversation = replay("""
        [{"type":"turn_started","ts":1,"seq":1,"turnId":"t"},
         {"type":"error","ts":2,"seq":2,"message":"Model overloaded","code":"provider"}]
        """)
        XCTAssertEqual(conversation.items.map(\.kind), [.error("Model overloaded")])
        XCTAssertFalse(conversation.isWorking)
    }

    func testToolsWithoutCallIdsPairByName() {
        let conversation = replay("""
        [{"type":"tool_started","ts":1,"seq":1,"toolName":"Read","toolInput":{"file_path":"/a"}},
         {"type":"tool_completed","ts":2,"seq":2,"toolName":"Read","result":"ok","isError":true}]
        """)
        guard case .tool(let tool) = conversation.items.first?.kind else { return XCTFail("expected a tool row") }
        XCTAssertEqual([tool.toolName, tool.result, ToolActivityRow.summary(tool)], ["Read", "ok", "/a"])
        XCTAssertTrue(tool.isError)
        XCTAssertEqual(conversation.liveTools, [])
    }

    func testQuestionAnswersMatchTheWebCardRules() {
        let questions = [
            AgentQuestion(id: "multi", question: "", header: nil, multiSelect: true, options: [
                QuestionOption(label: "A", value: "A", description: nil), QuestionOption(label: "B", value: "B", description: nil)]),
            AgentQuestion(id: "single", question: "", header: nil, multiSelect: false, options: [QuestionOption(label: "X", value: "x", description: nil)]),
            AgentQuestion(id: "free", question: "", header: nil, multiSelect: false, options: []),
        ]
        let answers = ApprovalCard.answers(for: questions, choices: ["multi": ["B", "A"], "single": ["x"]], typed: ["multi": "C", "free": " hi "])
        XCTAssertEqual(answers, ["multi": ["A", "B", "C"], "single": ["x"], "free": ["hi"]])
        XCTAssertTrue(ApprovalCard.isComplete(questions, choices: ["multi": ["A"], "single": ["x"]], typed: ["free": "y"]))
        XCTAssertFalse(ApprovalCard.isComplete(questions, choices: ["multi": ["A"]], typed: ["free": "y"]))
    }

    func testLargeHistoryReplaysQuickly() {
        var events: [StructuredEvent] = []
        for index in 1...20_000 {
            events.append(StructuredEvent(type: "message_delta", seq: Int64(index), messageId: "m\(index / 100)", role: "assistant", content: .string("x")))
        }
        measure {
            var conversation = Conversation()
            _ = conversation.ingest(events)
        }
    }
}
