import Foundation

/// What UiUpdates needs of the app around it.
public protocol UiPhone: AnyObject {
    /// Seconds since some moment, time asleep included.
    func now() -> TimeInterval
    /// Run on the main thread, after `seconds`. What it returns cancels it.
    func after(_ seconds: TimeInterval, _ run: @escaping () -> Void) -> () -> Void
    /// Run away from the main thread.
    func aside(_ run: @escaping () -> Void)
    /// Serve this bundle from now on (nil: the built-in), and load the page again where it was.
    func serve(_ dir: URL?)
    /// The published bundle needs a newer app.
    func outdated()
}

/// Keeps the UI current in an installed app (work 195), as the Mac app does (desktop/src/main/ui-updates.ts)
/// and Android's UiUpdates.java: looks for a newer bundle, takes it when no one is looking, and goes back if
/// its page never comes up. None of it is the page's, so a broken page still gets its fix. All calls are on
/// the main thread.
public final class UiUpdates {
    private static let minute: TimeInterval = 60
    /// After launch, the first look. A phone is often opened for seconds.
    static let first: TimeInterval = 3
    static let tick: TimeInterval = 30
    static let look = 15 * minute
    /// Between looks, when the app is brought to the front.
    static let lookOnFront = 5 * minute
    /// Out of sight this long, the app is taken as left. A shorter time may be a look at another app.
    static let away = 5 * minute
    /// For a new bundle's page to come up, in front: behind other apps the system may hold it still.
    static let trial: TimeInterval = 30

    private let shell: UiBundle.Shell
    private let edge: UiBundle.Source
    private let builtin: UiBundle.Source
    private weak var phone: UiPhone?
    private var chosen: UiBundle.Chosen
    private var onTrial: Bool
    private var awaiting = false
    private var looking = false
    private var front = true
    private var leftAt: TimeInterval = 0
    private var lookedAt: TimeInterval?
    private var endTrial: (() -> Void)?

    /// The page holds something a reload would lose.
    public var busy = false
    public private(set) var isOutdated = false

    public init(shell: UiBundle.Shell, edge: @escaping UiBundle.Source, builtin: @escaping UiBundle.Source, phone: UiPhone) {
        self.shell = shell
        self.edge = edge
        self.builtin = builtin
        self.phone = phone
        chosen = UiBundle.choose(shell)
        onTrial = chosen.trial
    }

    /// The bundle to serve: nil for the built-in.
    public var dir: URL? { chosen.dir }
    public var version: Int { chosen.version }

    public func start() {
        if !shell.key.isEmpty { _ = phone?.after(Self.first) { [weak self] in self?.tick() } }
    }

    /// The page is being loaded. Until it says it is up, a new bundle is on trial.
    public func loaded() {
        busy = false
        endWait()
        guard onTrial else { return }
        // Opened again and again, as one does with a blank app.
        if UiBundle.State.read(shell.root).tries >= UiBundle.maxTries { return goBack() }
        UiBundle.tried(shell.root)
        awaiting = true
        if front { startTrial() }
    }

    /// The page is up.
    public func ready() {
        guard awaiting else { return }
        endWait()
        onTrial = false
        UiBundle.settle(shell.root, chosen.version)
    }

    public func toFront() {
        guard !front, let phone else { return }
        front = true
        if awaiting { startTrial() }
        if !busy && phone.now() - leftAt >= Self.away { take() }
        if lookedAt.map({ phone.now() - $0 >= Self.lookOnFront }) ?? true { look() }
    }

    public func toBack() {
        guard front, let phone else { return }
        front = false
        leftAt = phone.now()
        endTrial?()
    }

    private func tick() {
        guard let phone else { return }
        _ = phone.after(Self.tick) { [weak self] in self?.tick() }
        if lookedAt.map({ phone.now() - $0 >= Self.look }) ?? true { look() }
        if !busy && !front && phone.now() - leftAt >= Self.away { take() }
    }

    /// Fetch a newer bundle, if there is one. One at a time, and never over one on trial.
    func look() {
        guard !shell.key.isEmpty, !onTrial, !looking, let phone else { return }
        looking = true
        lookedAt = phone.now()
        let state = UiBundle.State.read(shell.root)
        var have = [builtin]
        if let dir = chosen.dir { have.append(UiBundle.in(dir)) }
        var waiting = 0
        if let next = state.next {
            have.append(UiBundle.in(shell.root.appendingPathComponent(next)))
            waiting = Int(next.dropFirst()) ?? 0
        }
        let newerThan = max(chosen.version, state.bad, waiting)
        phone.aside { [weak self, shell, edge] in
            // Offline, or a deploy was under way: the next look tries again.
            let got = (try? UiBundle.fetch(shell, newerThan: newerThan, have: have, from: edge)) ?? .none
            _ = phone.after(0) {
                guard let self else { return }
                self.looking = false
                guard got == .shellTooOld, !self.isOutdated else { return }
                self.isOutdated = true
                phone.outdated()
            }
        }
    }

    /// Serve the bundle that is waiting, and load the page again, in one step: a page never gets another version's files.
    private func take() {
        guard !onTrial, !looking, UiBundle.State.read(shell.root).next != nil else { return }
        let before = chosen.dir
        choose()
        if chosen.dir != before { phone?.serve(chosen.dir) }
    }

    private func goBack() {
        endWait()
        UiBundle.condemn(shell.root, chosen.version)
        choose()
        phone?.serve(chosen.dir)
    }

    private func choose() {
        chosen = UiBundle.choose(shell)
        onTrial = chosen.trial
    }

    private func startTrial() {
        endTrial?()
        endTrial = phone?.after(Self.trial) { [weak self] in self?.goBack() }
    }

    private func endWait() {
        awaiting = false
        endTrial?()
        endTrial = nil
    }
}
