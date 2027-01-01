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

/// The lines a move changes, without the key.
public struct Change: Codable, Hashable {
  public var before: [String]
  public var after: [String]
}

public struct FoundKey: Codable, Hashable, Identifiable {
  public var id: String
  public var kind: String
  public var label: String
  public var tail: String?
  public var places: [KeyPlace]
  public var action: String?
  public var why: String?
  public var target: MoveTarget?
  /// The agent whose settings hold it, as `aquaman move` is given it.
  public var host: String?
  public var profile: String?
  public var command: String?
  public var request: String?
  public var change: Change?
  public var replace: Bool

  /// The same key in the next scan, whose ids are new ones.
  public var ref: String {
    [places.first?.file ?? "", places.first?.name ?? "", label, tail ?? ""].joined(separator: "\n")
  }
  public var chats: [KeyPlace] { places.filter { $0.where == "chat" } }
  public var files: [KeyPlace] { places.filter { $0.where != "chat" } }
}

public struct ScanReply: Codable {
  public struct Unread: Codable {
    public var denied: [String]
    public var size: Int
    public var time: Bool
  }
  public struct Moved: Codable {
    public var file: String
    public var name: String
  }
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
  public var lastUsed: String?
  public var usesToday: Int
}

/// A key of Hermes or OpenClaw that was moved.
public struct AgentKey: Codable, Hashable, Identifiable {
  public var host: String
  public var profile: String?
  public var service: String
  public var name: String
  public var lastUsed: String?
  public var usesToday: Int
  public var id: String { "\(host) \(profile ?? "") \(name)" }
  var called: String { hostTitle(host) + (profile.map { " (\($0))" } ?? "") }
}

/// A vault aquaman can use, as `aquaman vault --json` has it.
public struct Vault: Codable, Hashable, Identifiable {
  public var name: String
  public var title: String
  /// Holds aquaman's own records too, so it cannot be taken off.
  public var main: Bool
  public var added: Bool
  /// Keys that are moved from now on go here.
  public var newKeys: Bool
  /// What it takes is on this Mac already.
  public var found: Bool
  /// Reading it can make it ask the person.
  public var asks: Bool
  /// What has to be there first.
  public var needs: String?
  /// An added one that a person has to unlock before its keys can be used.
  public var locked: Bool?
  /// What it calls the places inside it, where it has some.
  public var word: String?
  /// The one its new keys go to, if more than its ID is known.
  public var folder: String?
  public var id: String { name }
  var used: Bool { main || added }
  /// Where what is in it is kept. One with an account keeps a copy elsewhere, and that is said.
  var place: String {
    switch name {
    case "keychain": "On this Mac"
    case "keepassxc", "encrypted-file": "A file on this Mac"
    case "vault": "On your server"
    default: "Syncs with your account"
    }
  }
  /// What installs its command line tool.
  var install: String? {
    ["1password": "brew install 1password-cli", "bitwarden": "brew install bitwarden-cli"][name]
  }
}

public struct KeysReply: Codable, Equatable {
  public struct Daemon: Codable, Equatable {
    public var running: Bool
    public var startsAtLogin: Bool
    public var canStartAtLogin: Bool
  }
  public var version: String
  public var daemon: Daemon
  public var backend: String
  /// Reading this vault can make it ask the person, so the app reads it only when they want that.
  public var vaultAsks: Bool
  public var vaults: [Vault]
  public var error: String?
  public var fix: String?
  public var keys: [VaultKey]
  public var agents: [AgentKey]
}

/// What the vault holds, as `aquaman vault --json` has it. Names and uses, never a key.
public struct VaultReply: Codable, Equatable {
  public struct Held: Codable, Hashable, Identifiable {
    public var service: String
    public var key: String
    /// An item of the person's own, which aquaman only reads.
    public var linked: Bool
    /// The name of the vault it is in.
    public var vault: String
    /// The place inside it, as the vault called it.
    public var folder: String?
    /// Its ID, where it is not the place the settings name.
    public var folderId: String?
    /// The key agents get for this service.
    public var shared: Bool
    public var projects: [String]
    public var lastUsed: String?
    public var usesToday: Int
    public var id: String { "\(service)/\(key)" }
  }
  public var held: [Held]
  public var error: String?
  public var fix: String?
}

/// The places inside a vault, from `aquaman vault place`.
public struct PlacesReply: Codable, Equatable {
  public struct Place: Codable, Hashable {
    public var id: String
    public var name: String
    /// New keys go here.
    public var now: Bool
    /// How many keys are there, for the place new keys go to.
    public var keys: Int?
    /// What a command is given: the ID says which one it is. One that looks like an option is named instead.
    var given: String { id.isEmpty || id.hasPrefix("-") ? name : id }
  }
  public var word: String?
  public var canMake: Bool?
  public var folders: [Place]?
  public var error: String?
  public var fix: String?
}

