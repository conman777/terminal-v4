import SwiftUI

/// Inline card for a pending tool approval, an agent's questions, or a request for input.
struct ApprovalCard: View {
    let approval: PendingApproval
    let isBusy: Bool
    let onDecide: (_ approved: Bool, _ forSession: Bool, _ answers: [String: [String]]?) -> Void

    @State private var choices: [String: Set<String>] = [:]
    @State private var typed: [String: String] = [:]
    @State private var inputText = ""
    @State private var showDetail = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            switch approval.kind {
            case .tool: toolBody
            case .questions(let questions): questionsBody(questions)
            case .input: inputBody
            }
        }
        .padding(14)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.orange.opacity(0.35)))
        .disabled(isBusy)
        .onAppear { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: icon).foregroundStyle(.orange)
            Text(title).font(.subheadline.weight(.semibold))
            Spacer()
            if isBusy { ProgressView().controlSize(.small) }
        }
    }

    private var icon: String {
        switch approval.kind {
        case .tool: return "hand.raised.fill"
        case .questions: return "questionmark.bubble.fill"
        case .input: return "keyboard"
        }
    }

    private var title: String {
        switch approval.kind {
        case .tool: return "Allow \(approval.toolName)?"
        case .questions: return "The agent has a question"
        case .input: return "The agent needs input"
        }
    }

    // MARK: Tool approval

    @ViewBuilder
    private var toolBody: some View {
        if !approval.description.isEmpty {
            Text(approval.description).font(.footnote)
        }
        if let folder = approval.outsideFolder {
            Label("Outside the project: \(folder)", systemImage: "folder.badge.questionmark")
                .font(.caption)
                .foregroundStyle(.orange)
        }
        if let input = approval.toolInput?.prettyText, !input.isEmpty {
            DisclosureGroup("Details", isExpanded: $showDetail) {
                ScrollView {
                    Text(input)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 160)
            }
            .font(.footnote)
        }
        HStack(spacing: 10) {
            Button(role: .destructive) { onDecide(false, false, nil) } label: {
                Text("Deny").frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            Button { onDecide(true, false, nil) } label: {
                Text("Allow").bold().frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
        }
        .controlSize(.large)
        Button("Allow for this conversation") { onDecide(true, true, nil) }
            .font(.footnote)
            .frame(maxWidth: .infinity)
    }

    // MARK: Questions

    @ViewBuilder
    private func questionsBody(_ questions: [AgentQuestion]) -> some View {
        if !approval.description.isEmpty {
            Text(approval.description).font(.footnote).foregroundStyle(.secondary)
        }
        ForEach(questions) { question in
            VStack(alignment: .leading, spacing: 6) {
                Text(question.question).font(.footnote.weight(.medium))
                ForEach(question.options, id: \.self) { option in
                    let selected = choices[question.id, default: []].contains(option.value)
                    Button {
                        toggle(option.value, in: question)
                    } label: {
                        HStack(alignment: .top) {
                            Image(systemName: selected ? (question.multiSelect ? "checkmark.square.fill" : "largecircle.fill.circle") : (question.multiSelect ? "square" : "circle"))
                                .foregroundStyle(selected ? Color.accentColor : .secondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(option.label).foregroundStyle(.primary)
                                if let detail = option.description { Text(detail).font(.caption).foregroundStyle(.secondary) }
                            }
                            Spacer()
                        }
                        .font(.footnote)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                TextField(question.options.isEmpty ? "Your answer" : "Or type your own", text: Binding(
                    get: { typed[question.id, default: ""] },
                    set: { typed[question.id] = $0 }))
                    .font(.footnote)
                    .textFieldStyle(.roundedBorder)
            }
        }
        HStack(spacing: 10) {
            Button("Dismiss", role: .cancel) { onDecide(false, false, nil) }
                .buttonStyle(.bordered)
            Button { onDecide(true, false, ApprovalCard.answers(for: questions, choices: choices, typed: typed)) } label: {
                Text("Send answers").bold().frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(!ApprovalCard.isComplete(questions, choices: choices, typed: typed))
        }
        .controlSize(.large)
    }

    private func toggle(_ value: String, in question: AgentQuestion) {
        UISelectionFeedbackGenerator().selectionChanged()
        var selected = choices[question.id, default: []]
        if question.multiSelect {
            if selected.contains(value) { selected.remove(value) } else { selected.insert(value) }
        } else {
            selected = selected.contains(value) ? [] : [value]
        }
        choices[question.id] = selected
    }

    /// `{questionId: [answers]}`, matching AgentQuestionCard.jsx: typed text replaces a single
    /// choice and adds to multiple choices.
    nonisolated static func answers(for questions: [AgentQuestion], choices: [String: Set<String>], typed: [String: String]) -> [String: [String]] {
        var result: [String: [String]] = [:]
        for question in questions {
            let text = typed[question.id, default: ""].trimmingCharacters(in: .whitespacesAndNewlines)
            let picked = question.options.map(\.value).filter { choices[question.id, default: []].contains($0) }
            if question.multiSelect {
                result[question.id] = picked + (text.isEmpty || picked.contains(text) ? [] : [text])
            } else {
                result[question.id] = text.isEmpty ? picked : [text]
            }
        }
        return result
    }

    nonisolated static func isComplete(_ questions: [AgentQuestion], choices: [String: Set<String>], typed: [String: String]) -> Bool {
        answers(for: questions, choices: choices, typed: typed).values.allSatisfy { !$0.isEmpty }
            && answers(for: questions, choices: choices, typed: typed).count == questions.count
    }

    // MARK: Input

    @ViewBuilder
    private var inputBody: some View {
        if case .input(let prompt) = approval.kind, !prompt.isEmpty {
            Text(prompt).font(.footnote)
        }
        TextField("Your reply", text: $inputText, axis: .vertical)
            .lineLimit(1...4)
            .textFieldStyle(.roundedBorder)
        Button {
            onDecide(true, false, ["input": [inputText]])
        } label: {
            Text("Send").bold().frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .disabled(inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
}
