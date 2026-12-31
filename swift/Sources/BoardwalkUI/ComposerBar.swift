import SwiftUI

/// Where a message is written, and sent.
public struct ComposerBar: View {
    /// What the user is writing.
    @Binding var text: String
    /// Whether a write is on its way.
    var isWriting: Bool
    /// What the bar is for: a reply, or a new thread.
    var prompt: String
    /// Sends what was written.
    var onSend: () -> Void

    public init(
        text: Binding<String>,
        isWriting: Bool,
        prompt: String,
        onSend: @escaping () -> Void
    ) {
        self._text = text
        self.isWriting = isWriting
        self.prompt = prompt
        self.onSend = onSend
    }

    public var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(prompt, text: $text, axis: .vertical)
                .textFieldStyle(.plain)
                .lineLimit(1...5)
                .padding(8)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
                .onSubmit(onSend)
            Button(action: onSend) {
                if isWriting {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title2)
                }
            }
            .buttonStyle(.plain)
            .disabled(isWriting || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("Send")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.bar)
    }
}
