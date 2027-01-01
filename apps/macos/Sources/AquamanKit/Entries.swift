import SwiftUI

/// One key, wherever it is: a line of the window's list.
public struct Entry: Identifiable, Hashable {
  public enum Filter: String, CaseIterable {
    case all = "All"
    case plain = "In plain text"
    case vault = "In your vault"
  }
  enum Of: Hashable {
    case found(FoundKey)
    case vault(VaultKey)
    case agent(AgentKey)
  }
  public var id: String
  var of: Of
  /// The project or the agent it belongs to.
  var group: String
  var file: String
  var name: String
  var service: String
  var state: String
  var detail: String
  var dot: Color
  var inVault: Bool
}

/// Something that needs the person, with the one thing to do about it.
public struct Todo: Identifiable {
  public var id: String { "\(title)\n\(detail)" }
  public var title: String
  public var detail: String
  public var button = "Copy"
  /// A command to paste, when that is the thing to do.
  var copies: String?
  public var urgent: Bool
  /// Shows a part of the window; otherwise it does the thing itself.
  var shows = false
  public var act: @MainActor (Store) -> Void = { _ in }
}

let serviceNames = [
  "anthropic": "Anthropic", "openai": "OpenAI", "github": "GitHub", "xai": "xAI",
  "huggingface": "Hugging Face", "elevenlabs": "ElevenLabs", "aws": "AWS",
  "openrouter": "OpenRouter", "deepseek": "DeepSeek", "cloudflare-ai": "Cloudflare AI",
  "aquaman-proxy": "aquaman", "aquaman_internal": "aquaman", "aquaman-vault": "aquaman",
]
func serviceName(_ s: String) -> String {
  serviceNames[s] ?? s.prefix(1).uppercased() + s.dropFirst()
}

/// Who a line of the activity is about. A command that an agent ran says so itself.
func who(_ a: Activity) -> String {
  a.agent.map(hostTitle) ?? callerName(a.caller, kind: a.kind)
}

/// Who asked, as a person would say it.
func callerName(_ caller: String, kind: String = "request") -> String {
  if caller.hasPrefix("agent:") { return hostTitle(String(caller.dropFirst(6))) }
  // A project's name is a folder's name, which can be anything, an agent's name too.
  if caller.hasPrefix("project:") { return "Project \(caller.dropFirst(8))" }
  return [
    "operator": kind == "change" ? "You" : "A command", "loopback": "An agent", "route": "An app",
    "openshell": "OpenShell", "": "Unknown",
  ][caller] ?? caller
}

extension Store {
  /// Every key that was found or is held, the ones in plain text first within their group.
  public var entries: [Entry] {
    let plain = (scan?.keys ?? []).map { k -> Entry in
      let p = k.places.first
      let state =
        [
          "move": "Plain text", "code": "Code needs a change", "host": "Plain text",
          "stays": "Stays for now",
        ][k.action ?? ""] ?? "In an AI chat"
      let place: String = p?.project ?? k.host.map(hostTitle) ?? "Elsewhere"
      let dot: Color = k.replace ? .red : k.action == "stays" ? .secondary : .orange
      return Entry(
        id: "f:\(k.ref)", of: .found(k),
        group: k.action == nil ? "AI chats" : place,
        file: p?.file ?? "",
        name: p?.name.map(lastPart) ?? k.label, service: k.label, state: state,
        detail: k.tail.map { "ends in \($0)" } ?? "",
        dot: dot, inVault: false)
    }
    let agents = (vault?.agents ?? []).map { a -> Entry in
      let cut = agent(a.host)?.access == "off"
      return Entry(
        id: "a:\(a.id)", of: .agent(a), group: a.called,
        file: a.host == "hermes" ? "Hermes settings" : "OpenClaw settings", name: lastPart(a.name),
        service: serviceName(a.service),
        state: cut ? "Access ended" : "In your vault", detail: usage(a.lastUsed, a.usesToday),
        dot: cut ? .secondary : .green, inVault: true)
    }
    let states = ["ok": "In your vault", "ended": "Access ended", "gone": "File is not there"]
    let kept = (vault?.keys ?? []).map { k -> Entry in
      let state: String = states[k.state] ?? "File was changed"
      let dot: Color = k.state == "ok" ? .green : k.state == "ended" ? .secondary : .orange
      return Entry(
        id: "v:\(k.id)", of: .vault(k), group: k.project, file: k.file, name: k.name,
        service: serviceName(k.service),
        state: state, detail: usage(k.lastUsed, k.usesToday), dot: dot, inVault: true)
    }
    return plain + agents + kept
  }
  public func entry(_ id: String) -> Entry? { entries.first { $0.id == id } }