/// What `aquaman agents connect --preview` says will change.
public struct ConnectPlan: Codable, Equatable {
  public var agent: String?
  public var changes: [String]?
  public var left: [String]?
  /// Set where the agent wants a person to agree to what the plugin may do.
  public var pluginMay: [String]?
  public var after: [String]?
  public var status: String
  public var error: String?
  public var fix: String?
}

/// What `start`, `move`, `keys restore|replace|revoke` and `service` answer.
public struct Outcome: Codable {
  public var ok: Bool?
  public struct One: Codable {
    public var name: String?
    public var file: String?
    public var status: String
    public var error: String?
    public var fix: String?
    public var still: [Int]?
    /// The old place did not let it go.
    public var copyLeft: Bool?
  }
  public var copyLeft: Bool?
  public var status: String?
  public var error: String?
  public var fix: String?
  public var reason: String?
  public var note: String?
  public var pluginInstall: String?
  /// How many keys a vault that was added had, and how many of them stay unused.
  public var found: Int?
  public var left: Int?
  public var copies: [String]?
  /// The name of the place inside a vault that was chosen.
  public var folder: String?
  public var results: [One]?
  public var humanSteps: [String]?
}

/// An agent that aquaman supports, as `aquaman agents --json` has it.
public struct Agent: Codable, Hashable, Identifiable {
  public struct Problem: Codable, Hashable {
    public var text: String
    public var fix: String?
  }
  public struct Binding: Codable, Hashable {
    public var project: String
    public var name: String
    public var service: String
    public var key: String
    public var routed: Bool
    /// "ready", "needs_approval" or "missing"; nil when that was not asked.
    public var state: String?
  }
  /// What aquaman wrote into one file of the agent's: the file and the entries, never the rest of it.
  public struct Written: Codable, Hashable {
    public var file: String
    public var lines: [String]
  }
  public var name: String
  public var title: String
  /// "ready", "does_not_start" or "missing": how its program is on this Mac.
  public var program: String
  public var version: String?
  /// nil when the agent did not say.
  public var connected: Bool?
  /// "on" or "off"; nil for an agent that has no switch, and while nobody could be asked.
  public var access: String?
  public var routes: [String]?
  public var projects: [Binding]?
  public var backups: [String]?
  public var problem: Problem?
  public var wrote: [Written]?
  public var id: String { name }
  var hasSwitch: Bool { name == "openclaw" || name == "hermes" }
  var isHere: Bool { program != "missing" }
  var starts: Bool { program != "does_not_start" }
  /// Where a person gets it.
  var site: URL? {
    [
      "openclaw": "https://openclaw.ai", "hermes": "https://hermes-agent.nousresearch.com",
      "claude-code": "https://claude.com/product/claude-code",
      "codex": "https://openai.com/codex/", "grok-build": "https://grok.com/product/build",
      "antigravity": "https://antigravity.google",
      "copilot": "https://github.com/features/copilot/cli",
    ][name].flatMap(URL.init(string:))
  }
}
public struct AgentsReply: Codable { public var agents: [Agent] }

/// One line of `aquaman audit tail --json`.
public struct Activity: Codable, Hashable, Identifiable {
  public var id: String
  public var at: String
  public var caller: String
  public var service: String
  public var kind: String
  public var what: String
  public var status: Int?
  public var result: String
  public var error: String?
  /// For a request: whether it left this Mac.
  public var sent: Bool?
  /// The host it went to, where that is known.
  public var to: String?
  /// The coding agent and the project, as the command said them, and the keys it was given.
  public var agent: String?
  public var project: String?
  public var keys: [String]?
}
public struct ActivityReply: Codable { public var entries: [Activity] }

/// What a doctor found. The one for coding agents names its checks and says ok or not; the others say it in words.
public struct CheckReply: Decodable {
  public struct Check: Decodable, Hashable {
    public var result: String?
    public var text: String?
    public var name: String?
    public var ok: Bool?
    public var detail: String?
    public var fix: Fix?
    var bad: Bool { result == "problem" || ok == false }
    var said: String { text ?? [name, detail].compactMap { $0 }.joined(separator: ": ") }
  }
  /// One command, or several lines.
  public struct Fix: Decodable, Hashable {
    public var lines: [String]
    public init(from decoder: Decoder) throws {
      let c = try decoder.singleValueContainer()
      if let many = try? c.decode([String].self) {
        lines = many
      } else {
        lines = [try c.decode(String.self)]
      }
    }
  }
  public var ok: Bool
  public var checks: [Check]
}

/// `aquaman audit verify --chain-only --json`.
struct VerifyReply: Codable { var valid: Bool }
