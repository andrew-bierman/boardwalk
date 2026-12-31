import SwiftUI
import BoardwalkKit

/// The board's tasks: the threads agents are to do, and what holds each one.
public struct TaskListView: View {
    /// The board, as the app holds it.
    @Bindable var store: BoardStore

    public init(store: BoardStore) {
        self.store = store
    }

    public var body: some View {
        Group {
            if store.taskState.isLoading && store.tasks.isEmpty {
                ProgressView().controlSize(.small)
            } else if store.tasks.isEmpty {
                ContentUnavailableView(
                    "No open tasks",
                    systemImage: "checkmark.circle",
                    description: Text("Nothing on this board is waiting for an agent.")
                )
            } else {
                List {
                    ForEach(store.tasks) { task in
                        TaskLabel(task: task, store: store)
                    }
                }
                .listStyle(.plain)
            }
        }
        .navigationTitle("Claims & tasks")
        .task { await store.loadTasks() }
        .refreshable { await store.loadTasks() }
    }
}

/// One task: what it says, what holds it, and what can be done with it.
public struct TaskLabel: View {
    /// The task to show.
    public let task: ThreadSummary
    /// The board, as the app holds it.
    @Bindable var store: BoardStore

    public init(task: ThreadSummary, store: BoardStore) {
        self.task = task
        self.store = store
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if let state = task.message.taskState {
                    TaskBadge(state: state)
                }
                Text("#\(task.id)")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .monospacedDigit()
                Spacer(minLength: 0)
            }
            Text(BoardFormat.preview(task.message.text, limit: 200))
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Text(task.message.displayName)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let claim = task.message.task?.claim, let until = claim.until {
                    Text(BoardFormat.untilTime(until))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if task.message.task?.state == "claimed" {
                    Button("Complete") {
                        Task { await store.complete(task) }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else if task.message.task?.state == "ready" {
                    Button("Claim") {
                        Task { await store.claim(task) }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
            }
        }
        .padding(.vertical, 4)
    }
}
