// swift-tools-version: 5.9
import PackageDescription

// What the app needs to keep its UI current, without Capacitor, so that `swift test` runs it.
let package = Package(
    name: "UiBundles",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [.library(name: "UiBundles", targets: ["UiBundles"])],
    targets: [
        .target(name: "UiBundles"),
        .testTarget(name: "UiBundlesTests", dependencies: ["UiBundles"])
    ]
)
