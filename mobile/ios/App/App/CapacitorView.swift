import SwiftUI
import Capacitor

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        SurfaceViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

/// The page's own background, which follows its theme.
final class Ground: ObservableObject {
    static let shared = Ground()
    @Published var color = UIColor(red: 0x1a / 255, green: 0x19 / 255, blue: 0x16 / 255, alpha: 1)
}

final class SurfaceViewController: CAPBridgeViewController {
    private var watching: NSKeyValueObservation?

    override func capacitorDidLoad() {
        // First: it says which bundle the page is of.
        bridge?.registerPluginInstance(UiUpdatesPlugin())
        // The system's own swipe back from the edge, over the pages the surface puts in the history.
        webView?.allowsBackForwardNavigationGestures = true
        watching = webView?.observe(\.underPageBackgroundColor, options: [.new]) { view, _ in
            guard let color = view.underPageBackgroundColor else { return }
            DispatchQueue.main.async { Ground.shared.color = color }
        }
    }

    /// Capacitor would serve a directory that a page once named to its own WebView plugin.
    override func updateAppLocationIfNeeded() {}
}