  func shown(_ filter: Entry.Filter, _ search: String) -> [(group: String, entries: [Entry])] {
    let mine = entries.filter {
      (filter == .all || $0.inVault == (filter == .vault))
        && (search.isEmpty
          || "\($0.name) \($0.group) \($0.service)".localizedCaseInsensitiveContains(search))
    }
    var groups: [String] = []
    for e in mine where !groups.contains(e.group) { groups.append(e.group) }
    return groups.map { g in (g, mine.filter { $0.group == g }) }
  }

  /// What needs the person, the most pressing first. The menu shows the first three.
  public var todos: [Todo] {
    if installing { return [] }
    if missing {
      return [
        Todo(
          title: "One more part to install", detail: "Aquaman needs its command line tool.",
          button: "Open", urgent: true, shows: true
        ) { s in s.page = .overview }
      ]
    }
    var out: [Todo] = []
    if let update {
      out.append(
        Todo(
          title: "The aquaman command is older than this app",
          detail: "Open the Terminal app and paste: \(update)", copies: update, urgent: true))
    }
    if isOff {
      out.append(
        Todo(
          title: "The aquaman proxy is not running",
          detail: "Apps whose keys are in your vault cannot reach their services.", button: "Start",
          urgent: true
        ) { s in Task { await s.start() } })
    } else if running, let problem = vault?.error {
      let n = Notice(.problem, problem, fix: vault?.fix)
      if let fix = n.fix, fix != "aquaman start" {
        out.append(
          n.isCommand
            ? Todo(
              title: problem, detail: "Open the Terminal app and paste: \(fix)", copies: fix,
              urgent: true)
            : Todo(title: problem, detail: fix, button: "Try again", urgent: true) { s in
              Task { await s.refresh() }
            })
      } else {
        out.append(
          Todo(
            title: problem, detail: "Starting it again usually helps.", button: "Start again",
            urgent: true
          ) { s in Task { await s.start() } })
      }
    }
    for v in vaults where v.added && v.locked == true {
      out.append(
        Todo(
          title: "\(v.title) is locked",
          detail: "Keys in it cannot be used. Open the Terminal app and paste: aquaman unlock",
          copies: "aquaman unlock", urgent: true))
    }
    for k in keys("host") {
      let who = k.host.map(hostTitle) ?? "An agent"
      let movable = Self.hostArguments(k) != nil
      out.append(
        Todo(
          title: "\(who) can read your \(k.label) key",
          detail: "It is in plain text in \(tilde(k.files.first?.file ?? "")).",
          button: movable ? "Move it" : "Review", urgent: true, shows: !movable
        ) { s in
          if movable { Task { await s.moveHost(k) } } else { s.show(key: "f:\(k.ref)") }
        })
    }
    if logIsWhole == false {
      out.append(
        Todo(
          title: "The activity log was changed",
          detail:
            "Entries are missing or were altered. For details, open the Terminal app and paste: aquaman audit verify",
          copies: "aquaman audit verify", urgent: true))
    }
    // An agent that does not start is no worry of aquaman's; its own page says so.
    for a in agents ?? [] where a.access != "off" && a.starts {
      guard let p = a.problem else { continue }
      out.append(
        Todo(
          title: "\(a.title) needs a look", detail: p.text + ".", button: "Review", urgent: true,
          shows: true
        ) { s in s.page = .agent(a.name) })
    }
    let ready = keys("move")
    if !ready.isEmpty {
      let places = ready.compactMap { $0.places.first?.project }.reduce(into: [String]()) {
        if !$0.contains($1) { $0.append($1) }
      }
      let named =
        places.prefix(3).joined(separator: ", ")
        + (places.count > 3 ? " and \(plural(places.count - 3, "more project"))" : "")
      out.append(
        Todo(
          title: "\(plural(ready.count, "key")) can move to your vault now",
          detail: "\(named). The apps need no change.", button: "Review", urgent: false, shows: true
        ) { s in
          s.filter = .plain
          s.selected = nil
          s.page = .keys
        })
    }
    let exposed = exposed
    if !exposed.isEmpty {
      out.append(
        Todo(
          title:
            "\(plural(exposed.count, "key")) \(exposed.count == 1 ? "is" : "are") in your AI chats",
          detail: "Make a new key where you got it, and delete the old one there.",
          button: "Review", urgent: false, shows: true
        ) { s in s.show(key: "f:\(exposed[0].ref)") })
    }
    let lost = (vault?.keys ?? []).filter { $0.state == "gone" || $0.state == "changed" }
    if !lost.isEmpty {
      out.append(
        Todo(
          title:
            "\(plural(lost.count, "project file")) no longer \(lost.count == 1 ? "holds" : "hold") aquaman's stand-in",
          detail: "The file was changed, moved or deleted.", button: "Review", urgent: false,
          shows: true
        ) { s in s.show(key: "v:\(lost[0].id)") })
    }
    let copies = (agents ?? []).flatMap { $0.backups ?? [] }
    if let first = copies.first {
      out.append(
        Todo(
          title:
            "OpenClaw kept \(copies.count == 1 ? "a backup" : "\(copies.count) backups") with an old key",
          detail:
            "Once OpenClaw works, you can delete \(copies.count == 1 ? (first as NSString).lastPathComponent : "them").",
          button: "Show in Finder", urgent: false
        ) { _ in Outside.reveal(copies) })
    }
    if scan?.unread.time == true || lookFailed {
      out.append(
        Todo(
          title: "The last look for keys did not finish",
          detail: scan == nil
            ? "Nothing is known about your files yet." : "There may be more keys than shown.",
          button: "Look again", urgent: false
        ) { s in Task { await s.look() } })
    }
    if let denied = scan?.unread.denied, !denied.isEmpty {
      out.append(
        Todo(
          title: "macOS did not let aquaman look everywhere",
          detail: "Not opened: \(denied.prefix(3).map(tilde).joined(separator: ", ")).",
          button: "Open Settings", urgent: false
        ) { _ in
          Outside.open(
            URL(
              string:
                "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders")!)
        })
    }
    if let v = vault, used, !v.daemon.startsAtLogin, v.daemon.canStartAtLogin {
      out.append(
        Todo(
          title: "The aquaman proxy does not start when you log in",
          detail: "After a restart, your apps cannot reach their services until it runs.",
          button: "Turn on", urgent: false
        ) { s in Task { await s.setLogin(true) } })
    }
    return out
  }

