import Foundation
import Combine

public enum Screen: Equatable { case home, found(String), vault(String), settings }

public struct Notice: Equatable {
  public enum Kind { case done, info, problem }
  public var kind: Kind
  public var text: String
  /** A command or a step that helps, as the engine words it. */
  public var fix: String?
  public init(_ kind: Kind, _ text: String, fix: String? = nil) { self.kind = kind; self.text = text; self.fix = fix }
}

/** What the panel shows, and the only place that runs commands. */
@MainActor public final class Store: ObservableObject {
  @Published public private(set) var scan: ScanReply?
  @Published public private(set) var vault: KeysReply?
  @Published public private(set) var busy: String?
  @Published public private(set) var scanning = false
  @Published public var notice: Notice?
  @Published public var screen: Screen = .home
  @Published public var chats: Bool { didSet { memory.set(chats, forKey: "chats") } }

  /** Called when an answer arrives that the person should see. */
  public var attention: () -> Void = {}
  /** Opens this app at login, or stops doing so. */
  public var openAtLogin: (Bool) -> Void = { _ in }

  private let tool: Tool
  private let memory: UserDefaults
  /** The most keys one question may show. */
  static let perQuestion = 10
  static let waits = "120"

  public init(tool: Tool, memory: UserDefaults = .standard) {
    self.tool = tool; self.memory = memory
    chats = memory.bool(forKey: "chats")
  }

  // MARK: what is shown

  func keys(_ action: String) -> [FoundKey] { scan?.keys.filter { $0.action == action } ?? [] }
  var onlyInChats: [FoundKey] { scan?.keys.filter { $0.action == nil && $0.replace } ?? [] }
  func found(_ ref: String) -> FoundKey? { scan?.keys.first { $0.ref == ref } }
  func stored(_ id: String) -> VaultKey? { vault?.keys.first { $0.id == id } }
  var running: Bool { vault?.daemon.running ?? false }
  /** Something on this Mac depends on aquaman running, and it does not. */
  public var isOff: Bool { vault != nil && !running && (memory.bool(forKey: "used") || !(scan?.moved.isEmpty ?? true)) }

  // MARK: reading

  /** At launch: what was running before is started again; on a Mac that never used aquaman nothing is. */
  public func open() async {
    await refresh()
    if vault != nil, !running, memory.bool(forKey: "used") { await start() }
  }

  public func refresh() async {
    do {
      vault = try await tool.ask(KeysReply.self, ["keys", "--json"])
      if let v = vault, !v.keys.isEmpty || !v.agents.isEmpty { memory.set(true, forKey: "used") }
      if case .vault(let id) = screen, running, stored(id) == nil { screen = .home }
    } catch { show(error) }
  }

  public func look() async {
    guard !scanning else { return }
    scanning = true; defer { scanning = false }
    do { scan = try await tool.ask(ScanReply.self, ["scan", "--json"] + (chats ? ["--chats"] : [])) } catch { show(error) }
    if case .found(let ref) = screen, found(ref) == nil { screen = .home }
  }

  // MARK: doing

  private func working(_ label: String, _ work: () async throws -> Void) async {
    guard busy == nil else { return }
    busy = label; notice = nil
    do { try await work() } catch { show(error) }
    busy = nil
    await refresh()
  }

  private func started() async throws -> Bool {
    let r = try await tool.ask(Outcome.self, ["start", "--json"])
    if let e = r.error { notice = Notice(.problem, e, fix: r.fix ?? r.human_steps?.first); return false }
    memory.set(true, forKey: "used")
    if let step = r.human_steps?.first { notice = Notice(.info, step) }
    return true
  }

  public func start() async { await working("Starting aquaman…") { _ = try await started() } }

  public func move(_ keys: [FoundKey]) async {
    var changed = false
    await working("Answer the window to go on…") {
      guard try await started() else { return }
      let targets = keys.compactMap(\.target)
      var moved = 0
      for at in stride(from: 0, to: targets.count, by: Self.perQuestion) {
        let part = targets[at..<min(at + Self.perQuestion, targets.count)].map { "\($0.file):\($0.name)" }
        let r = try await tool.ask(Outcome.self, ["move"] + part + ["--timeout", Self.waits, "--json"])
        moved += r.results?.filter { $0.status == "moved" }.count ?? 0
        if let n = Self.refusal(r) { notice = n; break }
      }
      changed = moved > 0
      if moved > 0, notice?.kind != .problem {
        notice = Notice(.done, moved == 1 ? "1 key is in your vault. Restart the app that uses it if it is running." : "\(moved) keys are in your vault. Restart the apps that use them if they are running.")
      }
    }
    if changed { screen = .home }
    attention()
    if changed { await look() }
  }

