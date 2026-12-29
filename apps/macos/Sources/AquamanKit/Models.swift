import Foundation

// What the `aquaman` commands print with `--json`. No type here has a field
// for a key: the commands never print one, so the app never holds one.

public struct KeyPlace: Codable, Hashable {
  public var `where`: String
  public var file: String
  public var name: String?
  public var line: Int?
  public var project: String?
  public var days: Int
}

public struct MoveTarget: Codable, Hashable {
  public var file: String
  public var name: String
  public var service: String
}

/** The lines a move changes, without the key. */
public struct Change: Codable, Hashable { public var before: [String]; public var after: [String] }

public struct FoundKey: Codable, Hashable, Identifiable {
  public var id: String
  public var kind: String
  public var label: String
  public var tail: String?
  public var places: [KeyPlace]
  public var action: String?
  public var why: String?
  public var target: MoveTarget?
  public var command: String?
  public var request: String?
  public var change: Change?
  public var replace: Bool

  /** The same key in the next scan, whose ids are new ones. */
  public var ref: String { [places.first?.file ?? "", places.first?.name ?? "", label, tail ?? ""].joined(separator: "\n") }
  public var chats: [KeyPlace] { places.filter { $0.where == "chat" } }
  public var files: [KeyPlace] { places.filter { $0.where != "chat" } }
}

public struct ScanReply: Codable {
  public struct Unread: Codable { public var denied: [String]; public var size: Int; public var time: Bool }
  public struct Moved: Codable { public var file: String; public var name: String }
  public var v: Int
  public var keys: [FoundKey]
  public var moved: [Moved]
  public var files: Int
  public var projects: Int
  public var chats: Int
  public var unread: Unread
}

public struct VaultKey: Codable, Hashable, Identifiable {
  public var id: String
  public var project: String
  public var service: String
  public var name: String
  public var file: String
  public var state: String
  public var last_used: String?
  public var uses_today: Int
}

/** A key of Hermes or OpenClaw that was moved. */
public struct AgentKey: Codable, Hashable, Identifiable {
  public var host: String
  public var profile: String?
  public var service: String
  public var name: String
  public var last_used: String?
  public var uses_today: Int
  public var id: String { "\(host) \(profile ?? "") \(name)" }
  var called: String { (host == "hermes" ? "Hermes" : "OpenClaw") + (profile.map { " (\($0))" } ?? "") }
}

public struct Use: Codable, Hashable {
  public var at: String
  public var caller: String
  public var service: String
  public var method: String
  public var path: String
  public var status: Int
}

public struct KeysReply: Codable {
  public struct Daemon: Codable { public var running: Bool; public var starts_at_login: Bool }
  public var v: Int
  public var version: String
  public var daemon: Daemon
  public var backend: String
  public var error: String?
  public var fix: String?
  public var keys: [VaultKey]
  public var agents: [AgentKey]
  public var recent: [Use]
}

/** What `start`, `move`, `keys restore|replace|revoke` and `service` answer. */
public struct Outcome: Codable {
  public struct One: Codable { public var name: String?; public var file: String?; public var status: String; public var error: String?; public var fix: String?; public var still: [Int]? }
  public var status: String?
  public var error: String?
  public var fix: String?
  public var reason: String?
  public var note: String?
  public var plugin_install: String?
  public var copies: [String]?
  public var results: [One]?
  public var human_steps: [String]?
}