  /// The agents that are on this Mac.
  var here: [Agent] { (agents ?? []).filter(\.isHere) }
  /// The plain keys in this agent's own settings.
  func held(by a: Agent) -> [FoundKey] { keys("host").filter { $0.host == a.name } }
  func trouble(_ a: Agent) -> Bool {
    a.access != "off" && a.starts
      && (a.problem != nil || checks[a.name]?.ok == false || !held(by: a).isEmpty)
  }
  func state(_ a: Agent) -> (text: String, dot: Color) {
    if !a.starts { return ("Does not start", .orange) }
    if a.access == "off" { return ("Access ended", .secondary) }
    if !held(by: a).isEmpty { return ("Still holds a key", .red) }
    if !a.isHere { return ("Not installed", .secondary) }
    if a.problem != nil || checks[a.name]?.ok == false { return ("Needs a look", .red) }
    return a.connected == true
      ? ("Connected", .green)
      : a.connected == false ? ("Not connected", .secondary) : ("Did not answer", .orange)
  }

  /// What a report starts with.
  var versions: String {
    let mac = ProcessInfo.processInfo.operatingSystemVersion
    return [
      appVersion.map { "app \($0)" }, "aquaman \(vault?.version ?? "not found")",
      "macOS \(mac.majorVersion).\(mac.minorVersion)",
    ].compactMap { $0 }.joined(separator: ", ")
  }

  /// The vaults in use, the main one first.
  var vaults: [Vault] { vault?.vaults.filter(\.used) ?? [] }
  func vault(named name: String) -> Vault? { vault?.vaults.first { $0.name == name } }
  /// Where a key goes when it is moved.
  var newKeys: Vault? { vaults.first(where: \.newKeys) }

