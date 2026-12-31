import Foundation
import SwiftUI

/// What has to be on this Mac before the command can be installed.
public enum Lack: Sendable { case homebrew, developerTools }

public enum Installed: Equatable, Sendable {
  case done, stopped
  case failed(String)
}

/// Gets the `aquaman` command onto this Mac.
public protocol Installer: Sendable {
  func lacks() -> Lack?
  func install() async -> Installed
  func stop()
  /// Opens macOS's own window for its developer tools, which Homebrew builds with.
  func getDeveloperTools()
}

/// Runs the person's Homebrew. It needs no password: Homebrew's folder is theirs.
public final class Homebrew: Installer, @unchecked Sendable {
  /// Whether something is where Homebrew keeps what it installed.
  static func brought(_ what: String) -> Bool {
    ["/opt/homebrew", "/usr/local"].contains {
      FileManager.default.fileExists(atPath: "\($0)/\(what)")
    }
  }
  static let formula = "tech4242/tap/aquaman"
  static let command = "brew install \(formula)"
  /// Its installer is for Apple silicon only; on other Macs its page says what to do.
  static var page: URL {
    #if arch(arm64)
      URL(string: "https://github.com/Homebrew/brew/releases/latest")!
    #else
      URL(string: "https://brew.sh")!
    #endif
  }

  private let places: [String]
  private let developerTools: String
  private let patience: TimeInterval
  private let lock = NSLock()
  private var running: Process?
  private var stopped = false

  public init(
    places: [String] = CommandLineTool.folders.map { $0 + "/brew" },
    developerTools: String = "/usr/bin/xcode-select", patience: TimeInterval = 5
  ) {
    self.places = places
    self.developerTools = developerTools
    self.patience = patience
  }

  private var brew: String? { places.first(where: FileManager.default.isExecutableFile(atPath:)) }

  public func lacks() -> Lack? {
    if brew == nil { return .homebrew }
    let p = tools("-p")
    guard (try? p.run()) != nil else { return .developerTools }
    p.waitUntilExit()
    return p.terminationStatus == 0 ? nil : .developerTools
  }
  public func getDeveloperTools() { try? tools("--install").run() }
  private func tools(_ argument: String) -> Process {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: developerTools)
    p.arguments = [argument]
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    return p
  }

  public func install() async -> Installed {
    await withCheckedContinuation { done in
      DispatchQueue.global(qos: .userInitiated).async { done.resume(returning: self.installNow()) }
    }
  }

  private func installNow() -> Installed {
    guard let brew else { return .failed("Homebrew is not on this Mac.") }
    let p = Process()
    let out = Pipe()
    p.executableURL = URL(fileURLWithPath: brew)
    p.arguments = ["install", "--formula", Self.formula]
    // Without a terminal Homebrew asks nothing. What else is installed is left as it is.
    p.environment = ProcessInfo.processInfo.environment.merging([
      "HOMEBREW_NO_COLOR": "1", "HOMEBREW_NO_ENV_HINTS": "1", "HOMEBREW_NO_INSTALL_CLEANUP": "1",
    ]) { $1 }
    p.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = out
    p.standardError = out
    do {
      try lock.withLock {
        stopped = false
        try p.run()
        running = p
      }
    } catch { return .failed(error.localizedDescription) }
    var said = Data()
    while case let more = out.fileHandleForReading.availableData, !more.isEmpty {
      said = (said + more).suffix(16_384)
    }
    p.waitUntilExit()
    return lock.withLock {
      running = nil
      if stopped { return .stopped }
      return p.terminationStatus == 0
        ? .done : .failed(Self.reason(String(decoding: said, as: UTF8.self)))
    }
  }

  /// As Ctrl-C in a terminal, which Homebrew cleans up after.
  public func stop() {
    lock.withLock {
      guard let running, running.isRunning else { return }
      stopped = true
      let id = running.processIdentifier
      // Homebrew starts programs of its own; they are in its group.
      let all = getpgid(id) == id ? -id : id
      kill(all, SIGINT)
      // Some of them may not listen to that.
      DispatchQueue.global().asyncAfter(deadline: .now() + patience) {
        self.lock.withLock { if self.running === running { _ = kill(all, SIGTERM) } }
      }
    }
  }

  /// The line of Homebrew's output that says why.
  static func reason(_ output: String) -> String {
    let lines = output.split(whereSeparator: \.isNewline).map {
      $0.trimmingCharacters(in: .whitespaces)
    }.filter { !$0.isEmpty }
    let line = lines.last { $0.hasPrefix("Error: ") } ?? lines.last ?? "Homebrew gave no reason."
    return String((line.hasPrefix("Error: ") ? String(line.dropFirst(7)) : line).prefix(300))
  }
}

/// In place of the pages while the `aquaman` command is not on this Mac.
struct SetupPage: View {
  @ObservedObject var store: Store
  @State private var shown = false
  private static let picture = Mascot.image(pixel: 5)

  var body: some View {
    VStack(spacing: 0) {
      Image(nsImage: Self.picture).interpolation(.none).accessibilityHidden(true).padding(
        .bottom, 14)
      if store.installing {
        words("Installing…", "This can take a few minutes. You can close the window.")
        ProgressView().progressViewStyle(.linear).frame(width: 240).padding(.top, 16)
          .accessibilityLabel("Installing")
        HStack { Button("Stop") { store.stopInstalling() } }.padding(.top, 16)
      } else {
        switch store.lacks {
        case .homebrew:
          words(
            "Homebrew comes first",
            "Homebrew is a free installer for Mac tools. Install it, then come back here.")
          choices("Get Homebrew") {
            Outside.open(Homebrew.page)
          } second: {
            again
          }
        case .developerTools:
          words(
            "Apple's developer tools come next",
            "Homebrew needs them. macOS downloads and installs them in a window of its own.")
          choices("Get the tools") {
            store.getDeveloperTools()
          } second: {
            again
          }
        case nil:
          words(
            "One more part to install",
            "Aquaman needs its command line tool, which does the work. Homebrew installs it for you."
          )
          choices("Install") {
            Task { await store.install() }
          } second: {
            Button(shown ? "Hide the command" : "Show the command") { shown.toggle() }
              .buttonStyle(.link)
          }
          if let why = store.installFailed {
            VStack(spacing: 4) {
              Text("Homebrew could not install it.").fontWeight(.medium)
              Small(why).textSelection(.enabled)
            }.padding(.top, 18)
          }
          if shown || store.installFailed != nil {
            HStack(spacing: 10) {
              Text(Homebrew.command).font(.system(size: 11.5, design: .monospaced))
                .textSelection(.enabled)
              CopyButton("Copy", Homebrew.command)
            }.padding(10).background(
              Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9)
            ).padding(.top, 14)
          }
        }
      }
    }.multilineTextAlignment(.center).frame(maxWidth: 420).padding(30)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private var again: some View {
    Button("Check again") { Task { await store.refresh() } }.controlSize(.large)
  }
  private func words(_ title: String, _ text: String) -> some View {
    VStack(spacing: 5) {
      Text(title).font(.system(size: 20, weight: .bold)).accessibilityAddTraits(.isHeader)
      Text(text).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
  }
  private func choices<C: View>(
    _ title: String, _ go: @escaping () -> Void, @ViewBuilder second: () -> C
  ) -> some View {
    HStack(spacing: 12) {
      Button(title, action: go).buttonStyle(.borderedProminent).controlSize(.large)
      second()
    }.padding(.top, 16)
  }
}
