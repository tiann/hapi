#if canImport(UIKit)
import SwiftUI
import UIKit

/// Full-screen image viewer with pinch-to-zoom, double-tap zoom and pan.
/// A single tap no longer dismisses (it would fight the zoom gestures);
/// the close button does.
public struct HapiImageViewer: View {
    public let image: UIImage?
    public let title: String
    @Environment(\.dismiss) private var dismiss

    public init(image: UIImage?, title: String) {
        self.image = image
        self.title = title
    }

    public var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            if let image {
                ZoomableImageView(image: image)
                    .ignoresSafeArea()
                    .accessibilityLabel(Text(verbatim: title))
            } else {
                Text(verbatim: title)
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            Button { dismiss() } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.title2)
                    .foregroundStyle(.white.opacity(0.8))
                    .padding(16)
            }
            .accessibilityLabel(Text("Close"))
        }
    }
}

/// `UIScrollView`-backed zoom: native pinch/pan physics and bounce,
/// which SwiftUI magnify gestures do not give for free.
public struct ZoomableImageView: UIViewRepresentable {
    public let image: UIImage
    public var maximumZoomScale: CGFloat = 6

    public init(image: UIImage, maximumZoomScale: CGFloat = 6) {
        self.image = image
        self.maximumZoomScale = maximumZoomScale
    }

    public func makeUIView(context: Context) -> ZoomingScrollView {
        let view = ZoomingScrollView()
        view.maximumZoomScale = maximumZoomScale
        view.setImage(image)
        return view
    }

    public func updateUIView(_ view: ZoomingScrollView, context: Context) {
        view.maximumZoomScale = maximumZoomScale
        if view.image !== image { view.setImage(image) }
    }
}

public final class ZoomingScrollView: UIScrollView, UIScrollViewDelegate {
    private let imageView = UIImageView()
    private var laidOutSize: CGSize = .zero
    var image: UIImage? { imageView.image }

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        backgroundColor = .clear
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        decelerationRate = .fast
        minimumZoomScale = 1
        imageView.contentMode = .scaleAspectFit
        imageView.isUserInteractionEnabled = true
        addSubview(imageView)
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func setImage(_ image: UIImage) {
        imageView.image = image
        laidOutSize = .zero
        setNeedsLayout()
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.size != laidOutSize, bounds.width > 0, bounds.height > 0 else {
            centerImage()
            return
        }
        laidOutSize = bounds.size
        zoomScale = 1
        imageView.frame = CGRect(origin: .zero, size: fittedSize())
        contentSize = imageView.frame.size
        centerImage()
    }

    /// Aspect-fit size of the image at zoom scale 1.
    private func fittedSize() -> CGSize {
        guard let image = imageView.image, image.size.width > 0, image.size.height > 0 else { return bounds.size }
        let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
        return CGSize(width: image.size.width * scale, height: image.size.height * scale)
    }

    private func centerImage() {
        let horizontal = max(0, (bounds.width - contentSize.width) / 2)
        let vertical = max(0, (bounds.height - contentSize.height) / 2)
        contentInset = UIEdgeInsets(top: vertical, left: horizontal, bottom: vertical, right: horizontal)
    }

    @objc private func handleDoubleTap(_ recognizer: UITapGestureRecognizer) {
        if zoomScale > minimumZoomScale + 0.01 {
            setZoomScale(minimumZoomScale, animated: true)
            return
        }
        let target = min(maximumZoomScale, 2.5)
        let point = recognizer.location(in: imageView)
        let size = CGSize(width: bounds.width / target, height: bounds.height / target)
        zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2,
                        width: size.width, height: size.height), animated: true)
    }

    public func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

    public func scrollViewDidZoom(_ scrollView: UIScrollView) { centerImage() }
}
#endif
