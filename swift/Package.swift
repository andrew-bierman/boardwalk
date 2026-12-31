// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "BoardwalkSwift",
    platforms: [
        .macOS(.v15),
        .iOS(.v18),
    ],
    products: [
        .library(name: "BoardwalkKit", targets: ["BoardwalkKit"]),
        .library(name: "BoardwalkUI", targets: ["BoardwalkUI"]),
    ],
    targets: [
        .target(name: "BoardwalkKit"),
        .target(name: "BoardwalkUI", dependencies: ["BoardwalkKit"]),
        .testTarget(name: "BoardwalkKitTests", dependencies: ["BoardwalkKit"]),
    ]
)
