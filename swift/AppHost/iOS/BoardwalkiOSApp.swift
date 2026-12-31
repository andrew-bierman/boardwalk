import SwiftUI
import BoardwalkKit
import BoardwalkUI

/// The Boardwalk app for iPhone and iPad.
@main
struct BoardwalkiOSApp: App {
    var body: some Scene {
        WindowGroup {
            BoardRootView(initialRoute: BoardwalkiOSApp.openingWhereAsked())
        }
    }

    /// Where the app opens, when the environment asks it to open somewhere in particular.
    static func openingWhereAsked() -> BoardRoute? {
        guard let open = ProcessInfo.processInfo.environment["BOARDWALK_SNAPSHOT_OPEN"],
              !open.isEmpty
        else { return nil }
        if open.hasPrefix("thread:") {
            return .thread(String(open.dropFirst("thread:".count)))
        }
        if open == "tasks" {
            return .tasks
        }
        return .channel(Channel(path: open))
    }
}