import SwiftUI
import Capacitor

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    @StateObject private var ground = Ground.shared

    var body: some Scene {
        WindowGroup {
            CapacitorView()
                // Under the bars, but not under the keyboard: SwiftUI makes the page shorter for it.
                .ignoresSafeArea(.container)
                // Shows around the keyboard's round corners.
                .background(Color(uiColor: ground.color).ignoresSafeArea())
                .onOpenURL { url in
                    SceneDelegateProxy.shared.handle(openURL: url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    SceneDelegateProxy.shared.handle(userActivity: activity)
                }
        }
    }
}
