import Foundation

public struct Reply {
  public var code: Int32
  public var out: Data
  public var err: String
  public init(code: Int32, out: Data, err: String = "") {
    self.code = code
    self.out = out
    self.err = err
  }
}

public enum ToolError: LocalizedError {
  case missing, newer, stuck
  /// With the command that updates it, which depends on how it was installed.
  case old(String)
  case unclear(String)
  public var errorDescription: String? {
    switch self {
    case .missing: return "The aquaman command is not installed."
    case .old: return "The installed aquaman command is older than this app."
    case .newer: return "This app is older than the installed aquaman command."
    case .stuck:
      return
        "The aquaman command did not finish. If macOS asks whether it may read a folder, answer that first."
    case .unclear(let text): return text.isEmpty ? "The aquaman command gave no answer." : text
    }
  }
  public var fix: String? {
    switch self {
    case .missing: return Homebrew.command
    case .old(let update): return update
    case .newer:
      return Homebrew.brought("Caskroom/aquaman-app")
        ? "brew upgrade --cask aquaman-app" : "Download the app again from aquaman.sh."
    case .stuck, .unclear: return nil
    }
  }
}

public protocol Tool: Sendable {
  func run(_ args: [String]) async throws -> Reply
  /// Where the command is that `run` uses.
  func path() async throws -> String
}

/// The installed `aquaman` command. The app does everything through it and nothing beside it.
public final class CommandLineTool: Tool, @unchecked Sendable {
  private let given: String?
  private let bundled: String?
  private let lock = NSLock()
  private var asks = 0
  private var found: (tool: String, env: [String: String])?

  /// `path`: the only command to run, when a build from the repository names it.
  /// `bundled`: the one inside the app, for an app that brings its own; without
  /// it the installed command is used.
  public init(path: String? = nil, bundled: String? = nil) {
    given = path
    self.bundled = bundled
  }

  public static let folders = ["/opt/homebrew/bin", "/usr/local/bin"]

  public func run(_ args: [String]) async throws -> Reply {
    try await withCheckedThrowingContinuation { done in
      DispatchQueue.global(qos: .userInitiated).async {
        do { done.resume(returning: try self.runNow(args)) } catch { done.resume(throwing: error) }
      }
    }
  }

  public func path() async throws -> String {
    try await withCheckedThrowingContinuation { done in
      DispatchQueue.global(qos: .userInitiated).async {
        do { done.resume(returning: try self.locate().tool) } catch { done.resume(throwing: error) }
      }
    }
  }

