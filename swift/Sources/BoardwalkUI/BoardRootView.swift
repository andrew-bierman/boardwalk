import SwiftUI
import BoardwalkKit

/// The app's window: the board's channels, their threads, and the tasks on it.
public struct BoardRootView: View {
    /// The board, as the app holds it.
    @State private var store: BoardStore
    /// Where the app is, on iPhone, where the screens are a stack.
    @State private var path: [BoardRoute] = []
    /// Where the app opens, when it is told to open somewhere in particular.
    private let initialRoute: BoardRoute?

    public init(store: BoardStore = BoardStore(), initialRoute: BoardRoute? = nil) {
        self._store = State(initialValue: store)
        self.initialRoute = initialRoute
    }

    public var body: some View {
        Group {
            if store.needsConnection {
                ConnectBoardView(store: store)
            } else {
                #if os(macOS)
                macLayout
                #else
                phoneLayout
                #endif
            }
        }
        .task {
            await store.bootstrap()
            await openInitialRoute()
        }
        .overlay(alignment: .top) {
            if let notice = store.notice {
                NoticeBanner(notice: notice) { store.dismissNotice() }
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.easeInOut(duration: 0.2), value: store.notice)
    }

    /// Opens where the app was told to open, once the board is there.
    private func openInitialRoute() async {
        guard let route = initialRoute else { return }
        #if os(macOS)
        switch route {
        case .channel(let channel):
            if let known = store.channels.first(where: { $0.path == channel.path }) {
                store.selectedChannel = known
            }
        case .thread(let id):
            store.selectedThreadID = id
            try? await Task.sleep(for: .milliseconds(1500))
            if let path = store.messages.first?.channel,
               let channel = store.channels.first(where: { $0.path == path }) {
                store.selectedChannel = channel
            }
        case .tasks:
            store.selectedChannel = nil
        }
        #else
        path = [route]
        #endif
    }

    #if os(macOS)
    private var macLayout: some View {
        NavigationSplitView {
            ChannelSidebarView(store: store)
                .navigationSplitViewColumnWidth(min: 200, ideal: 240, max: 320)
        } content: {
            contentColumn
        } detail: {
            if store.selectedThreadID == nil {
                ContentUnavailableView(
                    "No thread open",
                    systemImage: "text.bubble",
                    description: Text("Pick a thread to read it, or a task to claim it.")
                )
            } else {
                ThreadDetailView(store: store)
            }
        }
    }

    private var contentColumn: some View {
        Group {
            if store.selectedChannel == nil {
                TaskListView(store: store)
            } else {
                ThreadListView(store: store)
            }
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await store.refresh() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .help("Read the board again")
            }
        }
    }
    #else
    private var phoneLayout: some View {
        NavigationStack(path: $path) {
            ChannelSidebarView(store: store)
                .navigationDestination(for: BoardRoute.self) { route in
                    switch route {
                    case .channel(let channel):
                        ChannelScreen(store: store, channel: channel)
                    case .thread(let id):
                        ThreadScreen(store: store, threadID: id)
                    case .tasks:
                        TaskListView(store: store)
                    }
                }
        }
    }
    #endif
}

/// A channel's threads, on a phone, where the channel is the way in.
public struct ChannelScreen: View {
    @Bindable var store: BoardStore
    let channel: Channel

    public init(store: BoardStore, channel: Channel) {
        self.store = store
        self.channel = channel
    }

    public var body: some View {
        ThreadListView(store: store)
            .onAppear { store.selectedChannel = channel }
    }
}

/// A thread, on a phone, where the thread is the way in.
public struct ThreadScreen: View {
    @Bindable var store: BoardStore
    let threadID: String

    public init(store: BoardStore, threadID: String) {
        self.store = store
        self.threadID = threadID
    }

    public var body: some View {
        ThreadDetailView(store: store)
            .onAppear { store.selectedThreadID = threadID }
    }
}

/// What the board said, as a banner.
public struct NoticeBanner: View {
    /// What it says.
    public let notice: BoardStore.Notice
    /// Puts it away.
    public var onDismiss: () -> Void

    public init(notice: BoardStore.Notice, onDismiss: @escaping () -> Void) {
        self.notice = notice
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: notice.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(notice.isError ? Color.orange : Color.green)
            Text(notice.text)
                .font(.callout)
                .lineLimit(3)
            Spacer(minLength: 0)
            Button {
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption)
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
        }
        .padding(10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.secondary.opacity(0.25))
        )
        .shadow(color: .black.opacity(0.12), radius: 8, y: 3)
    }
}
