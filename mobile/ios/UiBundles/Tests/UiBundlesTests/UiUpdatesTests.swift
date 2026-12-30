import CryptoKit
import XCTest
@testable import UiBundles

/// Android's cases (UiUpdatesTest.java), which are the Mac app's and the phone's own.
final class UiUpdatesTests: XCTestCase {
    /// A main thread with its own time.
    private final class Clock: UiPhone {
        private var due: [Int: (at: TimeInterval, run: () -> Void)] = [:]
        private var ids = 0
        private var time: TimeInterval = 0
        var served: [String] = []
        var outdatedCalls = 0

        func now() -> TimeInterval { time }
        func after(_ seconds: TimeInterval, _ run: @escaping () -> Void) -> () -> Void {
            ids += 1
            let id = ids
            due[id] = (time + seconds, run)
            return { [weak self] in self?.due[id] = nil }
        }
        func aside(_ run: @escaping () -> Void) { run() }
        func serve(_ dir: URL?) { served.append(dir?.lastPathComponent ?? "builtin") }
        func outdated() { outdatedCalls += 1 }

        func pass(_ seconds: TimeInterval) {
            let until = time + seconds
            while let next = due.filter({ $0.value.at <= until }).min(by: { ($0.value.at, $0.key) < ($1.value.at, $1.key) }) {
                due[next.key] = nil
                time = next.value.at
                next.value.run()
            }
            time = until
        }
    }

    private struct Missing: Error {}

    private let keys = Curve25519.Signing.PrivateKey()
    private var root: URL!
    private var builtin: [String: Data] = [:]
    private var edge: [String: Data] = [:]
    private var asked: [String] = []
    private let lock = NSLock()
    private var phone = Clock()

    private func page(_ v: Int) -> [String: String] {
        ["index.html": "<html>\(v)", "assets/same.js": "same", "assets/app.js": "app \(v)"]
    }

    private func sha(_ s: String) -> String { UiBundle.sha256(Data(s.utf8)) }

    private func manifest(_ version: Int, phone: Int?, _ files: [String: String]) throws -> Data {
        var m: [String: Any] = ["version": version, "shell": 1, "files": files.mapValues(sha)]
        m["phone"] = phone
        return try JSONSerialization.data(withJSONObject: m)
    }

    private func publish(_ version: Int, phone: Int? = 1, files: [String: String]? = nil, by: Curve25519.Signing.PrivateKey? = nil) throws -> [String: Data] {
        let files = files ?? page(version)
        let manifest = try manifest(version, phone: phone, files)
        var out = ["manifest.json": manifest, "manifest.sig": try (by ?? keys).signature(for: manifest).base64EncodedData()]
        for text in files.values { out["files/\(sha(text)).txt"] = Data(text.utf8) }
        return out
    }

    private var pem: String {
        let der = Data([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]) + keys.publicKey.rawRepresentation
        return "-----BEGIN PUBLIC KEY-----\n\(der.base64EncodedString())\n-----END PUBLIC KEY-----\n"
    }

    /// The app is launched: its page is being loaded.
    private func launch(key: String? = nil) -> UiUpdates {
        phone = Clock()
        let assets: UiBundle.Source = { [unowned self] path in
            guard let data = self.builtin[path] else { throw Missing() }
            return data
        }
        let shell = UiBundle.Shell(root: root, builtinVersion: UiBundle.builtinVersion(assets), key: key ?? pem, number: 1)
        let ui = UiUpdates(shell: shell, edge: { [unowned self] path in
            self.lock.lock()
            defer { self.lock.unlock() }
            self.asked.append(path)
            guard let data = self.edge[path] else { throw Missing() }
            return data
        }, builtin: assets, phone: phone)
        ui.loaded()
        ui.start()
        return ui
    }

    private func look(_ ui: UiUpdates) {
        ui.look()
        phone.pass(0)
    }

    private func leave(_ ui: UiUpdates, _ seconds: TimeInterval) {
        ui.toBack()
        phone.pass(seconds)
        ui.toFront()
        phone.pass(0)
    }

    /// An app that has taken `v` and had its page come up.
    private func running(_ v: Int) throws -> UiUpdates {
        edge = try publish(v)
        look(launch())
        let ui = launch()
        ui.ready()
        XCTAssertEqual(ui.version, v)
        return ui
    }

