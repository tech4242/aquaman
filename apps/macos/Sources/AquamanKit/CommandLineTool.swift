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
  case missing, old, newer, stuck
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
    case .missing: return "brew install tech4242/tap/aquaman"
    case .old: return "brew upgrade aquaman"
    case .newer: return "brew upgrade --cask aquaman-app"
    case .stuck, .unclear: return nil
    }
  }
}

public protocol Tool: Sendable { func run(_ args: [String]) async throws -> Reply }

/// The installed `aquaman` command. The app does everything through it and nothing beside it.
public final class CommandLineTool: Tool, @unchecked Sendable {
  private let given: String?
  private let bundled: String?
  private let lock = NSLock()
  private var found: (tool: String, path: String)?

  /// `path`: the only command to run, when a build from the repository names it.
  /// `bundled`: the one inside the app, for an app that brings its own; without
  /// it the installed command is used.
  public init(path: String? = nil, bundled: String? = nil) {
    given = path
    self.bundled = bundled
  }

  static let folders = ["/opt/homebrew/bin", "/usr/local/bin"]

  public func run(_ args: [String]) async throws -> Reply {
    try await withCheckedThrowingContinuation { done in
      DispatchQueue.global(qos: .userInitiated).async {
        do { done.resume(returning: try self.runNow(args)) } catch { done.resume(throwing: error) }
      }
    }
  }

  private func locate() throws -> (tool: String, path: String) {
    lock.lock()
    defer { lock.unlock() }
    if let found, FileManager.default.isExecutableFile(atPath: found.tool) { return found }
    // An app is started with a bare PATH. Node, the vault's own tool and the
    // agents are found where the person's terminal finds them.
    var path = Self.terminalPath()
    for folder in Self.folders + ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    where !path.contains(folder) { path.append(folder) }
    let tools =
      given.map { [$0] } ?? [bundled].compactMap { $0 }
      + (Self.folders + path).map { $0 + "/aquaman" }
    guard let tool = tools.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
      throw ToolError.missing
    }
    let here = (tool: tool, path: path.joined(separator: ":"))
    found = here
    return here
  }

  static func terminalPath(
    shell: String = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh",
    environment: [String: String]? = nil, limit: TimeInterval = 5
  ) -> [String] {
    guard ["/bin/zsh", "/bin/bash"].contains(shell) else { return [] }
    let p = Process()
    let out = Pipe()
    p.executableURL = URL(fileURLWithPath: shell)
    p.arguments = ["-lic", "printf '\\n__PATH__%s\\n' \"$PATH\""]
    if let environment { p.environment = environment }
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return [] }
    // Read up to the line that was asked for and no further: a start-up file
    // that waits, or leaves something running that keeps the pipe open, must
    // not hold up the app.
    let reader = out.fileHandleForReading
    let end = Date() + limit
    var text = ""
    var line: Substring?
    while line == nil, Date() < end {
      var ready = pollfd(fd: reader.fileDescriptor, events: Int16(POLLIN), revents: 0)
      guard poll(&ready, 1, 200) > 0 else { continue }
      let more = reader.availableData
      if more.isEmpty { break }
      text += String(decoding: more, as: UTF8.self)
      line = text.split(separator: "\n", omittingEmptySubsequences: false).dropLast().last {
        $0.hasPrefix("__PATH__")
      }
    }
    try? reader.close()
    if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    guard let line else { return [] }
    return line.dropFirst(8).split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
  }

  /// How long a command may take. One that asks the person something waits two
  /// minutes for the answer and may then have an agent's own program save it.
  /// Connecting an agent can have that program download the plugin.
  static func limit(_ args: [String]) -> TimeInterval {
    args.contains("--timeout") || args.contains("connect") ? 600 : 120
  }

  func runNow(_ args: [String], limit: TimeInterval? = nil) throws -> Reply {
    let here = try locate()
    let p = Process()
    let out = Pipe()
    let err = Pipe()
    p.executableURL = URL(fileURLWithPath: here.tool)
    p.arguments = args
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = here.path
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
  /// Runs a command and reads the one JSON object it prints, whatever its exit code.
  func ask<T: Decodable>(_ type: T.Type, _ args: [String]) async throws -> T {
    try await answer(type, args).value
  }

  func answer<T: Decodable>(_ type: T.Type, _ args: [String]) async throws -> (
    value: T, code: Int32
  ) {
    let r = try await run(args)
    if let form = try? JSONDecoder.answers.decode(Form.self, from: r.out) {
      guard let v = form.v else { throw ToolError.old }
      if v > Form.known { throw ToolError.newer }
      if let value = try? JSONDecoder.answers.decode(T.self, from: r.out) { return (value, r.code) }
    }
    if r.err.contains("unknown command") || r.err.contains("unknown option") { throw ToolError.old }
    throw ToolError.unclear(r.err.trimmingCharacters(in: .whitespacesAndNewlines))
  }
}

/// The version every answer carries. The app and the command are updated one without the other.
private struct Form: Decodable {
  static let known = 1
  var v: Int?
}
