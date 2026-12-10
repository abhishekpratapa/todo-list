// swift-tools-version: 6.0
// TodosKit: everything the iPhone app does that has no user interface. It builds
// for macOS as well as iOS so its tests can run with `swift test`, where the
// integration tests start a real Todos server.
//
// TodosFold is the list worked out from the logs (docs/SYNC.md), ported file for
// file from the Go in cli/internal/fold. It is in Swift 5 mode because it mirrors
// that Go's plain shared values, which Swift 6's checks would otherwise have
// wrapped in actors for no gain: it runs on one thread at a time, under TodosKit's
// Device.

import PackageDescription

let package = Package(
    name: "TodosKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        // Linked statically into the app (and later into each extension), so there is
        // no framework to embed. The app's own tests use the copy inside the app.
        .library(name: "TodosKit", targets: ["TodosKit"]),
    ],
    targets: [
        .target(name: "TodosFold", swiftSettings: [.swiftLanguageMode(.v5)]),
        .target(name: "TodosKit", dependencies: ["TodosFold"]),
        .testTarget(name: "TodosFoldTests", dependencies: ["TodosFold"], swiftSettings: [.swiftLanguageMode(.v5)]),
        .testTarget(name: "TodosKitTests", dependencies: ["TodosKit"]),
        .testTarget(name: "TodosKitIntegrationTests", dependencies: ["TodosKit"]),
    ]
)