  func moveHost(_ key: FoundKey) async {
    guard let args = Self.hostArguments(key.command) else { return }
    var changed = false
    await working("Answer the window to go on…") {
      guard try await started() else { return }
      let r = try await tool.ask(Outcome.self, args + ["--timeout", Self.waits, "--json"])
      if let n = Self.refusal(r) { notice = n; changed = r.status == "partly"; return }
      changed = true
      let name = args[1] == "hermes" ? "Hermes" : "OpenClaw"
      var text = "\(name)'s keys are in your vault. \(r.note ?? "Restart \(name) so that it reads its new settings")."
      if let copy = r.copies?.first { text += " Once everything works, delete its backup, which still holds the old key: \(tilde(copy))" }
      notice = Notice(.done, text, fix: r.plugin_install)
    }
    if changed { screen = .home }
    attention()
    if changed { await look() }
  }

  /** The words after `aquaman` of the command a scan names, if it is a move of an agent's settings. */
  nonisolated static func hostArguments(_ command: String?) -> [String]? {
    guard let words = command?.split(separator: " ").map(String.init), words.count == 3 || words.count == 5,
          words[0] == "aquaman", words[1] == "move", ["hermes", "openclaw"].contains(words[2]) else { return nil }
    if words.count == 5, words[3] != "--profile" || words[4].hasPrefix("-") { return nil }
    return Array(words.dropFirst())
  }

  public func restore(_ key: VaultKey) async {
    await question(["keys", "restore", key.id], done: "\(key.name) is back in \(tilde(key.file)) as plain text. Your vault keeps a copy.", rescan: true)
  }
  public func replace(_ key: VaultKey) async {
    await question(["keys", "replace", key.id], done: "The new key is in use. You can delete the old one where you got it.")
  }
  func revoke(_ key: VaultKey) async {
    await working("Ending access…") {
      let r = try await tool.ask(Outcome.self, ["keys", "revoke", key.id, "--json"])
      notice = Self.refusal(r) ?? Notice(.done, "\(key.project) can no longer use this key. It is still in your vault.")
    }
  }

  private func question(_ args: [String], done: String, rescan: Bool = false) async {
    var ok = false
    await working("Answer the window to go on…") {
      let r = try await tool.ask(Outcome.self, args + ["--timeout", Self.waits, "--json"])
      notice = Self.refusal(r) ?? Notice(.done, done)
      ok = notice?.kind == .done
    }
    attention()
    if ok && rescan && scan != nil { await look() }
  }

  func setLogin(_ on: Bool) async {
    var ok = false
    await working(on ? "Answer the window to go on…" : "Changing…") {
      if on { guard try await started() else { return } }
      let r = try await tool.ask(Outcome.self, ["service", on ? "install" : "uninstall", "--json"])
      if let n = Self.refusal(r) { notice = n } else { ok = true }
    }
    if ok { openAtLogin(on) }
    if on { attention() }
  }

  // MARK: words

  /** What to say when not everything that was asked for happened; nil when it did. */
  nonisolated static func refusal(_ r: Outcome) -> Notice? {
    switch r.status {
    case "declined": return Notice(.info, "Nothing was changed. \(r.reason.map { "\($0)." } ?? "")".trimmingCharacters(in: .whitespaces))
    case "pending": return Notice(.info, "Nothing was changed. \(r.reason.map { "\($0)." } ?? "Nobody answered the window.")", fix: r.fix)
    case "nothing": return Notice(.info, "There was nothing to move.")
    default:
      if let e = r.error { return Notice(.problem, e, fix: r.fix) }
      if let one = r.results?.first(where: { $0.status == "failed" }) {
        return Notice(.problem, "\(one.name ?? "One key"): \(one.error ?? "not possible")", fix: one.fix)
      }
      return nil
    }
  }

  private func show(_ error: Error) {
    notice = Notice(.problem, error.localizedDescription, fix: (error as? ToolError)?.fix)
  }
}

/** A path as a person reads it. */
public func tilde(_ path: String) -> String { (path as NSString).abbreviatingWithTildeInPath }

func plural(_ n: Int, _ one: String) -> String { "\(n) \(one)\(n == 1 ? "" : "s")" }

/** "used 3 times today", "last used yesterday", "no use recorded". */
func usage(_ last: String?, _ today: Int, now: Date = Date()) -> String {
  if today > 0 { return "used \(plural(today, "time")) today" }
  let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  guard let at = last.flatMap(f.date(from:)) else { return "no use recorded" }
  let days = Calendar.current.dateComponents([.day], from: Calendar.current.startOfDay(for: at), to: Calendar.current.startOfDay(for: now)).day ?? 0
  return days <= 1 ? "last used yesterday" : "last used \(days) days ago"
}
