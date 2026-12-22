import CoreGraphics
import HapiClient
import HapiProtocol
import SwiftUI

/// One user-bubble attachment: image mimes with a decodable `previewUrl`
/// data URL render a thumbnail (web `MessageAttachments` split); everything
/// else — plus decode failures — falls back to the filename chip. Port of
/// the Android `AttachmentView`/`rememberPreviewImage`.
///
/// Mobile-authored previews are ≤ 512 px JPEGs, but web-authored ones embed
/// the full original (up to 5 MB), so the decode downsamples to 512 px and
/// runs off the main actor.
/// Bounded decoded-thumbnail cache so scrolling past user-bubble image
/// attachments reuses already-downsampled `CGImage`s synchronously instead of
/// flashing a placeholder and re-decoding base64 JPEGs on every cell reuse.
private final class AttachmentThumbnailCache: @unchecked Sendable {
    static let shared = AttachmentThumbnailCache()

    private final class Entry {
        let image: CGImage
        init(_ image: CGImage) { self.image = image }
    }

    private let cache: NSCache<NSString, Entry> = {
        let cache = NSCache<NSString, Entry>()
        cache.countLimit = 80
        cache.totalCostLimit = 24 * 1024 * 1024
        return cache
    }()

    func image(forKey key: String) -> CGImage? {
        cache.object(forKey: key as NSString)?.image
    }

    func store(_ image: CGImage, forKey key: String) {
        let cost = max(1, image.bytesPerRow * image.height)
        cache.setObject(Entry(image), forKey: key as NSString, cost: cost)
    }
}

struct AttachmentPreviewView: View {
    let attachment: AttachmentMetadata

    private enum Phase: Equatable {
        /// Decode still running — render a sized neutral placeholder.
        case loading

        case ready(Image)

        /// Not a data URL / undecodable — fall back to the filename chip.
        case unavailable
    }

    /// Keyed by `previewUrl` so recycled hosting cells never display another
    /// attachment's decoded phase.
    @State private var decoded: (url: String, phase: Phase)?

    private var currentPhase: Phase {
        guard let url = attachment.previewUrl else { return .unavailable }
        if let cached = AttachmentThumbnailCache.shared.image(forKey: url) {
            return .ready(Image(cached, scale: 1, label: Text(attachment.filename)))
        }
        if let decoded, decoded.url == url {
            return decoded.phase
        }
        return .loading
    }

    var body: some View {
        if !attachment.mimeType.hasPrefix("image/") || attachment.previewUrl == nil {
            AttachmentChipView(attachment: attachment)
        } else {
            switch currentPhase {
            case .ready(let image):
                image
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: 180)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            case .loading:
                // Sized placeholder while decoding keeps the bubble from
                // jumping.
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(.background.opacity(0.4))
                    .frame(width: 120, height: 90)
                    .task(id: attachment.previewUrl) {
                        await decode()
                    }
            case .unavailable:
                AttachmentChipView(attachment: attachment)
            }
        }
    }

    private func decode() async {
        guard let previewUrl = attachment.previewUrl else {
            return
        }
        if AttachmentThumbnailCache.shared.image(forKey: previewUrl) != nil {
            return
        }
        // Nonisolated async helper — runs off the main actor.
        let decodedImage = await Self.decodeImage(previewUrl: previewUrl)
        guard !Task.isCancelled else { return }
        if let decodedImage {
            AttachmentThumbnailCache.shared.store(decodedImage, forKey: previewUrl)
            decoded = (previewUrl, .ready(Image(decodedImage, scale: 1, label: Text(attachment.filename))))
        } else {
            decoded = (previewUrl, .unavailable)
        }
    }

    private nonisolated static func decodeImage(previewUrl: String) async -> CGImage? {
        guard let bytes = AttachmentPolicy.bytesFromDataUrl(previewUrl) else { return nil }
        return AttachmentPreparer.decodeDownsampled(
            bytes,
            maxDimension: AttachmentPolicy.previewMaxDimension
        )
    }
}

/// Filename chip fallback (also the non-image rendering).
struct AttachmentChipView: View {
    let attachment: AttachmentMetadata

    var body: some View {
        Label(
            attachment.filename,
            systemImage: attachment.mimeType.hasPrefix("image/") ? "photo" : "paperclip"
        )
        .font(.caption)
        .lineLimit(1)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(.background.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
    }
}
