import SwiftUI

struct SettingsView: View {
    @Environment(AuthStore.self) private var auth
    @Environment(\.dismiss) private var dismiss
    @State private var showComputers = false
    @State private var health: HealthResponse?
    @State private var latency: TimeInterval?
    @State private var healthError: String?
    @State private var isChecking = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Computer") {
                    Button {
                        showComputers = true
                    } label: {
                        HStack {
                            Label(auth.activeComputerName, systemImage: auth.activeComputerIcon)
                            Spacer()
                            Text("Switch")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .tint(.primary)
                    LabeledContent("Address", value: auth.address.displayString)
                        .font(.footnote)
                }

                Section("Account") {
                    if case .signedIn(let username) = auth.phase {
                        LabeledContent("Signed in as", value: username.isEmpty ? "—" : username)
                    }
                    Button("Sign out", role: .destructive) {
                        Task { await auth.signOut(); dismiss() }
                    }
                }

                Section("Connection") {
                    HStack {
                        Text("Status")
                        Spacer()
                        if isChecking {
                            ProgressView()
                        } else if let healthError {
                            Label(healthError, systemImage: "xmark.octagon").foregroundStyle(.red).labelStyle(.titleOnly)
                        } else if health != nil {
                            Label("Online", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                        }
                    }
                    if let latency {
                        LabeledContent("Round trip", value: "\(Int((latency * 1000).rounded())) ms")
                    }
                    if let health {
                        LabeledContent("Server build", value: String(health.gitSha.prefix(8)))
                        LabeledContent("API level", value: "\(health.apiLevel)")
                    }
                    Button("Check again") { Task { await check() } }
                        .disabled(isChecking)
                }

                Section("About") {
                    LabeledContent("App", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—")
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(isPresented: $showComputers) {
                ComputersSheet()
            }
            .task(id: auth.address.origin) {
                await check()
            }
        }
    }

    private func check() async {
        isChecking = true
        healthError = nil
        defer { isChecking = false }
        let start = Date()
        do {
            health = try await auth.client.get("/api/health", authorized: false)
            latency = Date().timeIntervalSince(start)
        } catch {
            health = nil
            latency = nil
            healthError = error.localizedDescription
        }
    }
}

struct ComputersSheet: View {
    @Environment(AuthStore.self) private var auth
    @Environment(\.dismiss) private var dismiss
    @State private var statuses: [UUID: ComputerPing] = [:]
    @State private var newName = ""
    @State private var newAddress = ""
    @State private var newIcon = "desktopcomputer"
    @State private var addError: String?

    private enum ComputerPing {
        case checking
        case online(ms: Int)
        case offline
    }

    private let iconOptions: [(String, String)] = [
        ("laptopcomputer", "Laptop"),
        ("desktopcomputer", "PC"),
        ("macmini", "Mac mini"),
        ("server.rack", "Server")
    ]

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(auth.computers) { computer in
                        let isActive = computer.address == auth.address
                        Button {
                            Task {
                                await auth.selectComputer(computer)
                                Haptics.light()
                                dismiss()
                            }
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: computer.icon)
                                    .frame(width: 24)
                                    .foregroundStyle(isActive ? Color.accentColor : .secondary)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(computer.name)
                                        .font(.body.weight(isActive ? .semibold : .regular))
                                        .foregroundStyle(.primary)
                                    Text(computer.address?.displayString ?? computer.addressString)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                statusBadge(for: computer.id)
                                if isActive {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                        }
                        .swipeActions(edge: .trailing) {
                            if auth.computers.count > 1 && !isActive {
                                Button(role: .destructive) {
                                    auth.removeComputer(computer)
                                } label: {
                                    Label("Remove", systemImage: "trash")
                                }
                            }
                        }
                    }
                } header: {
                    Text("Saved computers")
                } footer: {
                    Text("Each computer keeps its own sign-in in Keychain.")
                }

                Section {
                    TextField("Name (e.g. MainWinPC)", text: $newName)
                        .autocorrectionDisabled()
                    TextField("Tailscale name or URL (e.g. mainwinpc)", text: $newAddress)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Picker("Icon", selection: $newIcon) {
                        ForEach(iconOptions, id: \.0) { symbol, label in
                            Label(label, systemImage: symbol).tag(symbol)
                        }
                    }
                    if let addError {
                        Text(addError)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                    Button("Add & Connect") {
                        addError = nil
                        guard let saved = auth.addComputer(name: newName, rawAddress: newAddress, icon: newIcon) else {
                            addError = "Enter a Tailscale machine name (e.g. mainwinpc) or full URL."
                            return
                        }
                        newName = ""
                        newAddress = ""
                        Task {
                            await auth.selectComputer(saved)
                            Haptics.success()
                            dismiss()
                        }
                    }
                    .disabled(newAddress.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } header: {
                    Text("Add computer")
                } footer: {
                    Text("Typing a short Tailscale name like \"mainwinpc\" automatically expands to http://mainwinpc.tail98a634.ts.net:8080.")
                }
            }
            .navigationTitle("Computers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Refresh") { Task { await pingAll() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await pingAll() }
        }
    }

    @ViewBuilder
    private func statusBadge(for id: UUID) -> some View {
        switch statuses[id] ?? .checking {
        case .checking:
            ProgressView().controlSize(.small)
        case .online(let ms):
            HStack(spacing: 4) {
                Circle().fill(.green).frame(width: 7, height: 7)
                Text("\(ms)ms").font(.caption2).foregroundStyle(.secondary)
            }
        case .offline:
            HStack(spacing: 4) {
                Circle().fill(.secondary.opacity(0.4)).frame(width: 7, height: 7)
                Text("Offline").font(.caption2).foregroundStyle(.secondary)
            }
        }
    }

    private func pingAll() async {
        for computer in auth.computers { statuses[computer.id] = .checking }
        await withTaskGroup(of: (UUID, ComputerPing).self) { group in
            for computer in auth.computers {
                guard let addr = computer.address else { continue }
                let id = computer.id
                group.addTask {
                    let start = Date()
                    var req = URLRequest(url: addr.url("/api/health"))
                    req.timeoutInterval = 3
                    req.setValue(addr.origin, forHTTPHeaderField: "Origin")
                    do {
                        let (_, response) = try await URLSession.shared.data(for: req)
                        if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                            let ms = Int((Date().timeIntervalSince(start) * 1000).rounded())
                            return (id, .online(ms: ms))
                        }
                        return (id, .offline)
                    } catch {
                        return (id, .offline)
                    }
                }
            }
            for await (id, result) in group {
                statuses[id] = result
            }
        }
    }
}
