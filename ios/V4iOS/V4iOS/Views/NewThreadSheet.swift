import SwiftUI

struct NewThreadSheet: View {
    @Environment(AuthStore.self) private var auth
    @Environment(\.dismiss) private var dismiss
    let onCreated: (ThreadRoute) -> Void

    @State private var projects: [Project] = []
    @State private var agents: [Agent] = []
    @State private var projectPath = ""
    @State private var agentId = ""
    @State private var modelId = ""
    @State private var prompt = ""
    @State private var isLoading = true
    @State private var isCreating = false
    @State private var errorMessage: String?
    @FocusState private var promptFocused: Bool

    private static let agentKey = "v4.lastAgent"
    private static let projectKey = "v4.lastProject"

    var body: some View {
        NavigationStack {
            Form {
                if isLoading {
                    HStack { Spacer(); ProgressView(); Spacer() }
                } else {
                    Section("Project") {
                        Picker("Folder", selection: $projectPath) {
                            ForEach(projects) { project in
                                VStack(alignment: .leading) {
                                    Text(project.name)
                                    Text(project.path).font(.caption).foregroundStyle(.secondary)
                                }
                                .tag(project.path)
                            }
                        }
                        .pickerStyle(.navigationLink)
                        if projects.isEmpty {
                            Text("No projects found. Open a folder in V4 on your Mac first.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }

                    Section("Agent") {
                        Picker("Agent", selection: $agentId) {
                            ForEach(agents) { agent in Text(agent.displayName).tag(agent.id) }
                        }
                        if let models = selectedAgent?.models, !models.isEmpty {
                            Picker("Model", selection: $modelId) {
                                ForEach(models) { model in Text(model.displayName).tag(model.id) }
                            }
                        }
                    }

                    Section("First message") {
                        TextField("What should the agent do?", text: $prompt, axis: .vertical)
                            .lineLimit(3...10)
                            .focused($promptFocused)
                    }
                }

                if let errorMessage {
                    Section { Label(errorMessage, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                }
            }
            .navigationTitle("New thread")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if isCreating {
                        ProgressView()
                    } else {
                        Button("Start") { Task { await create() } }.bold().disabled(!canCreate)
                    }
                }
            }
            .onChange(of: agentId) { _, _ in
                modelId = selectedAgent?.defaultModel?.id ?? ""
            }
            .task { await load() }
        }
        .interactiveDismissDisabled(isCreating)
    }

    private var selectedAgent: Agent? { agents.first { $0.id == agentId } }

    private var canCreate: Bool {
        !isCreating && !projectPath.isEmpty && selectedAgent != nil
            && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        async let catalog: AgentCatalog? = try? auth.client.get("/api/agent/catalog")
        async let settings: UserSettingsResponse? = try? auth.client.get("/api/settings")
        async let scan: ProjectScanResponse? = try? auth.client.get("/api/projects/scan")
        let (loadedCatalog, loadedSettings, loadedScan) = await (catalog, settings, scan)

        projects = NewThreadSheet.mergeProjects(settings: loadedSettings, scanned: loadedScan?.projects ?? [])
        agents = (loadedCatalog?.agents ?? []).filter(\.canStartConversation)
        guard !agents.isEmpty else {
            errorMessage = loadedCatalog == nil ? "Couldn't load agents from the server." : "No conversation agents are ready on your Mac."
            return
        }
        let defaults = UserDefaults.standard
        let preferredAgent = defaults.string(forKey: Self.agentKey) ?? loadedCatalog?.defaultAgent ?? "codex"
        agentId = agents.first { $0.id == preferredAgent }?.id ?? agents[0].id
        modelId = selectedAgent?.defaultModel?.id ?? ""
        let preferredProject = defaults.string(forKey: Self.projectKey)
        projectPath = projects.first { $0.path == preferredProject }?.path ?? projects.first?.path ?? ""
        promptFocused = true
    }

    /// Sidebar projects, then recent and pinned folders, then scanned projects, without duplicates.
    nonisolated static func mergeProjects(settings: UserSettingsResponse?, scanned: [Project]) -> [Project] {
        var seen = Set<String>()
        var result: [Project] = []
        func add(_ project: Project) {
            guard !project.path.isEmpty, seen.insert(project.path).inserted else { return }
            result.append(project)
        }
        let folder = { (path: String) in Project(path: path, name: path.split(separator: "/").last.map(String.init) ?? path) }
        settings?.sidebarProjects?.forEach(add)
        settings?.recentFolders?.map(folder).forEach(add)
        settings?.pinnedFolders?.map(folder).forEach(add)
        scanned.forEach(add)
        return result
    }

    private func create() async {
        guard canCreate, let agent = selectedAgent else { return }
        isCreating = true
        errorMessage = nil
        defer { isCreating = false }
        do {
            let snapshot: SessionSnapshot = try await auth.client.post(
                "/api/structured/sessions",
                body: CreateSessionBody(cwd: projectPath, provider: agent.id, model: modelId.isEmpty ? nil : modelId))
            let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            try await auth.client.post(
                "/api/structured/sessions/\(snapshot.id)/message",
                body: SendMessageBody(text: text, requestId: UUID().uuidString.lowercased()))
            UserDefaults.standard.set(agent.id, forKey: Self.agentKey)
            UserDefaults.standard.set(projectPath, forKey: Self.projectKey)
            Haptics.success()
            dismiss()
            onCreated(ThreadRoute(id: snapshot.id, title: snapshot.thread?.topic?.nonEmpty ?? snapshot.title?.nonEmpty ?? String(text.prefix(60))))
        } catch {
            errorMessage = error.localizedDescription
            Haptics.error()
        }
    }
}
