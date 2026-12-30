import CryptoKit
import Foundation

/// Which UI bundle the app serves: the Mac app's rules (desktop/src/main/bundle.ts, work 186), for the
/// same published bundle; Android has them in UiBundle.java. The built-in copy is the fallback. A
/// fetched one is used only if, whenever it is taken, its manifest's signature verifies against the key
/// in the app, every file matches the manifest's hash, and its version is not lower than the last that
/// worked. It is on trial until its page has said it is up.
public enum UiBundle {
    /// Page loads without a word from it before a bundle is given up.
    static let maxTries = 3
    private static let parallel = 8

    /// Where a bundle's files are: the edge, a directory, the app itself.
    public typealias Source = (_ path: String) throws -> Data

    /// `phone`: the lowest shell number (capacitor.config.ts) the bundle works with. A bundle from before
    /// the phone took them does not say it, and would never say it is up: it does not decode.
    struct Manifest: Decodable {
        let version: Int
        let phone: Int
        let files: [String: String]
    }

    /// What the app was built with.
    public struct Shell {
        let root: URL
        let builtinVersion: Int
        /// An Ed25519 public key in PEM. Empty: the built-in bundle, and nothing is looked for.
        let key: String
        let number: Int

        public init(root: URL, builtinVersion: Int, key: String, number: Int) {
            self.root = root
            self.builtinVersion = builtinVersion
            self.key = key
            self.number = number
        }
    }

    /// `dir` is nil for the built-in bundle.
    struct Chosen {
        let dir: URL?
        let version: Int
        let trial: Bool
    }

    enum Fetched {
        case none, fetched, shellTooOld
    }

    struct Mismatch: Error {
        let hash: String
    }

    /// Kept in state.json. `current` is the fetched bundle that worked, `next` one that has yet to;
    /// `tries` counts the times the page of `next` was loaded, `last` is the highest version that
    /// worked and `bad` the highest that did not.
    struct State: Codable {
        var last = 0
        var bad = 0
        var current: String?
        var next: String?
        var tries = 0

        static func read(_ root: URL) -> State {
            guard let data = try? Data(contentsOf: root.appendingPathComponent("state.json")) else { return State() }
            return (try? JSONDecoder().decode(State.self, from: data)) ?? State()
        }

        func write(_ root: URL) {
            // Without it a bundle is tried again, or fetched again: nothing to stop the app for.
            try? JSONEncoder().encode(self).write(to: root.appendingPathComponent("state.json"), options: .atomic)
        }

        /// Remove every bundle this does not name, and what an interrupted fetch left.
        func sweep(_ root: URL) {
            for name in (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
            where name != "state.json" && name != current && name != next {
                try? FileManager.default.removeItem(at: root.appendingPathComponent(name))
            }
        }
    }

    /// `sig` is manifest.sig as the deploy writes it: the signature in base64.
    static func parse(_ data: Data, _ sig: Data, key: String) -> Manifest? {
        guard let key = publicKey(key),
              let sig = Data(base64Encoded: sig, options: .ignoreUnknownCharacters),
              key.isValidSignature(sig, for: data),
              let m = try? JSONDecoder().decode(Manifest.self, from: data),
              m.version >= 0, m.files["index.html"] != nil,
              m.files.allSatisfy({ inside($0.key) && $0.value.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil })
        else { return nil }
        return m
    }

    /// The 32 bytes at the end of the key's fixed-length DER.
    private static func publicKey(_ pem: String) -> Curve25519.Signing.PublicKey? {
        let text = pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()
        guard let der = Data(base64Encoded: text), der.count == 44 else { return nil }
        return try? Curve25519.Signing.PublicKey(rawRepresentation: der.suffix(32))
    }

    private static func inside(_ path: String) -> Bool {
        !path.contains("\\") && !path.contains("\0")
            && path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { !["", ".", ".."].contains($0) }
    }

    /// The verified manifest of the bundle in `dir`, or nil if anything about it does not hold.
    private static func verify(_ dir: URL, key: String, minVersion: Int) -> Manifest? {
        let from = UiBundle.in(dir)
        guard let m = (try? parse(from("manifest.json"), from("manifest.sig"), key: key)) ?? nil, m.version >= minVersion,
              m.files.allSatisfy({ path, hash in (try? sha256(from(path))) == hash })
        else { return nil }
        return m
    }

