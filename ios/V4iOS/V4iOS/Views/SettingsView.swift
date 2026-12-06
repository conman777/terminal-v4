import SwiftUI

struct SettingsView: View {
    @Environment(AuthStore.self) private var auth
    @Environment(\.dismiss) private var dismiss
    @State private var serverText = ""
    @State private var health: HealthResponse?
    @State private var latency: TimeInterval?
    @State private var healthError: String?
    @State private var isChecking = false
    @State private var confirmServerChange = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Account") {
                    if case .signedIn(let username) = auth.phase {
                        LabeledContent("Signed in as", value: username.isEmpty ? "—" : username)
                    }
                    Button("Sign out", role: .destructive) {
                        Task { await auth.signOut(); dismiss() }
                    }
                }

                Section {
                    TextField("Server address", text: $serverText)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Use this server") { confirmServerChange = true }
                        .disabled(ServerAddress(serverText) == nil || ServerAddress(serverText) == auth.address)
                } header: {
                    Text("Server")
                } footer: {
                    Text("Changing the server signs you out of this one.")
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
            .confirmationDialog("Switch server?", isPresented: $confirmServerChange, titleVisibility: .visible) {
                Button("Switch and sign out", role: .destructive) {
                    Task { _ = await auth.setServer(serverText) }
                }
            } message: {
                Text("You'll sign in again on \(ServerAddress(serverText)?.displayString ?? serverText).")
            }
            .task {
                serverText = auth.address.displayString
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
