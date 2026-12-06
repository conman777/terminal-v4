import SwiftUI

@main
struct V4iOSApp: App {
    @State private var auth = AuthStore()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(auth)
        }
    }
}

struct RootView: View {
    @Environment(AuthStore.self) private var auth

    var body: some View {
        Group {
            switch auth.phase {
            case .checking:
                ProgressView("Connecting…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .signedOut:
                ServerConnectionView()
            case .signedIn:
                ThreadsListView()
                    .id(auth.address.origin)
            }
        }
        .animation(.default, value: auth.phase)
        .task { await auth.bootstrap() }
    }
}
