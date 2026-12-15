import SwiftUI

@MainActor
@Observable
final class ThreadsStore {
    private(set) var threads: [ThreadSummary] = []
    private(set) var isLoading = false
    private(set) var hasLoaded = false
    var errorMessage: String?

    func load(using auth: AuthStore) async {
        isLoading = true
        defer { isLoading = false }
        do {
            let rows: [ThreadSummary] = try await auth.client.get("/api/structured/sessions", query: [URLQueryItem(name: "view", value: "inventory")])
            threads = ThreadsStore.sorted(rows)
            errorMessage = nil
            hasLoaded = true
        } catch is CredentialsError {
            await auth.handleSignedOut()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func update(_ thread: ThreadSummary, _ body: ThreadUpdateBody, using auth: AuthStore) async {
        do {
            try await auth.client.patch("/api/structured/sessions/\(thread.id)/thread", body: body)
            Haptics.light()
            await load(using: auth)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func delete(_ thread: ThreadSummary, using auth: AuthStore) async {
        do {
            try await auth.client.delete("/api/structured/sessions/\(thread.id)")
            threads.removeAll { $0.id == thread.id }
            Haptics.warning()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Pinned first, then most recently active.
    nonisolated static func sorted(_ rows: [ThreadSummary]) -> [ThreadSummary] {
        rows.sorted { left, right in
            if left.isPinned != right.isPinned { return left.isPinned }
            return (left.lastActivity ?? .distantPast) > (right.lastActivity ?? .distantPast)
        }
    }
}

struct ThreadRoute: Hashable {
    let id: String
    let title: String
}

struct ThreadsListView: View {
    @Environment(AuthStore.self) private var auth
    @Environment(\.scenePhase) private var scenePhase
    @State private var store = ThreadsStore()
    @State private var path = NavigationPath()
    @State private var search = ""
    @State private var showArchived = false
    @State private var showNewThread = false
    @State private var showSettings = false
    @State private var showComputers = false
    @State private var pendingDelete: ThreadSummary?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let error = store.errorMessage {
                    Section {
                        Label(error, systemImage: "wifi.exclamationmark")
                            .foregroundStyle(.secondary)
                            .font(.subheadline)
                    }
                }
                ForEach(visibleThreads) { thread in
                    NavigationLink(value: ThreadRoute(id: thread.id, title: thread.displayTitle)) {
                        ThreadRow(thread: thread)
                    }
                    .swipeActions(edge: .leading) {
                        Button {
                            Task { await store.update(thread, ThreadUpdateBody(pinned: !thread.isPinned), using: auth) }
                        } label: {
                            Label(thread.isPinned ? "Unpin" : "Pin", systemImage: thread.isPinned ? "pin.slash" : "pin")
                        }
                        .tint(.orange)
                    }
                    .swipeActions(edge: .trailing) {
                        Button(role: .destructive) {
                            pendingDelete = thread
                        } label: {
                            Label("Delete", systemImage: "trash")
                        }
                        Button {
                            Task { await store.update(thread, ThreadUpdateBody(archived: !thread.isArchived), using: auth) }
                        } label: {
                            Label(thread.isArchived ? "Unarchive" : "Archive", systemImage: thread.isArchived ? "tray.and.arrow.up" : "archivebox")
                        }
                        .tint(.indigo)
                    }
                }
            }
            .listStyle(.plain)
            .overlay { emptyState }
            .navigationTitle(showArchived ? "Archived" : "Threads")
            .searchable(text: $search, prompt: "Search threads")
            .refreshable { await store.load(using: auth) }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        Section("Computers") {
                            ForEach(auth.computers) { computer in
                                Button {
                                    Task {
                                        path = NavigationPath()
                                        await auth.selectComputer(computer)
                                        Haptics.light()
                                    }
                                } label: {
                                    if computer.address == auth.address {
                                        Label(computer.name, systemImage: "checkmark")
                                    } else {
                                        Label(computer.name, systemImage: computer.icon)
                                    }
                                }
                            }
                            Button("Manage computers…", systemImage: "plus.circle") { showComputers = true }
                        }
                        Divider()
                        Toggle("Show archived", isOn: $showArchived)
                        Button("Settings", systemImage: "gearshape") { showSettings = true }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: auth.activeComputerIcon)
                                .font(.subheadline)
                            Text(auth.activeComputerName)
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityLabel("Switch computer or open menu")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showNewThread = true } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel("New thread")
                }
            }
            .navigationDestination(for: ThreadRoute.self) { route in
                ThreadDetailView(route: route)
            }
            .sheet(isPresented: $showNewThread) {
                NewThreadSheet { route in
                    path.append(route)
                    Task { await store.load(using: auth) }
                }
            }
            .sheet(isPresented: $showSettings) { SettingsView() }
            .sheet(isPresented: $showComputers) { ComputersSheet() }
            .confirmationDialog("Delete this thread?", isPresented: Binding(get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }), titleVisibility: .visible) {
                Button("Delete", role: .destructive) {
                    if let thread = pendingDelete { Task { await store.delete(thread, using: auth) } }
                }
            } message: {
                Text("The conversation is removed from V4 on all devices.")
            }
        }
        .task(id: auth.address.origin) { await store.load(using: auth) }
        .task(id: scenePhase) {
            // Keep the list fresh while it's on screen; the server has no list push.
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                if path.isEmpty, !Task.isCancelled { await store.load(using: auth) }
            }
        }
    }

    private var visibleThreads: [ThreadSummary] {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        return store.threads.filter { thread in
            guard thread.isArchived == showArchived else { return false }
            guard !query.isEmpty else { return true }
            return thread.displayTitle.lowercased().contains(query)
                || thread.projectName.lowercased().contains(query)
                || thread.provider.lowercased().contains(query)
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        if !store.hasLoaded && store.isLoading {
            ProgressView()
        } else if store.hasLoaded && visibleThreads.isEmpty {
            if search.isEmpty {
                ContentUnavailableView {
                    Label(showArchived ? "No archived threads" : "No threads yet", systemImage: "bubble.left.and.text.bubble.right")
                } description: {
                    Text(showArchived ? "Archived threads appear here." : "Start a thread to work with an agent on your Mac.")
                } actions: {
                    if !showArchived { Button("New thread") { showNewThread = true }.buttonStyle(.borderedProminent) }
                }
            } else {
                ContentUnavailableView.search(text: search)
            }
        }
    }
}

