import SwiftUI

struct ServerConnectionView: View {
    @Environment(AuthStore.self) private var auth
    @State private var serverText = ""
    @State private var username = ""
    @State private var password = ""
    @State private var mode: AuthMode?
    @State private var isProbing = false
    @State private var isSigningIn = false
    @State private var errorMessage: String?
    @FocusState private var focus: Field?

    private enum Field { case server, username, password }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Server address", text: $serverText)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .server)
                        .submitLabel(.go)
                        .onSubmit { Task { await probe() } }
                    Button {
                        Task { await probe() }
                    } label: {
                        HStack {
                            Text(mode == nil ? "Connect" : "Check again")
                            Spacer()
                            if isProbing { ProgressView() }
                        }
                    }
                    .disabled(isProbing || serverText.trimmingCharacters(in: .whitespaces).isEmpty)
                } header: {
                    Text("Server")
                } footer: {
                    Text("Your Mac's V4 address. On your phone, use the Tailscale address and keep Tailscale connected.")
                }

                if let mode {
                    Section {
                        TextField("Username", text: $username)
                            .textContentType(.username)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($focus, equals: .username)
                            .submitLabel(mode == .password ? .next : .go)
                            .onSubmit {
                                if mode == .password { focus = .password } else { Task { await signIn() } }
                            }
                        if mode == .password {
                            SecureField("Password", text: $password)
                                .textContentType(.password)
                                .focused($focus, equals: .password)
                                .submitLabel(.go)
                                .onSubmit { Task { await signIn() } }
                        }
                        Button {
                            Task { await signIn() }
                        } label: {
                            HStack {
                                Text("Sign in").bold()
                                Spacer()
                                if isSigningIn { ProgressView() }
                            }
                        }
                        .disabled(!canSignIn)
                    } header: {
                        Text(mode == .password ? "Sign in" : "Sign in with your username")
                    } footer: {
                        if mode == .localTesting {
                            Text("This server uses username sign-in. Use the same username as on your Mac to see your threads.")
                        }
                    }
                }

                if let errorMessage {
                    Section {
                        Label(errorMessage, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("V4")
            .onAppear {
                serverText = auth.address.displayString
                username = auth.lastUsername
                mode = auth.mode
                if mode == nil { Task { await probe() } }
            }
        }
    }

    private var canSignIn: Bool {
        guard !isSigningIn, !username.trimmingCharacters(in: .whitespaces).isEmpty else { return false }
        return mode != .password || !password.isEmpty
    }

    private func probe() async {
        isProbing = true
        errorMessage = nil
        defer { isProbing = false }
        guard await auth.setServer(serverText) else {
            errorMessage = "Enter an address like http://my-mac.tailnet.ts.net:8080"
            return
        }
        serverText = auth.address.displayString
        do {
            mode = try await auth.probeMode()
            focus = .username
        } catch {
            mode = nil
            errorMessage = error.localizedDescription
        }
    }

    private func signIn() async {
        guard canSignIn else { return }
        isSigningIn = true
        errorMessage = nil
        defer { isSigningIn = false }
        do {
            if mode == .password {
                try await auth.signIn(username: username, password: password)
            } else {
                try await auth.signInLocal(username: username)
            }
            password = ""
            Haptics.success()
        } catch {
            errorMessage = error.localizedDescription
            Haptics.error()
        }
    }
}
