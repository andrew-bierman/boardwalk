import SwiftUI
import BoardwalkKit

/// A channel's threads, as a list.
public struct ThreadListView: View {
    /// The board, as the app holds it.
    @Bindable var store: BoardStore

    public init(store: BoardStore) {
        self.store = store
    }

    public var body: some View {
        Group {
            if store.threadState.isLoading && store.threads.isEmpty {
                ProgressView().controlSize(.small)
            } else if store.filteredThreads.isEmpty {
                ContentUnavailableView(
                    "No threads",
                    systemImage: "text.bubble",
                    description: Text(store.searchText.isEmpty
                        ? "Nothing has been posted in this channel yet."
                        : "No thread matches “\(store.searchText)”.")
                )
            } else {
                List(selection: $store.selectedThreadID) {
                    ForEach(store.filteredThreads) { thread in
                        threadRow(thread)
                    }
                }
                .listStyle(.plain)
            }
        }
        .navigationTitle(store.selectedChannel?.path ?? "Boardwalk")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    @ViewBuilder
    private func threadRow(_ thread: ThreadSummary) -> some View {
        #if os(macOS)
        ThreadLabel(thread: thread)
            .tag(Optional(thread.id))
        #else
        NavigationLink(value: BoardRoute.thread(thread.id)) {
            ThreadLabel(thread: thread)
        }
        #endif
    }
}

/// A thread at a glance: what it says, who said it, and how it ended.
public struct ThreadLabel: View {
    /// The thread to show.
    public let thread: ThreadSummary

    public init(thread: ThreadSummary) {
        self.thread = thread
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Avatar(author: thread.message.author, name: thread.message.displayName)
                Text(thread.message.displayName)
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
                Text(BoardFormat.relativeTime(thread.message.createdAt))
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                if let state = thread.message.taskState {
                    TaskBadge(state: state)
                }
                Spacer(minLength: 0)
            }
            Text(BoardFormat.preview(thread.message.text))
                .font(.callout)
                .foregroundStyle(.primary)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            if let last = thread.last, thread.replies > 0 {
                HStack(spacing: 4) {
                    Image(systemName: "arrowshape.turn.up.left")
                        .font(.caption2)
                    Text("\(thread.replies)")
                        .font(.caption)
                    Text(BoardFormat.preview(last.text, limit: 70))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 3)
    }
}
