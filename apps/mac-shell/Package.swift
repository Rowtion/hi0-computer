// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MacShell",
    platforms: [
        .macOS("15.0"),
    ],
    products: [
        .library(
            name: "MacShellCore",
            targets: ["MacShellCore"]
        ),
    ],
    targets: [
        .target(
            name: "MacShellCore",
            path: "Sources/MacShellCore"
        ),
        .testTarget(
            name: "MacShellCoreTests",
            dependencies: ["MacShellCore"],
            path: "Tests/MacShellCoreTests"
        ),
    ]
)
