import AppKit
import SwiftUI
import BoardwalkKit
import BoardwalkUI

/// The Boardwalk app for macOS.
@main
struct BoardwalkMacApp: App {
    /// The board, as the app holds it.
    @State private var store = BoardStore()

    var body: some Scene {
        WindowGroup("Boardwalk") {
            BoardRootView(store: store)
                .frame(minWidth: 860, minHeight: 560)
                .task { await BoardwalkSnapshot.takeIfAsked(store: store) }
        }
        .defaultSize(width: 1180, height: 760)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }
    }
}

/// Writes a picture of the app's own window, when one is asked for.
///
/// Started with `BOARDWALK_SNAPSHOT=/path/to/boardwalk.png`, and with
/// `BOARDWALK_SNAPSHOT_OPEN` naming where to open first — a channel's path, `thread:<id>`, or
/// `tasks` — the app opens there, writes the picture once the board is on screen, and quits.
/// It captures its own window, so it needs no screen-recording permission, and it touches
/// nothing on the machine but the file it was asked for.
enum BoardwalkSnapshot {
    /// How long to let the board load before the picture is taken.
    static let settleTime: Duration = .seconds(4)
    /// How long to let the opened place load.
    static let openTime: Duration = .seconds(6)
    /// How long to wait for the window to be on screen.
    static let windowWait: Duration = .milliseconds(500)

    static func takeIfAsked(store: BoardStore) async {
        guard let path = ProcessInfo.processInfo.environment["BOARDWALK_SNAPSHOT"] else { return }
        try? await Task.sleep(for: settleTime)
        let open = ProcessInfo.processInfo.environment["BOARDWALK_SNAPSHOT_OPEN"] ?? ""
        await MainActor.run {
            if open.hasPrefix("thread:") {
                store.selectedThreadID = String(open.dropFirst("thread:".count))
            } else if !open.isEmpty && open != "tasks" {
                store.selectedChannel = store.channels.first(where: { $0.path == open })
            } else {
                store.selectedChannel = nil
            }
        }
        try? await Task.sleep(for: openTime)
        // The window may still be on its way to the screen; wait for it rather than miss it.
        for _ in 0..<40 {
            let ready = await MainActor.run { () -> Bool in
                guard let window = NSApp.windows.first(where: { $0.isVisible }) else { return false }
                window.display()
                return true
            }
            if ready {
                await MainActor.run { write(to: path) }
                return
            }
            try? await Task.sleep(for: windowWait)
        }
        await MainActor.run { write(to: path) }
    }

    @MainActor
    private static func write(to path: String) {
        NSApp.activate(ignoringOtherApps: true)
        guard let window = NSApp.windows.first(where: { $0.isVisible }) else {
            FileHandle.standardError.write(Data("no window to capture\n".utf8))
            NSApp.terminate(nil)
            return
        }
        window.orderFrontRegardless()
        window.makeKeyAndOrderFront(nil)
        // A resize makes every column lay out again, which the picture needs.
        window.setContentSize(NSSize(width: 1180, height: 760))
        window.layoutIfNeeded()
        window.display()
        guard let view = window.contentView else {
            FileHandle.standardError.write(Data("no window's view\n".utf8))
            NSApp.terminate(nil)
            return
        }
        // Let the split view finish laying out its columns before the picture is taken.
        view.layoutSubtreeIfNeeded()
        window.layoutIfNeeded()
        view.displayIfNeeded()
        window.display()
        view.layer?.setNeedsDisplay()
        CATransaction.flush()
        guard let data = picture(of: view) else {
            FileHandle.standardError.write(Data("no picture\n".utf8))
            NSApp.terminate(nil)
            return
        }
        try? data.write(to: URL(fileURLWithPath: path))
        NSApp.terminate(nil)
    }

    /// The picture of a view, as the view draws itself.
    @MainActor
    private static func picture(of view: NSView) -> Data? {
        let bounds = view.bounds
        guard bounds.width > 0, bounds.height > 0 else { return nil }
        guard let rep = view.bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
        view.cacheDisplay(in: bounds, to: rep)
        return rep.representation(using: .png, properties: [:])
    }
}