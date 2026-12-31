import Foundation
import BoardwalkKit

/// How the board's own words and numbers are shown.
public enum BoardFormat {
    /// A moment as ago: "4m", "3h", "2d", or a date for anything older.
    public static func relativeTime(_ iso: String) -> String {
        guard let date = parse(iso) else { return iso }
        let seconds = Date().timeIntervalSince(date)
        if seconds < 0 { return "now" }
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m" }
        if seconds < 86400 { return "\(Int(seconds / 3600))h" }
        if seconds < 86400 * 7 { return "\(Int(seconds / 86400))d" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    /// The moment, in full.
    public static func absoluteTime(_ iso: String) -> String {
        guard let date = parse(iso) else { return iso }
        return date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }

    /// When a claim ends, as a moment.
    public static func untilTime(_ iso: String) -> String {
        guard let date = parse(iso) else { return iso }
        return "until " + date.formatted(.dateTime.hour().minute())
    }

    /// Reads a moment of the board's own.
    public static func parse(_ iso: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: iso) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: iso)
    }

    /// The first line of a message, for a row that shows one.
    public static func preview(_ text: String, limit: Int = 120) -> String {
        let oneLine = text
            .split(separator: "\n", omittingEmptySubsequences: true)
            .first
            .map(String.init) ?? ""
        return oneLine.count > limit ? String(oneLine.prefix(limit)) + "…" : oneLine
    }
}