    /// The bundle to serve from now on: the one waiting, else the last that worked, else the built-in.
    static func choose(_ shell: Shell) -> Chosen {
        var state = State.read(shell.root)
        let floor = max(state.last, shell.builtinVersion)
        func usable(_ name: String) -> (URL, Manifest)? {
            let dir = shell.root.appendingPathComponent(name)
            guard let m = verify(dir, key: shell.key, minVersion: floor), m.phone <= shell.number else { return nil }
            return (dir, m)
        }
        if let next = state.next {
            if let (dir, m) = usable(next) {
                if state.tries < maxTries { return Chosen(dir: dir, version: m.version, trial: true) }
                condemn(shell.root, m.version)
            } else {
                // Damaged, or older than the app's own by now: not kept, so that it can be fetched again.
                state.next = nil
                state.tries = 0
                state.write(shell.root)
            }
        }
        if let current = state.current, let (dir, m) = usable(current) {
            return Chosen(dir: dir, version: m.version, trial: false)
        }
        return Chosen(dir: nil, version: shell.builtinVersion, trial: false)
    }

    /// The page of the bundle on trial is being loaded. Counted first, for a person who closes a blank app.
    static func tried(_ root: URL) {
        var s = State.read(root)
        s.tries += 1
        s.write(root)
    }

    /// The bundle on trial works: it is the current one, and nothing older may replace it.
    static func settle(_ root: URL, _ version: Int) {
        var s = State.read(root)
        s.last = max(s.last, version)
        s.current = s.next
        s.next = nil
        s.tries = 0
        s.write(root)
        s.sweep(root)
    }

    /// The bundle on trial does not work: never take it again.
    static func condemn(_ root: URL, _ version: Int) {
        var s = State.read(root)
        s.bad = max(s.bad, version)
        s.next = nil
        s.tries = 0
        s.write(root)
        s.sweep(root)
    }

    /// Fetch a newer bundle into the shell's root as `next`. Files the app already holds in one of
    /// `have` are copied. Nothing is named in the state unless the whole of it verified.
    static func fetch(_ shell: Shell, newerThan: Int, have: [Source], from: @escaping Source) throws -> Fetched {
        let data = try from("manifest.json")
        let sig = try from("manifest.sig")
        guard let m = parse(data, sig, key: shell.key), m.version > newerThan else { return .none }
        if m.phone > shell.number { return .shellTooOld }

        let name = "v\(m.version)"
        let tmp = shell.root.appendingPathComponent("\(name).tmp")
        try? FileManager.default.removeItem(at: tmp)
        var held: [String: () throws -> Data] = [:]
        for one in have {
            // A hint, unverified: what is read is hashed again.
            guard let data = try? one("manifest.json"), let its = try? JSONDecoder().decode(Files.self, from: data) else { continue }
            for (path, hash) in its.files { held[hash] = { try one(path) } }
        }

        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = parallel
        let lock = NSLock()
        var failed: Error?
        for (path, hash) in m.files {
            let mine = held[hash]
            queue.addOperation {
                do {
                    try store(file(hash, mine: mine, from: from), at: tmp.appendingPathComponent(path))
                } catch {
                    lock.lock()
                    failed = failed ?? error
                    lock.unlock()
                    queue.cancelAllOperations()
                }
            }
        }
        // Told only once nothing is being written any more.
        queue.waitUntilAllOperationsAreFinished()
        if let failed { throw failed }

        try store(data, at: tmp.appendingPathComponent("manifest.json"))
        try store(sig, at: tmp.appendingPathComponent("manifest.sig"))
        let dir = shell.root.appendingPathComponent(name)
        try? FileManager.default.removeItem(at: dir)
        try FileManager.default.moveItem(at: tmp, to: dir)
        var s = State.read(shell.root)
        s.next = name
        s.tries = 0
        s.write(shell.root)
        s.sweep(shell.root)
        return .fetched
    }

    private struct Files: Decodable {
        let files: [String: String]
    }

    private static func file(_ hash: String, mine: (() throws -> Data)?, from: Source) throws -> Data {
        if let data = try? mine?(), sha256(data) == hash { return data }
        let data = try from("files/\(hash).txt")
        guard sha256(data) == hash else { throw Mismatch(hash: hash) }
        return data
    }

    public static func `in`(_ dir: URL) -> Source {
        { path in try Data(contentsOf: dir.appendingPathComponent(path)) }
    }

    /// The built-in bundle's version: its manifest's, unverified (the app's own signature covers it), or 0.
    public static func builtinVersion(_ builtin: Source) -> Int {
        struct Version: Decodable {
            let version: Int
        }
        guard let data = try? builtin("manifest.json") else { return 0 }
        return (try? JSONDecoder().decode(Version.self, from: data))?.version ?? 0
    }

    static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func store(_ data: Data, at url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url)
    }
}
