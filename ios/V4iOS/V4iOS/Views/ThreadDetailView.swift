import SwiftUI

struct ThreadDetailView: View {
    @Environment(AuthStore.self) private var auth
    @Environment(\.scenePhase) private var scenePhase
    let route: ThreadRoute
    @State private var session: ThreadSession?
    @State private var draft = ""
    @FocusState private var composerFocused: Bool

    var body: some View {
        Group {
            if let session {
                ConversationScroll(session: session)
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        VStack(spacing: 0) {
                            if let approval = session.conversation.pendingApproval {
                                ApprovalCard(approval: approval, isBusy: session.isAnswering) { approved, forSession, answers in
                                    Task { await session.decide(approval, approved: approved, forSession: forSession, answers: answers) }
                                }
                                .id(approval.id)
                                .padding(.horizontal, 12)
                                .padding(.bottom, 8)
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                            ComposerView(
                                text: $draft, focused: $composerFocused,
                                isWorking: session.conversation.isWorking, isSending: session.isSending,
                                onSend: {
                                    let text = draft
                                    draft = ""
                                    Task { if !(await session.send(text)) { draft = text } }
                                },
                                onStop: { Task { await session.interrupt() } })
                        }
                        .animation(.snappy, value: session.conversation.pendingApproval?.id)
                    }
            } else {
                ProgressView()
            }
        }
        .navigationTitle(session?.title ?? route.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(session?.title ?? route.title).font(.headline).lineLimit(1)
                    if let session { ConnectionCaption(session: session) }
                }
            }
        }
        .task {
            let created = ThreadSession(id: route.id, title: route.title, client: auth.client) { [auth] in
                await auth.handleSignedOut()
            }
            session = created
            await created.start()
        }
        .onChange(of: scenePhase) { _, phase in
            guard let session else { return }
            if phase == .active { Task { await session.start() } }
            else if phase == .background { session.stop() }
        }
        .onDisappear { session?.stop() }
    }
}

private struct ConnectionCaption: View {
    let session: ThreadSession

    var body: some View {
        Group {
            switch session.connection {
            case .live:
                Text(session.conversation.isWorking ? "Working…" : [session.provider, session.model].compactMap { $0 }.joined(separator: " · "))
            case .connecting: Text("Connecting…")
            case .offline: Text("Offline · retrying")
            case .unavailable(let reason): Text(reason)
            }
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
}

private struct ConversationScroll: View {
    let session: ThreadSession

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if !session.isLoaded {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                    } else if session.conversation.items.isEmpty && session.conversation.liveTools.isEmpty {
                        ContentUnavailableView("No messages yet", systemImage: "text.bubble", description: Text("Send a message to get started."))
                            .padding(.top, 40)
                    }
                    ForEach(session.conversation.items) { item in
                        MessageRow(item: item)
                            .id(item.id)
                    }
                    ForEach(session.conversation.liveTools) { tool in
                        ToolActivityRow(tool: tool)
                    }
                    if session.conversation.isWorking {
                        WorkingIndicator()
                    }
                    if let error = session.errorMessage {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(.footnote)
                            .foregroundStyle(.orange)
                            .onTapGesture { session.errorMessage = nil }
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .onChange(of: session.conversation.items.last?.contentLength) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            .onChange(of: session.conversation.items.count) { _, _ in
                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            .refreshable { await session.reload() }
        }
    }
}

private extension ConversationItem {
    var contentLength: Int {
        switch kind {
        case .assistant(let text, _), .user(let text, _), .error(let text): return text.count
        case .work(_, let text, _): return text.count
        case .tool: return 0
        }
    }
}

struct MessageRow: View {
    let item: ConversationItem

    var body: some View {
        switch item.kind {
        case .user(let text, let pending):
            HStack {
                Spacer(minLength: 48)
                Text(text)
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Color.accentColor.opacity(pending ? 0.55 : 1), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .foregroundStyle(.white)
            }
        case .assistant(let text, let streaming):
            VStack(alignment: .leading, spacing: 6) {
                if text.isEmpty && streaming {
                    WorkingIndicator()
                } else {
                    MarkdownView(text)
                }
            }
            .contextMenu {
                Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
            }
        case .work(let role, let text, _):
            DisclosureGroup {
                Text(text)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } label: {
                Label(role == "plan" ? "Plan" : "Thinking", systemImage: role == "plan" ? "list.bullet.clipboard" : "brain")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        case .tool(let tool):
            ToolActivityRow(tool: tool)
        case .error(let text):
            Label(text, systemImage: "exclamationmark.octagon")
                .font(.footnote)
                .foregroundStyle(.red)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }
}

struct ToolActivityRow: View {
    let tool: ToolActivity
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 8) {
                if let input = tool.toolInput?.prettyText, !input.isEmpty {
                    detail(title: "Input", text: input)
                }
                let output = tool.result ?? tool.output
                if !output.isEmpty {
                    detail(title: tool.isError ? "Error" : "Result", text: output)
                }
            }
            .padding(.top, 4)
        } label: {
            HStack(spacing: 8) {
                if tool.isRunning {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: tool.isError ? "xmark.circle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(tool.isError ? .red : .green)
                        .font(.caption)
                }
                Text(tool.toolName)
                    .font(.footnote.monospaced().weight(.medium))
                Text(ToolActivityRow.summary(tool))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .tint(.secondary)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Color(.secondarySystemBackground).opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func detail(title: String, text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            Text(String(text.prefix(4000)))
                .font(.caption.monospaced())
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// The most telling input field: a command, path or query.
    nonisolated static func summary(_ tool: ToolActivity) -> String {
        guard let input = tool.toolInput else { return "" }
        for key in ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description"] {
            if let value = input[key]?.stringValue { return value }
            if let parts = input[key]?.arrayValue?.compactMap(\.stringValue), !parts.isEmpty { return parts.joined(separator: " ") }
        }
        return ""
    }
}

struct WorkingIndicator: View {
    @State private var phase = 0.0

    var body: some View {
        HStack(spacing: 4) {
            ForEach(0..<3) { index in
                Circle()
                    .fill(.secondary)
                    .frame(width: 6, height: 6)
                    .opacity(0.3 + 0.7 * max(0, sin(phase + Double(index) * 0.8)))
            }
        }
        .padding(.vertical, 6)
        .onAppear {
            withAnimation(.linear(duration: 1.2).repeatForever(autoreverses: false)) { phase = .pi * 2 }
        }
        .accessibilityLabel("Working")
    }
}

struct ComposerView: View {
    @Binding var text: String
    var focused: FocusState<Bool>.Binding
    let isWorking: Bool
    let isSending: Bool
    let onSend: () -> Void
    let onStop: () -> Void

    private var canSend: Bool { !isSending && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(isWorking ? "Add to the conversation…" : "Message", text: $text, axis: .vertical)
                .lineLimit(1...6)
                .focused(focused)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            if isWorking && !canSend {
                Button(action: onStop) {
                    Image(systemName: "stop.circle.fill").font(.system(size: 32))
                        .foregroundStyle(.red)
                }
                .accessibilityLabel("Stop")
            } else {
                Button(action: onSend) {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 32))
                }
                .disabled(!canSend)
                .accessibilityLabel("Send")
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(.bar)
    }
}
