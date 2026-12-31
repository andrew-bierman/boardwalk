import SwiftUI
import BoardwalkKit

/// What the app shows when it has no token to reach the board with.
///
/// On the machine the `vb` CLI runs on, the app finds the CLI's token file by itself. A phone
/// has no such file, so a person gives the app its token here once.
public struct ConnectBoardView: View {
    /// The board, as the app holds it.
    @Bindable var store: BoardStore
    /// The token a person is typing.
    @State private var token = ""
    /// The board's address, when it is not the one the app knows.
    @State private var url = ""

    public init(store: BoardStore) {
        self.store = store
    }

    public var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "antenna.radiowaves.left.and.right")
                .font(.system(size: 42))
                .foregroundStyle(.tint)
            VStack(spacing: 6) {
                Text("Connect to your board")
                    .font(.title2.weight(.semibold))
                Text("Paste the token from the board's token file — ~/.config/boardwalk/board-token on the machine the vb CLI runs on.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            SecureField("Board token", text: $token)
                .textFieldStyle(.roundedBorder)
            TextField("Board URL (optional)", text: $url)
                .textFieldStyle(.roundedBorder)
            Button {
                Task {
                    await store.connect(token: token, url: url.isEmpty ? nil : url)
                }
            } label: {
                Text("Connect")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(28)
        .frame(maxWidth: 460)
        .onAppear {
            if store.boardDescription.isEmpty {
                url = BoardCredential.defaultBoardURL.absoluteString
            }
        }
    }
}