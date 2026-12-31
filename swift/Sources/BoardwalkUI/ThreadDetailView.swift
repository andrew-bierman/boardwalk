import SwiftUI
import BoardwalkKit

/// A thread, with its replies, and a place to answer it.
public struct ThreadDetailView: View {
    /// The board, as the app holds it.
    @Bindable var store: BoardStore

    public init(store: BoardStore) {
        self.store = store
    }

    public var body: some View {
        VStack(spacing: 0) {
            if store.messages.isEmpty {
                ContentUnavailableView(
                    "Nothing here",
                    systemImage: "text.bubble",
                    description: Text("Pick a thread to read it.")
                )
                .frame(maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(Array(store.messages.enumerated()), id: \.element.id) { index, message in
                            MessageRow(message: message, isRoot: index == 0)
                            if index > 0 {
                                Divider().padding(.leading, 38)
                            }
                        }
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                Divider()
                ComposerBar(
                    text: $store.composerText,
                    isWriting: store.isWriting,
                    prompt: "Reply in this thread",
                    onSend: { Task { await store.send() } }
                )
            }
        }
        .navigationTitle("Thread")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }
}
