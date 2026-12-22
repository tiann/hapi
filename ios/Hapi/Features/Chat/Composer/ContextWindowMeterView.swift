import HapiClient
import HapiProtocol
import SwiftUI

/// Compact 18pt circular context-window meter button placed in the composer.
/// Tapping opens `ContextWindowDetailSheet` with token breakdown and CLI quotas.
struct ContextWindowRingButton: View {
    let metrics: ContextWindowMetrics
    let onTap: () -> Void

    private var ringColor: Color {
        switch metrics.severity {
        case .normal: .secondary
        case .warning: .orange
        case .danger: .red
        }
    }

    private var progress: Double {
        metrics.fractionUsed ?? 0.35
    }

    private var accessibilityText: String {
        if let pct = metrics.usedPercent, let max = metrics.maxContextSize {
            return String(
                format: String(localized: "Context %lld%% used, %@ of %@ tokens"),
                Int64(pct),
                ContextWindowMetrics.formatTokens(metrics.contextSize),
                ContextWindowMetrics.formatTokens(max)
            )
        }
        return String(
            format: String(localized: "Context %@ tokens used"),
            ContextWindowMetrics.formatTokens(metrics.contextSize)
        )
    }

    var body: some View {
        Button(action: onTap) {
            ZStack {
                Circle()
                    .stroke(ringColor.opacity(0.22), lineWidth: 2.5)
                Circle()
                    .trim(from: 0, to: max(0.05, progress))
                    .stroke(ringColor, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 18, height: 18)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityText)
        .accessibilityIdentifier("composer.context-meter")
    }
}

/// Sheet presenting the active session's context window breakdown alongside the
/// hub's live CLI account quotas (with manual refresh).
struct ContextWindowDetailSheet: View {
    let metrics: ContextWindowMetrics
    let api: APIClient
    var preferredMachineId: String? = nil
    @Environment(\.dismiss) private var dismiss

    private var progressTint: Color {
        switch metrics.severity {
        case .normal: .accentColor
        case .warning: .orange
        case .danger: .red
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    contextCard
                    UsageQuotasSection(api: api, preferredMachineId: preferredMachineId)
                }
                .padding(16)
            }
            .background(Color(uiColor: .systemGroupedBackground))
            .navigationTitle("Context & Quotas")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private var contextCard: some View {
        DashboardCard {
            HStack(alignment: .firstTextBaseline) {
                Text("Context window")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if let usedPercent = metrics.usedPercent {
                    Text(verbatim: "\(usedPercent)%")
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(progressTint)
                }
            }

            if let fraction = metrics.fractionUsed {
                ProgressView(value: fraction, total: 1)
                    .tint(progressTint)
                    .accessibilityHidden(true)
            }

            VStack(alignment: .leading, spacing: 8) {
                if let maxContext = metrics.maxContextSize {
                    metricRow(
                        label: "Used",
                        value: "\(ContextWindowMetrics.formatTokens(metrics.contextSize)) / \(ContextWindowMetrics.formatTokens(maxContext))"
                    )
                    if let remaining = metrics.remainingPercent {
                        metricRow(label: "Remaining", value: "\(remaining)%")
                    }
                } else {
                    metricRow(label: "Used", value: ContextWindowMetrics.formatTokens(metrics.contextSize))
                }
                if metrics.cacheRead > 0 {
                    metricRow(label: "Cache read", value: ContextWindowMetrics.formatTokens(metrics.cacheRead))
                }
                if metrics.cacheCreation > 0 {
                    metricRow(label: "Cache write", value: ContextWindowMetrics.formatTokens(metrics.cacheCreation))
                }
                if metrics.inputTokens > 0 || metrics.outputTokens > 0 {
                    metricRow(
                        label: "Last turn",
                        value: "↑ \(ContextWindowMetrics.formatTokens(metrics.inputTokens)) · ↓ \(ContextWindowMetrics.formatTokens(metrics.outputTokens))"
                    )
                }
                if let model = metrics.model, !model.isEmpty {
                    metricRow(label: "Model", value: model)
                }
            }
            .font(.subheadline)
        }
    }

    private func metricRow(label: LocalizedStringKey, value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
                .foregroundStyle(.secondary)
            Spacer(minLength: 12)
            Text(verbatim: value)
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(.middle)
        }
    }
}
