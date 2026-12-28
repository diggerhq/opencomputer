import Capacitor
import UiBundles
import WebKit

/// The app around UiUpdates, and what the page tells it and asks of it (web/src/surface/host-mobile.ts).
@objc(UiUpdatesPlugin)
final class UiUpdatesPlugin: CAPPlugin, CAPBridgedPlugin, UiPhone {
    let identifier = "UiUpdatesPlugin"
    let jsName = "UiUpdates"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "ready", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "busy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise)
    ]

    /// The bundle in the app.
    private var builtin: URL!
    private var ui: UiUpdates!

    /// Before the page is loaded: which bundle that is of.
    override func load() {
        guard let bridge else { return }
        builtin = bridge.config.appLocation
        let config = getConfig()
        let base = config.getString("base") ?? ""
        let root = Self.root()
        let shell = UiBundle.Shell(
            root: root,
            builtinVersion: UiBundle.builtinVersion(UiBundle.in(builtin)),
            key: config.getString("key") ?? "",
            number: config.getInt("shell", 0)
        )
        ui = UiUpdates(shell: shell, edge: { try Self.get("\(base)/\($0)") }, builtin: UiBundle.in(builtin), phone: self)
        if let dir = ui.dir { bridge.setServerBasePath(dir.path) }

        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(navigates), name: .capacitorDecidePolicyForNavigationAction, object: nil)
        center.addObserver(self, selector: #selector(toFront), name: UIApplication.willEnterForegroundNotification, object: nil)
        center.addObserver(self, selector: #selector(toBack), name: UIApplication.didEnterBackgroundNotification, object: nil)
        ui.start()
    }

    /// What is fetched can be fetched again: not in the person's backup.
    private static func root() -> URL {
        var root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("ui")
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? root.setResourceValues(values)
        return root
    }

    @objc private func navigates(_ note: Notification) {
        guard let action = note.object as? WKNavigationAction, action.targetFrame?.isMainFrame == true,
              let to = action.request.url, let app = bridge?.config.localURL, to.scheme == app.scheme, to.host == app.host
        else { return }
        ui.loaded()
    }

    @objc private func toFront() { ui.toFront() }
    @objc private func toBack() { ui.toBack() }

    // MARK: The page

    @objc func ready(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.ui.ready()
            call.resolve()
        }
    }

    @objc func busy(_ call: CAPPluginCall) {
        let busy = call.getBool("busy", false)
        DispatchQueue.main.async {
            self.ui.busy = busy
            call.resolve()
        }
    }

    @objc func state(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(["version": self.ui.version, "outdated": self.ui.isOutdated]) }
    }

    // MARK: UiPhone

    func now() -> TimeInterval { TimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC)) / 1e9 }

    func after(_ seconds: TimeInterval, _ run: @escaping () -> Void) -> () -> Void {
        let work = DispatchWorkItem(block: run)
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
        return { work.cancel() }
    }

    /// With the time the system gives an app that is left, so that a fetch under way can end.
    func aside(_ run: @escaping () -> Void) {
        var task = UIBackgroundTaskIdentifier.invalid
        let end = {
            UIApplication.shared.endBackgroundTask(task)
            task = .invalid
        }
        task = UIApplication.shared.beginBackgroundTask(expirationHandler: end)
        DispatchQueue.global(qos: .utility).async {
            run()
            DispatchQueue.main.async(execute: end)
        }
    }

    func serve(_ dir: URL?) {
        bridge?.setServerBasePath((dir ?? builtin).path)
        // Not within the page's own navigation, which may be what asked.
        DispatchQueue.main.async { self.bridge?.webView?.reload() }
    }

    func outdated() { notifyListeners("outdated", data: [:]) }

    // MARK: The edge

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.timeoutIntervalForRequest = 60
        config.httpMaximumConnectionsPerHost = 8
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }()

    /// A 200's body; anything else throws, a redirect too. Waits: never on the main thread.
    private static func get(_ address: String) throws -> Data {
        guard let url = URL(string: address) else { throw URLError(.badURL) }
        var got: Result<Data, Error> = .failure(URLError(.badServerResponse))
        let done = DispatchSemaphore(value: 0)
        session.dataTask(with: url) { data, response, error in
            if let error {
                got = .failure(error)
            } else if let data, (response as? HTTPURLResponse)?.statusCode == 200 {
                got = .success(data)
            }
            done.signal()
        }.resume()
        done.wait()
        return try got.get()
    }
}
