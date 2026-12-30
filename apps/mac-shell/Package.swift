// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MacShell",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "MacShellCore",
            targets: ["MacShellCore"]
        ),
        .library(
            name: "FusionCore",
            targets: ["FusionCore"]
        ),
        .library(
            name: "Hi0FusionLib",
            targets: ["Hi0Fusion"]
        ),
        // Native Fusion prototype (capsule + fused native windows). Packaged
        // into an .app by `fusion-build.sh`.
        .executable(
            name: "Hi0Fusion",
            targets: ["Hi0FusionApp"]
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
        .target(
            name: "FusionCore",
            path: "Sources/FusionCore"
        ),
        .target(
            name: "Hi0Fusion",
            dependencies: ["FusionCore"],
            path: "Sources/Hi0Fusion",
            linkerSettings: [
                .linkedFramework("Speech"),
                .linkedFramework("Carbon"),
                .linkedFramework("IOKit"),
            ]
        ),
        .executableTarget(
            name: "Hi0FusionApp",
            dependencies: ["Hi0Fusion", "FusionCore"],
            path: "Sources/Hi0FusionApp"
        ),
        .testTarget(
            name: "FusionCoreTests",
            dependencies: ["FusionCore"],
            path: "Tests/FusionCoreTests"
        ),
    ]
)
