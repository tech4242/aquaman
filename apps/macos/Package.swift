// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "Aquaman",
  platforms: [.macOS(.v14)],
  targets: [
    .target(name: "AquamanKit"),
    .executableTarget(name: "Aquaman", dependencies: ["AquamanKit"]),
    // Draws the window and the menu into image files; never part of the app.
    .executableTarget(name: "Snapshots", dependencies: ["AquamanKit"]),
    .testTarget(name: "AquamanKitTests", dependencies: ["AquamanKit"]),
  ]
)