  private func locate() throws -> (tool: String, env: [String: String]) {
    lock.lock()
    defer { lock.unlock() }
    if let found, FileManager.default.isExecutableFile(atPath: found.tool) { return found }
    // An app is started with a bare PATH. Node, the vault's own tool and the
    // agents are found where the person's terminal finds them.
    var env = Self.terminal()
    let answered = !env.isEmpty
    var path = (env["PATH"] ?? "").split(separator: ":").map(String.init).filter {
      $0.hasPrefix("/")
    }
    for folder in Self.folders + ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    where !path.contains(folder) { path.append(folder) }
    let tools =
      given.map { [$0] } ?? [bundled].compactMap { $0 }
      + (Self.folders + path).map { $0 + "/aquaman" }
    guard let tool = tools.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
      throw ToolError.missing
    }
    env["PATH"] = path.joined(separator: ":")
    // A shell that did not answer is asked once more, and then no command waits for it again.
    asks += 1
    if answered || asks > 1 { found = (tool, env) }
    return (tool, env)
  }

  /// What the person's terminal says about where programs are and where agents
  /// keep their settings, so that the app looks where their commands do.
  static let asked = [
    "PATH", "AQUAMAN_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "HERMES_HOME",
    "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH",
  ]

  static func terminal(
    shell: String = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh",
    environment: [String: String]? = nil, limit: TimeInterval = 5
  ) -> [String: String] {
    guard ["/bin/zsh", "/bin/bash"].contains(shell) else { return [:] }
    let p = Process()
    let out = Pipe()
    p.executableURL = URL(fileURLWithPath: shell)
    let form = Self.asked.map { "__AQ__\($0)=%s\\n" }.joined()
    let values = Self.asked.map { "\"$\($0)\"" }.joined(separator: " ")
    p.arguments = ["-lic", "printf '\\n\(form)__AQ__END\\n' \(values)"]
    if let environment { p.environment = environment }
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return [:] }
    // Read up to the last line that was asked for and no further: a start-up file
    // that waits, or leaves something running that keeps the pipe open, must
    // not hold up the app.
    let reader = out.fileHandleForReading
    let end = Date() + limit
    var text = ""
    var lines: [Substring] = []
    while !lines.contains("__AQ__END"), Date() < end {
      var ready = pollfd(fd: reader.fileDescriptor, events: Int16(POLLIN), revents: 0)
      guard poll(&ready, 1, 200) > 0 else { continue }
      let more = reader.availableData
      if more.isEmpty { break }
      text += String(decoding: more, as: UTF8.self)
      lines = text.split(separator: "\n", omittingEmptySubsequences: false).dropLast()
    }
    try? reader.close()
    if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    guard lines.contains("__AQ__END") else { return [:] }
    return lines.reduce(into: [:]) { out, line in
      let parts = line.split(separator: "=", maxSplits: 1).map(String.init)
      guard parts.count == 2, let name = Self.asked.first(where: { "__AQ__\($0)" == parts[0] })
      else { return }
      if parts[1].hasPrefix("/") || name == "PATH" { out[name] = parts[1] }
    }
  }

  /// How long a command may take. One that asks the person something waits two
  /// minutes for the answer and may then have an agent's own program save it.
  /// Connecting an agent can have that program download the plugin.
  static func limit(_ args: [String]) -> TimeInterval {
    // Moving the stored keys along can take the tool of a vault several seconds for each.
    args.starts(with: ["vault", "place"]) && args.contains("--timeout")
      ? 2000 : args.contains("--timeout") || args.contains("connect") ? 600 : 120
  }

  func runNow(_ args: [String], limit: TimeInterval? = nil) throws -> Reply {
    let here = try locate()
    let p = Process()
    let out = Pipe()
    let err = Pipe()
    p.executableURL = URL(fileURLWithPath: here.tool)
    p.arguments = args
    var env = ProcessInfo.processInfo.environment
    env.merge(here.env) { $1 }
    p.environment = env
    p.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = out
    p.standardError = err
    do { try p.run() } catch { throw ToolError.unclear(error.localizedDescription) }
    let said = Box()
    let data = Box()
    let both = DispatchGroup()
    DispatchQueue.global().async(group: both) {
      said.fill(err.fileHandleForReading.readDataToEndOfFile())
    }
    DispatchQueue.global().async(group: both) {
      data.fill(out.fileHandleForReading.readDataToEndOfFile())
    }
    guard both.wait(timeout: .now() + (limit ?? Self.limit(args))) == .success else {
      if p.isRunning { kill(p.processIdentifier, SIGKILL) }
      throw ToolError.stuck
    }
    p.waitUntilExit()
    return Reply(
      code: p.terminationStatus, out: data.content,
      err: String(decoding: said.content, as: UTF8.self))
  }
}

/// What a command wrote, filled on one thread and read on another. One that
/// was given up on can still write after nobody waits for it any more.
private final class Box: @unchecked Sendable {
  private let lock = NSLock()
  private var data = Data()
  var content: Data { lock.withLock { data } }
  func fill(_ new: Data) { lock.withLock { data = new } }
}

extension JSONDecoder {
  /// The commands write `last_used` where the app says `lastUsed`.
  static var answers: JSONDecoder {
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    return decoder
  }
}

extension Tool {
  /// How the command is updated: by what installed it.
  func update() async -> String {
    let real = (try? await path()).map {
      URL(fileURLWithPath: $0).resolvingSymlinksInPath().path
    }
    return real?.contains("/Cellar/") == true
      ? "brew upgrade aquaman" : "npm install -g aquaman-proxy aquaman-coder"
  }
  private func tooOld() async -> ToolError { .old(await update()) }

  /// Runs a command and reads the one JSON object it prints, whatever its exit code.
  func ask<T: Decodable>(_ type: T.Type, _ args: [String]) async throws -> T {
    try await answer(type, args).value
  }

  func answer<T: Decodable>(_ type: T.Type, _ args: [String]) async throws -> (
    value: T, code: Int32
  ) {
    let r = try await run(args)
    if let form = try? JSONDecoder.answers.decode(Form.self, from: r.out) {
      guard let v = form.v else { throw await tooOld() }
      if v > Form.known { throw ToolError.newer }
      if let value = try? JSONDecoder.answers.decode(T.self, from: r.out) { return (value, r.code) }
      // It has the version this app knows and not the form, so one of the two is out of date.
      throw await tooOld()
    }
    if r.err.contains("unknown command") || r.err.contains("unknown option") {
      throw await tooOld()
    }
    throw ToolError.unclear(r.err.trimmingCharacters(in: .whitespacesAndNewlines))
  }
}

/// The version every answer carries. The app and the command are updated one without the other.
private struct Form: Decodable {
  static let known = 1
  var v: Int?
}