    private var state: UiBundle.State { UiBundle.State.read(root) }

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("ui-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        builtin = page(3).mapValues { Data($0.utf8) }
        builtin["manifest.json"] = try manifest(3, phone: 1, page(3))
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    func testTakesNothingItShouldNot() throws {
        for one in [
            try publish(3),
            try publish(2),
            try publish(5, by: Curve25519.Signing.PrivateKey()),
            // From before the phone took bundles.
            try publish(5, phone: nil),
            try publish(5, files: ["index.html": "x", "../out": "y"])
        ] {
            edge = one
            look(launch())
            XCTAssertNil(state.next)
        }
        edge = try publish(5)
        look(launch(key: ""))
        XCTAssertNil(state.next)
    }

    func testADeployUnderWay() throws {
        let whole = try publish(5)
        let ui = launch()
        edge = whole
        edge["manifest.sig"] = try publish(4)["manifest.sig"]
        look(ui)
        XCTAssertNil(state.next)
        edge = whole
        edge["files/\(sha("app 5")).txt"] = Data("<!doctype html>".utf8)
        look(ui)
        XCTAssertNil(state.next)
        edge = whole
        look(ui)
        XCTAssertEqual(state.next, "v5")
    }

    func testFetchesOnlyWhatItLacks() throws {
        edge = try publish(5)
        look(launch())
        XCTAssertFalse(asked.contains("files/\(sha("same")).txt"))
        XCTAssertEqual(asked.count, 4)
    }

    func testLooksByItselfAndTakesItWhenLeft() throws {
        edge = try publish(5)
        let ui = launch()
        phone.pass(UiUpdates.first)
        XCTAssertEqual(state.next, "v5")
        // Never under the person's eyes, nor after a glance at another app.
        phone.pass(20 * 60)
        leave(ui, UiUpdates.away - 1)
        XCTAssertEqual(phone.served, [])
        ui.busy = true
        leave(ui, UiUpdates.away)
        XCTAssertEqual(phone.served, [])
        ui.busy = false
        leave(ui, UiUpdates.away)
        XCTAssertEqual(phone.served, ["v5"])
        ui.loaded()
        ui.ready()
        XCTAssertEqual(state.current, "v5")
        XCTAssertEqual(ui.version, 5)
    }

    func testAPageThatNeverComesUpIsDroppedForGood() throws {
        var ui = try running(5)
        edge = try publish(6)
        look(ui)
        leave(ui, UiUpdates.away)
        ui.loaded()
        // Behind other apps the page may be held still: that is not its fault.
        ui.toBack()
        phone.pass(UiUpdates.trial * 2)
        ui.toFront()
        phone.pass(UiUpdates.trial - 1)
        XCTAssertEqual(phone.served, ["v6"])
        phone.pass(1)
        XCTAssertEqual(phone.served, ["v6", "v5"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("v6").path))
        ui.loaded()
        look(ui)
        XCTAssertNil(state.next)
        XCTAssertEqual(state.bad, 6)
        XCTAssertEqual(launch().version, 5)

        edge = try publish(7)
        ui = launch()
        look(ui)
        XCTAssertEqual(launch().version, 7)
    }

    func testABlankAppClosedAgainAndAgain() throws {
        edge = try publish(5)
        look(launch())
        for _ in 0..<UiBundle.maxTries { XCTAssertEqual(launch().version, 5) }
        XCTAssertEqual(launch().version, 3)
        XCTAssertEqual(state.bad, 5)
    }

    func testAFileChangedOnDisk() throws {
        _ = try running(5)
        try Data("something else".utf8).write(to: root.appendingPathComponent("v5/assets/app.js"))
        let ui = launch()
        XCTAssertEqual(ui.version, 3)
        look(ui)
        XCTAssertEqual(launch().version, 5)
    }

    func testANewerAppThanItsBundle() throws {
        _ = try running(5)
        builtin["manifest.json"] = try manifest(8, phone: 1, page(8))
        XCTAssertEqual(launch().version, 8)
    }

    func testAnAppTooOldSaysSoOnce() throws {
        edge = try publish(5, phone: 2)
        let ui = launch()
        look(ui)
        look(ui)
        XCTAssertTrue(ui.isOutdated)
        XCTAssertEqual(phone.outdatedCalls, 1)
        XCTAssertNil(state.next)
    }
}
