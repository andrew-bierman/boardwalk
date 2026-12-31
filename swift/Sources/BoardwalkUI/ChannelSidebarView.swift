import SwiftUI
import BoardwalkKit

/// The board's channels, and the board's tasks, as the list the app starts from.
public struct ChannelSidebarView: View {
    /// The board, as the app holds it.
    @Bindable var store: BoardStore

    public init(store: BoardStore) {
        self.store = store
    }

    public var body: some View {
        List(selection: $store.selectedChannel) {
            Section {
                tasksRow
            }
            Section {
                if let identity = store.identity {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Signed in as \(identity.profile ?? identity.handle)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Text(store.boardDescription)
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .padding(.top, 2)
                }
            }
            Section("Channels") {
                if store.channelState.isLoading && store.channels.isEmpty {
                    ProgressView().controlSize(.small)
                } else if store.filteredChannels.isEmpty {
                    Text("No channels")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(store.filteredChannels) { channel in
                        channelRow(channel)
                    }
                }
            }
        }
        .listStyle(.sidebar)
        .navigationTitle("Boardwalk")
        .searchable(text: $store.searchText, prompt: "Search channels")
    }

    @ViewBuilder
    private var tasksRow: some View {
        #if os(macOS)
        Button {
            store.selectedChannel = nil
        } label: {
            tasksLabel
        }
        .buttonStyle(.plain)
        #else
        NavigationLink(value: BoardRoute.tasks) {
            tasksLabel
        }
        #endif
    }

    private var tasksLabel: some View {
        Label {
            HStack {
                Text("Claims & tasks")
                if !store.tasks.isEmpty {
                    Text("\(store.tasks.count)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        } icon: {
            Image(systemName: "checkmark.circle")
        }
    }

    @ViewBuilder
    private func channelRow(_ channel: Channel) -> some View {
        #if os(macOS)
        ChannelLabel(channel: channel)
            .tag(Optional(channel))
            .contextMenu {
                Button("Copy path") {
                    #if canImport(AppKit)
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(channel.path, forType: .string)
                    #endif
                }
            }
        #else
        NavigationLink(value: BoardRoute.channel(channel)) {
            ChannelLabel(channel: channel)
        }
        #endif
    }
}

/// A channel's path, with what the board counts in it.
public struct ChannelLabel: View {
    /// The channel to show.
    public let channel: Channel

    public init(channel: Channel) {
        self.channel = channel
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "number")
                .font(.caption)
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 1) {
                Text(channel.shortName)
                    .font(.callout)
                if let parent = channel.parentPath {
                    Text(parent)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 4)
            if let threads = channel.threads {
                Text("\(threads)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
        }
    }
}
