import HapiClient
import HapiUI
import SwiftUI

/// Compact 2-row touch virtual key bar floating cleanly above the keyboard.
///
/// Row 1 keeps essential TUI/shell controls (`Esc`, `Tab`, sticky `Ctrl`, sticky `Alt`,
/// and arrow cluster) pinned in fixed positions. Row 2 offers a horizontally scrollable
/// strip of high-frequency control chords & shell symbols plus a trailing keyboard toggle.
struct TerminalQuickKeysBar: View {
    let modifiers: TerminalModifierState
    let isKeyboardFocused: Bool
    let isEnabled: Bool
    let onSpecialKey: (TerminalSpecialKey) -> Void
    let onSequence: (String) -> Void
    let onToggleCtrl: () -> Void
    let onToggleAlt: () -> Void
    let onPaste: () -> Void
    let onToggleKeyboard: () -> Void

    @Environment(\.hapiTheme) private var theme

    private struct QuickItem: Identifiable {
        let id: String
        let label: String
        let sequence: String
        let accessibility: String
    }

    private static let secondaryKeys: [QuickItem] = [
        QuickItem(id: "ctrl-c", label: "⌃C", sequence: "\u{03}", accessibility: "Control C"),
        QuickItem(id: "ctrl-d", label: "⌃D", sequence: "\u{04}", accessibility: "Control D"),
        QuickItem(id: "ctrl-z", label: "⌃Z", sequence: "\u{1a}", accessibility: "Control Z"),
        QuickItem(id: "ctrl-l", label: "⌃L", sequence: "\u{0c}", accessibility: "Clear screen"),
        QuickItem(id: "shift-tab", label: "⇧Tab", sequence: "\u{1b}[Z", accessibility: "Shift Tab"),
        QuickItem(id: "slash", label: "/", sequence: "/", accessibility: "Slash"),
        QuickItem(id: "dash", label: "-", sequence: "-", accessibility: "Hyphen"),
        QuickItem(id: "pipe", label: "|", sequence: "|", accessibility: "Pipe"),
        QuickItem(id: "tilde", label: "~", sequence: "~", accessibility: "Tilde"),
        QuickItem(id: "underscore", label: "_", sequence: "_", accessibility: "Underscore"),
        QuickItem(id: "home", label: "Home", sequence: "\u{1b}[H", accessibility: "Home"),
        QuickItem(id: "end", label: "End", sequence: "\u{1b}[F", accessibility: "End"),
        QuickItem(id: "pgup", label: "PgUp", sequence: "\u{1b}[5~", accessibility: "Page Up"),
        QuickItem(id: "pgdn", label: "PgDn", sequence: "\u{1b}[6~", accessibility: "Page Down"),
    ]

    var body: some View {
        VStack(spacing: 6) {
            // Row 1: Fixed high-frequency TUI/shell controls + arrow keys.
            HStack(spacing: 5) {
                keyCap("Esc", accessibility: "Escape") {
                    onSpecialKey(.escape)
                }
                keyCap("Tab", accessibility: "Tab") {
                    onSpecialKey(.tab)
                }
                modifierCap("Ctrl", active: modifiers.ctrl, accessibility: "Control modifier") {
                    onToggleCtrl()
                }
                modifierCap("Alt", active: modifiers.alt, accessibility: "Alt modifier") {
                    onToggleAlt()
                }
                Spacer(minLength: 2)
                arrowCap("chevron.left", accessibility: "Arrow left") {
                    onSpecialKey(.arrowLeft)
                }
                arrowCap("chevron.down", accessibility: "Arrow down") {
                    onSpecialKey(.arrowDown)
                }
                arrowCap("chevron.up", accessibility: "Arrow up") {
                    onSpecialKey(.arrowUp)
                }
                arrowCap("chevron.right", accessibility: "Arrow right") {
                    onSpecialKey(.arrowRight)
                }
            }

            // Row 2: Scrollable chords & shell symbols + Paste + Keyboard toggle.
            HStack(spacing: 6) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 5) {
                        ForEach(Self.secondaryKeys) { item in
                            keyCap(item.label, accessibility: item.accessibility, compact: true) {
                                onSequence(item.sequence)
                            }
                        }
                        Button {
                            HapiHaptics.light()
                            onPaste()
                        } label: {
                            Label("Paste", systemImage: "doc.on.clipboard")
                                .labelStyle(.titleAndIcon)
                                .font(.system(size: 12, weight: .medium))
                                .padding(.horizontal, 9)
                                .frame(height: 30)
                                .background(keyBackground, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(theme.textPrimary)
                        .disabled(!isEnabled)
                    }
                }

                Button {
                    HapiHaptics.light()
                    onToggleKeyboard()
                } label: {
                    Image(systemName: isKeyboardFocused ? "keyboard.chevron.compact.down" : "keyboard")
                        .font(.system(size: 14, weight: .medium))
                        .frame(width: 34, height: 30)
                        .background(keyBackground, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
                .foregroundStyle(theme.textSecondary)
                .accessibilityLabel(isKeyboardFocused ? String(localized: "Hide keyboard") : String(localized: "Show keyboard"))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 7)
        .background(theme.surface)
        .overlay(alignment: .top) {
            Divider().overlay(theme.divider)
        }
    }

    private var keyBackground: Color {
        theme.isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.06)
    }

    private func keyCap(
        _ title: String,
        accessibility: String,
        compact: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            HapiHaptics.light()
            action()
        } label: {
            Text(verbatim: title)
                .font(.system(size: compact ? 12 : 12.5, weight: .medium, design: .monospaced))
                .lineLimit(1)
                .padding(.horizontal, compact ? 8 : 9)
                .frame(minWidth: compact ? 30 : 38, minHeight: compact ? 30 : 32)
                .background(keyBackground, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .foregroundStyle(theme.textPrimary)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : 0.45)
        .accessibilityLabel(accessibility)
    }

    private func modifierCap(
        _ title: String,
        active: Bool,
        accessibility: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            HapiHaptics.light()
            action()
        } label: {
            Text(verbatim: title)
                .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                .lineLimit(1)
                .padding(.horizontal, 9)
                .frame(minWidth: 38, minHeight: 32)
                .background(
                    active ? theme.accent : keyBackground,
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
        }
        .buttonStyle(.plain)
        .foregroundStyle(active ? Color.white : theme.textPrimary)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : 0.45)
        .accessibilityLabel(accessibility)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func arrowCap(_ systemImage: String, accessibility: String, action: @escaping () -> Void) -> some View {
        Button {
            HapiHaptics.light()
            action()
        } label: {
            Image(systemName: systemImage)
                .font(.system(size: 13, weight: .semibold))
                .frame(width: 32, height: 32)
                .background(keyBackground, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .foregroundStyle(theme.textPrimary)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : 0.45)
        .accessibilityLabel(accessibility)
    }
}