struct ThreadRow: View {
    let thread: ThreadSummary

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            StatusDot(activity: thread.activity)
                .padding(.top, 6)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline) {
                    if thread.isPinned {
                        Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.orange)
                    }
                    Text(thread.displayTitle)
                        .font(.body.weight(.medium))
                        .lineLimit(2)
                    Spacer(minLength: 8)
                    if let date = thread.lastActivity {
                        Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                HStack(spacing: 6) {
                    Text(thread.projectName)
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(.tint.opacity(0.12), in: Capsule())
                        .foregroundStyle(.tint)
                    Text(thread.model ?? thread.provider)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if thread.activity != .idle {
                        Text(thread.activity.label)
                            .font(.caption)
                            .foregroundStyle(thread.activity == .attention ? .orange : .green)
                    }
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

struct StatusDot: View {
    let activity: ThreadActivity
    @State private var pulse = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 9, height: 9)
            .opacity(activity == .working && pulse ? 0.35 : 1)
            .animation(activity == .working ? .easeInOut(duration: 0.9).repeatForever() : .default, value: pulse)
            .onAppear { pulse = true }
            .accessibilityLabel(activity.label)
    }

    private var color: Color {
        switch activity {
        case .working: return .green
        case .attention: return .orange
        case .idle: return Color(.tertiaryLabel)
        }
    }
}