  public var headline: String {
    if installing { return "Installing…" }
    if scan == nil && scanning { return "Looking…" }
    let n = todos.count
    return n > 0
      ? "\(plural(n, "thing")) to look at"
      : vault == nil
        ? "One moment…"
        : scan != nil ? "All calm" : looked ? "Not looked yet" : "Welcome to the reef"
  }
  public var summary: String {
    if settingUp { return "" }
    let kept = entries.filter(\.inVault).count
    let held = keysKnown ? "\(plural(kept, "key")) in your vault" : "The proxy is off"
    guard let scan else { return kept > 0 ? held : looked ? "" : "Let's see where your keys are." }
    return "\(held), \(scan.keys.isEmpty ? "none" : "\(scan.keys.count)") in plain text"
  }

  /// Under the headline of the overview, where the numbers have a place of their own.
  var beneath: String {
    guard scan != nil else { return looked || scanning ? "" : "Let's see where your keys are." }
    return todos.isEmpty && vault != nil ? "Nothing needs you." : ""
  }
  /// How often a key was used since midnight, by anyone. Only so much of the log is read, so a full reading says "or more".
  var usesToday: String? {
    guard let activity else { return nil }
    let today = activity.filter { moment($0.at).map(Calendar.current.isDateInToday) ?? false }
    let used = today.filter { $0.kind != "change" && $0.result == "ok" }.count
    return "\(used)\(today.count >= Self.logLines ? "+" : "")"
  }
  func list(_ which: Entry.Filter) {
    filter = which
    page = .keys
  }

  /// Under the state in the sidebar.
  var keysAreIn: String? {
    vaults.first.map {
      "Keys in \(vaults.count > 1 ? "\(vaults.count) vaults" : $0.name == "keychain" ? "your Keychain" : $0.title)"
    }
  }
  /// Where a key goes when it is moved. A vault with an account keeps a copy elsewhere, and that is said.
  var goesTo: String {
    newKeys.map { "\($0.title), \($0.place.prefix(1).lowercased())\($0.place.dropFirst())" }
      ?? "Your vault"
  }

  /// How the vault is, as far as aquaman said.
  var vaultState: (text: String, dot: Color) {
    guard let v = vault else { return ("One moment…", .secondary) }
    if !v.daemon.running { return ("Opens with the proxy", .secondary) }
    return v.error == nil ? ("Open", .green) : ("Needs a look", .red)
  }
  /// One of them. Only the main one is opened by every look, so of another it is said that it is used, not how it
  /// is. Which keys are in it is known through the main one, so it is no better off than that.
  func state(_ v: Vault) -> (text: String, dot: Color) {
    if !v.main && !v.added { return ("Not added", .secondary) }
    if v.locked == true { return ("Locked", .orange) }
    return v.main || !running || vault?.error != nil ? vaultState : ("In use", .green)
  }
  /// The projects whose keys are in the vault.
  var projects: [String] {
    (vault?.keys ?? []).filter { $0.state != "ended" }.map(\.project).reduce(into: []) {
      if !$0.contains($1) { $0.append($1) }
    }
  }
  /// An agent that aquaman can connect: one that holds a key of its own has it moved first.
  func canConnect(_ a: Agent) -> Bool {
    a.isHere && a.connected == false && a.access != "off" && held(by: a).isEmpty
  }
  /// Who a stored key is for.
  func users(of h: VaultReply.Held) -> String {
    let agents = (agents ?? []).filter { h.shared && $0.routes?.contains(h.service) == true }
    let all = h.projects + agents.map(\.title)
    return (all.isEmpty ? "For no project or agent yet" : "For \(all.joined(separator: ", "))")
      + (h.linked ? " · your own item, aquaman only reads it" : "")
  }

  struct Good: Identifiable {
    var id: String { title }
    var title: String
    var detail: String
  }
  /// What was looked at and is fine; what is not is among the things that need the person.
  var working: [Good] {
    guard let v = vault else { return [] }
    var out: [Good] = []
    if logIsWhole == true {
      out.append(
        Good(title: "The activity log checks out", detail: "Its entries follow on from each other"))
    }
    if v.daemon.startsAtLogin { out.append(Good(title: "Starts when you log in", detail: "")) }
    return out
  }

  func show(key id: String) {
    filter = .all
    selected = id
    page = .keys
  }
}

/// A time as the commands write it.
func moment(_ at: String) -> Date? {
  try? Date(at, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))
}

/// "14:02" today, "28 Dec 14:02" before.
func clock(_ at: String) -> String {
  guard let d = moment(at) else { return at }
  return Calendar.current.isDateInToday(d)
    ? d.formatted(date: .omitted, time: .shortened)
    : d.formatted(.dateTime.day().month(.abbreviated).hour().minute())
}
