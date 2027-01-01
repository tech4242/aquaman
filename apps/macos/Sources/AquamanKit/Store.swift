import Combine
import Foundation

/// What the window shows.
public enum Page: Hashable {
  case overview, keys, activity, feedback, settings
  case vault(String)
  case agent(String)
}

public struct Notice: Equatable {
  public enum Kind { case done, info, problem }
  public var kind: Kind
  public var text: String
  /// A command or a step that helps, as the engine words it.
  public var fix: String?
  /// Whether the fix is a command to paste, and not a sentence.
  var isCommand: Bool { fix.map(isCommandLine) ?? false }
  /// The proxy in a terminal window, which is all this app opens a terminal for.
  var isForTerminal: Bool {
    fix.map { ["aquaman daemon", "aquaman stop; aquaman daemon"].contains($0) } ?? false
  }
  public init(_ kind: Kind, _ text: String, fix: String? = nil) {
    self.kind = kind
    self.text = text
    self.fix = fix.map { $0.hasPrefix("Run: ") ? String($0.dropFirst(5)) : $0 }
  }
}

/// What the window and the menu show, and the only place that runs commands.
@MainActor public final class Store: ObservableObject {
  @Published public private(set) var scan: ScanReply?
  @Published public private(set) var vault: KeysReply?
  @Published public private(set) var busy: String?
  @Published public private(set) var scanning = false
  /// The last look did not finish, so what is shown may be out of date or nothing.
  @Published public private(set) var lookFailed = false
  @Published public var notice: Notice?
  @Published public private(set) var agents: [Agent]?
  @Published public private(set) var activity: [Activity]?
  @Published private(set) var activityFailed = false
  /// Keys in AI chats that the person says they replaced, by `ref`.
  @Published private(set) var replaced: [String] {
    didSet { memory.set(replaced, forKey: "replaced") }
  }
  /// Whether the activity log is whole; nil while nobody looked.
  @Published public private(set) var logIsWhole: Bool?
  @Published public private(set) var checks: [String: CheckReply] = [:]
  /// What the vault holds; nil until it was read.
  @Published public private(set) var held: VaultReply?
  @Published private(set) var readingVault = false
  @Published private(set) var readingAgents = false
  /// What connecting an agent will change, while the person decides.
  @Published public private(set) var plan: ConnectPlan?
  @Published public var page: Page = .overview {
    didSet {
      if page != oldValue {
        notice = nil
        plan = nil
      }
    }
  }
  /// The key whose details the window shows, by `Entry.id`.
  @Published public var selected: String?
  @Published public var filter: Entry.Filter = .all
  @Published public var chats: Bool { didSet { memory.set(chats, forKey: "chats") } }

  /// The command is not on this Mac, so there is nothing to show yet.
  @Published public private(set) var missing = false
  /// The command that updates `aquaman`, when that is older than this app.
  @Published private(set) var update: String?
  /// What has to be there before it can be installed.
  @Published private(set) var lacks: Lack?
  @Published private(set) var installing = false
  /// Why it was not installed, as Homebrew says it.
  @Published private(set) var installFailed: String?
  /// The command appears a moment before Homebrew has finished.
  var settingUp: Bool { missing || installing }

  /// Called when an answer arrives that the person should see.
  public var attention: () -> Void = {}
  /// Opens the window.
  public var openWindow: () -> Void = {}
  /// Opens this app at login, or stops doing so.
  public var openAtLogin: (Bool) -> Void = { _ in }

  private var refreshing: Task<Void, Never>?
  /// Looks whether the proxy runs in its terminal window by now.
  private(set) var waiting: Task<Void, Never>?
  /// How often something was changed, so that a reading begun before is known to be out of date.
  private var changes = 0
  /// Something changed while a scan was under way, so what it finds is out of date.
  private var again = false
  private let tool: Tool
  private let installer: Installer
  private let memory: UserDefaults
  let appVersion: String?
  /// The most keys one question may show.
  nonisolated static let perQuestion = 10
  static let waits = "120"

  public init(
    tool: Tool, installer: Installer = Homebrew(), memory: UserDefaults = .standard,
    appVersion: String? = nil
  ) {
    self.tool = tool
    self.installer = installer
    self.memory = memory
    self.appVersion = appVersion
    chats = memory.bool(forKey: "chats")
    replaced = memory.stringArray(forKey: "replaced") ?? []
  }

  // MARK: what is shown

  func keys(_ action: String) -> [FoundKey] { scan?.keys.filter { $0.action == action } ?? [] }
  /// Keys that are in a chat's history and were not replaced yet.
  var exposed: [FoundKey] { scan?.keys.filter { $0.replace && !replaced.contains($0.ref) } ?? [] }
  func setReplaced(_ key: FoundKey) { if !replaced.contains(key.ref) { replaced.append(key.ref) } }
  func agent(_ name: String) -> Agent? { agents?.first { $0.name == name } }
  var running: Bool { vault?.daemon.running ?? false }
  /// The list of the vault was read at least once. Before that no key is not the same as none.
  var keysKnown: Bool { vault.map { $0.error == nil || !$0.keys.isEmpty } ?? false }
  var used: Bool { memory.bool(forKey: "used") }
  var looked: Bool { scan != nil || memory.bool(forKey: "looked") }
  /// Something on this Mac gets its keys through the proxy.
  var needed: Bool {
    (!keysKnown && memory.bool(forKey: "hasKeys")) || !(scan?.moved.isEmpty ?? true)
      || !projects.isEmpty || !(vault?.agents.isEmpty ?? true)
      || (agents ?? []).contains { $0.connected == true && $0.access != "off" }
  }
  /// It is needed and does not run, which is a problem. Without the first it is only off.
  public var isOff: Bool { vault != nil && !running && needed }
  var starting: Bool { busy == Self.startingIt }
  static let startingIt = "Starting the aquaman proxy…"
  /// Whether the switch for the login does something: one that is on can always be switched off.
  var canLogin: Bool {
    vault.map { $0.daemon.canStartAtLogin || $0.daemon.startsAtLogin } ?? true
  }
  /// Whether it can be started, as far as is known.
  var canStart: Bool { vault != nil && !running && !starting }

  // MARK: the command itself

  /// Has Homebrew install the command, on the person's wish only.
  func install() async {
    guard !installing else { return }
    installing = true
    installFailed = nil
    let end = await installer.install()
    await refresh()
    installing = false
    if end == .stopped { return }
    if !missing {
      page = .overview
      await lookAround()
    } else if case .failed(let why) = end {
      installFailed = why
    } else {
      installFailed = "It finished, and the command is not where it should be."
    }
    attention()
  }
  func stopInstalling() { installer.stop() }
  func getDeveloperTools() { installer.getDeveloperTools() }

  // MARK: reading

  /// At launch: what was running before is started again; on a Mac that never used aquaman nothing is.
  public func open() async {
    await refresh()
    if vault != nil, !running, used, !memory.bool(forKey: "stopped") { await start() }
  }

  /// When the window opens, and when the person asks. Files are only looked at
  /// once they asked for that the first time: macOS may ask them about folders.
  public func lookAround(again: Bool = false) async {
    async let a: Void = refresh()
    async let b: Void = readAgents()
    async let c: Void = readActivity()
    async let d: Void = verifyLog()
    if again || memory.bool(forKey: "looked") { await look() }
    _ = await (a, b, c, d)
  }

  func readAgents() async {
    readingAgents = true
    defer { readingAgents = false }
    do { agents = try await tool.ask(AgentsReply.self, ["agents", "--json"]).agents } catch {
      if notice == nil { show(error) }
    }
  }
  /// How much of the log is read.
  static let logLines = 1000
  /// What is on screen is read again; a failure here is said by the reading of the keys.
  public func readActivity() async {
    let r = try? await tool.ask(
      ActivityReply.self, ["audit", "tail", "-n", "\(Self.logLines)", "--json"])
    if let r, r.entries != activity { activity = r.entries }
    if activityFailed != (r == nil) { activityFailed = r == nil }
  }
  private func verifyLog() async {
    logIsWhole =
      (try? await tool.ask(VerifyReply.self, ["audit", "verify", "--chain-only", "--json"]))?.valid
  }

  /// Reads the names of what the vault holds. A vault that can ask the person is read only on their wish.
  func readVault(wanted: Bool = false) async {
    guard running, !readingVault, wanted || vault?.vaultAsks == false else { return }
    readingVault = true
    defer { readingVault = false }
    var asked: Int
    repeat {
      asked = changes
      var problem: Notice?
      do {
        let now = try await tool.ask(VaultReply.self, ["vault", "--json"])
        if let e = now.error {
          problem = Notice(.problem, e, fix: now.fix)
        } else if asked == changes {
          held = now
        }
      } catch { problem = Self.notice(for: error) }
      // The answer to what the person just did stays; this reading comes by itself.
      if let problem, wanted || notice == nil { notice = problem }
      // Something was changed meanwhile, so the answer is out of date.
    } while asked != changes
  }

  /// Adds a vault, or has new keys stored in one. A person says yes in aquaman's own window.
  func add(_ v: Vault) async {
    await change(v, "add", "added") { r in
      let found = r.found ?? 0
      let left = r.left ?? 0
      if vault(named: v.name)?.locked == true { return "\(v.title) is added, and is locked." }
      return "\(v.title) is added."
        + (found > 0
          ? " \(plural(found, "key")) that aquaman stored there before can be used again." : "")
        + (left > 0
          ? " \(plural(left, "key")) there cannot be used, because another vault has one of that name."
          : "")
    }
  }
  func useForNewKeys(_ v: Vault) async {
    await change(v, "use", "used") { _ in "Keys you move from now on go to \(v.title)." }
  }
  /// The places inside a vault. Reading them can make the vault ask the person, so it is done on their wish only.
  func places(in v: Vault) async -> PlacesReply {
    do {
      let r = try await tool.ask(PlacesReply.self, ["vault", "place", "--vault", v.name, "--json"])
      if r.folders != nil || r.error != nil { return r }
      return PlacesReply(error: Self.notUnderstood)
    } catch {
      let n = Self.notice(for: error)
      return PlacesReply(error: n.text, fix: n.fix)
    }
  }
  /// Has new keys of a vault stored in one place inside it, and moves the stored ones along if wanted.
  func place(_ v: Vault, _ place: String, make: Bool, along: Bool) async {
    await moving(
      ["vault", "place", place, "--vault", v.name] + (make ? ["--create"] : [])
        + (along ? [] : ["--keep-stored"]), done: "placed"
    ) { r in
      let moved = r.results?.filter { $0.status == "moved" }.count ?? 0
      return "New keys go to “\(r.folder ?? place)” in \(v.title)."
        + (moved > 0 ? " \(plural(moved, "key")) moved there." : "")
    }
  }
  /// Moves one stored key to another place in its vault.
  func moveTo(_ key: VaultReply.Held, _ place: String, make: Bool) async {
    await moving(
      ["vault", "move", key.id, place] + (make ? ["--create"] : []), done: "moved"
    ) { r in "\(serviceName(key.service)) · \(key.key) is in “\(r.folder ?? place)” now." }
  }
  private func moving(_ args: [String], done: String, said: (Outcome) -> String) async {
    await working("Answer the question that just appeared…") {
      guard try await started() else { return }
      let (r, not) = try await act(args + ["--timeout", Self.waits], done: done)
      if let not, r.status != "partly" {
        notice = not
        return
      }
      let all = r.results ?? []
      let stayed = all.filter { $0.status == "failed" }
      let copies = r.copyLeft == true ? 1 : all.filter { $0.copyLeft == true }.count
      var text = said(r)
      if let first = stayed.first {
        text +=
          " \(plural(stayed.count, "key")) stayed where \(stayed.count == 1 ? "it was" : "they were"): \(first.error ?? "")."
      }
      if copies > 0 {
        text +=
          " The vault did not delete the old copy of \(plural(copies, "key")). Delete it there yourself."
      }
      notice = Notice(
        stayed.isEmpty && copies == 0 ? .done : .problem, text, fix: stayed.first?.fix)
    }
    attention()
    await readVault()
  }
  func remove(_ v: Vault) async {
    await change(v, "remove", "removed") { _ in
      "\(v.title) is no longer used. What is in it stays in it, and works again when you add it again."
    }
  }
  private func change(
    _ v: Vault, _ what: String, _ word: String, said: (Outcome) -> String
  ) async {
    let asks = what != "remove"
    await working(asks ? "Answer the question that just appeared…" : "Taking \(v.title) off…") {
      guard try await started() else { return }
      let (r, not) = try await act(
        ["vault", what, v.name] + (asks ? ["--timeout", Self.waits] : []), done: word)
      // Whether an added one is locked is in the list.
      if not == nil { await refresh() }
      notice = not ?? Notice(.done, said(r))
    }
    if asks { attention() }
    await readVault()
    await readAgents()
  }

  /// Asks what connecting would change. Nothing is changed by that.
  func prepare(_ agent: Agent) async {
    await working("Looking at what will change…") {
      // Which keys an agent can use is in the vault, which only a running aquaman reads.
      if agent.hasSwitch { guard try await started() else { return } }
      let p = try await tool.ask(
        ConnectPlan.self, ["agents", "connect", agent.name, "--preview", "--json"])
      if p.status == "preview", p.agent == agent.name, p.changes != nil {
        if page == .agent(agent.name) { plan = p }
      } else {
        notice = Notice(.problem, p.error ?? Self.notUnderstood, fix: p.fix)
      }
    }
  }
  func forgetPlan() { plan = nil }

  /// Does what the plan on screen says. The consent an agent wants is given only for a plan that showed it.
  func connect(_ agent: Agent) async {
    guard let p = plan, p.agent == agent.name else { return }
    await working("Connecting \(agent.title)… This can take a minute.") {
      // Only an agent with requests of its own needs the local address; connecting starts aquaman itself.
      if agent.hasSwitch { guard try await started() else { return } }
      let (r, not) = try await act(
        ["agents", "connect", agent.name] + (p.pluginMay == nil ? [] : ["--accept-capabilities"]),
        done: "connected")
      if not == nil {
        plan = nil
        memory.set(true, forKey: "used")
      }
      notice =
        not ?? Notice(.done, "\(agent.title) is connected.\(r.note.map { " \($0)." } ?? "")")
    }
    await readAgents()
    attention()
  }

  /// Takes aquaman's hook out of a coding agent's settings again.
  func disconnect(_ agent: Agent) async {
    await working("Disconnecting \(agent.title)…") {
      let (r, not) = try await act(["agents", "disconnect", agent.name], done: "disconnected")
      notice =
        not
        ?? Notice(.done, "\(agent.title) is no longer connected.\(r.note.map { " \($0)." } ?? "")")
    }
    await readAgents()
  }

  /// Asks the agent's doctor. It can open the vault, so it runs only when the person asks.
  func check(_ agent: Agent) async {
    let doctor =
      ["openclaw": ["openclaw", "doctor"], "hermes": ["hermes", "doctor"]][agent.name] ?? [
        "coder", "doctor", "--agent", agent.name,
      ]
    await working("Checking \(agent.title)…", keepsChecks: true) {
      checks[agent.name] = try await tool.ask(CheckReply.self, doctor + ["--json"])
    }
    await readAgents()
  }

  func setAccess(_ agent: Agent, _ on: Bool) async {
    await working(
      on ? "Answer the question that just appeared…" : "Ending \(agent.title)'s access…"
    ) {
      let (r, not) = try await act(
        ["agents", on ? "on" : "off", agent.name] + (on ? ["--timeout", Self.waits] : []),
        done: on ? "on" : "off")
      notice =
        not
        ?? Notice(
          .done,
          (on
            ? "\(agent.title) can use your keys again. It may take a minute until it tries."
            : "\(agent.title) can no longer use any of your keys. They are still in your vault.")
            + (r.note.map { " \($0)." } ?? ""))
    }
    await readAgents()
    if on { attention() }
  }

  /// One reading at a time: whoever asks while one is under way gets the next, so an older answer never replaces a newer one.
  public func refresh() async {
    if let now = refreshing {
      await now.value
      if let next = refreshing {
        await next.value
        return
      }
    }
    let mine = Task {
      await readKeys()
      refreshing = nil
    }
    refreshing = mine
    await mine.value
  }

  private func readKeys() async {
    do {
      var now = try await tool.ask(KeysReply.self, ["keys", "--json"])
      // Without an answer from the vault the list is not known, which is not the same as empty.
      if now.error != nil, now.keys.isEmpty { now.keys = vault?.keys ?? [] }
      if now != vault { vault = now }
      let old = appVersion.map { now.version.compare($0, options: .numeric) == .orderedAscending }
      let how = old == true ? await tool.update() : nil
      if how != update { update = how }
      if missing {
        missing = false
        // It was installed beside this app. After the Install button the look comes by itself.
        if !installing { Task { await lookAround() } }
      }
      if now.error == nil { memory.set(!now.keys.isEmpty, forKey: "hasKeys") }
      if let v = vault, !v.keys.isEmpty || !v.agents.isEmpty { memory.set(true, forKey: "used") }
    } catch ToolError.old(let how) {
      if missing { missing = false }
      if how != update { update = how }
    } catch ToolError.missing {
      let now = installer.lacks()
      if now != lacks { lacks = now }
      if !missing { missing = true }
    } catch {
      if missing { missing = false }
      if notice == nil { show(error) }
    }
  }

  public func look() async {
    guard !scanning else {
      again = true
      return
    }
    scanning = true
    defer { scanning = false }
    repeat {
      again = false
      do {
        scan = try await tool.ask(ScanReply.self, ["scan", "--json"] + (chats ? ["--chats"] : []))
        lookFailed = false
        memory.set(true, forKey: "looked")
      } catch {
        lookFailed = true
        show(error)
      }
    } while again
    if let id = selected, entry(id) == nil { selected = nil }
  }

  // MARK: doing

  private func working(_ label: String, keepsChecks: Bool = false, _ work: () async throws -> Void)
    async
  {
    guard busy == nil else { return }
    busy = label
    notice = nil
    // What a doctor found was true before this.
    if !keepsChecks { checks = [:] }
    do { try await work() } catch { show(error) }
    busy = nil
    await refresh()
  }

  /// Runs what changes something. Only the word given here, from a command that ended well, counts as done.
  private func act(_ args: [String], done: String...) async throws -> (Outcome, Notice?) {
    defer {
      changes += 1
      held = nil
    }
    let (r, code) = try await tool.answer(Outcome.self, args + ["--json"])
    return (
      r,
      Self.refusal(r)
        ?? (code == 0 && done.contains(r.status ?? "") ? nil : Notice(.problem, Self.notUnderstood))
    )
  }
  nonisolated static let notUnderstood =
    "aquaman gave an answer that this app does not understand, so it is not certain what was done. Look at the file and at Activity."

  private func started() async throws -> Bool {
    let r = try await tool.ask(Outcome.self, ["start", "--json"])
    if r.ok != true {
      let e = r.error ?? Self.notUnderstood
      notice = Notice(.problem, e, fix: r.fix ?? r.humanSteps?.first)
      return false
    }
    memory.set(true, forKey: "used")
    memory.set(false, forKey: "stopped")
    if let step = r.humanSteps?.first { notice = Notice(.info, step) }
    // Only a running aquaman says who may use keys. A failure here is not the answer to what was asked for.
    if let now = try? await tool.ask(AgentsReply.self, ["agents", "--json"]) {
      agents = now.agents
    }
    return true
  }

  public func start() async { await working(Self.startingIt) { _ = try await started() } }

  /// Runs the proxy in a terminal window, for a vault that asks the person per window. What runs there is this
  /// app's own command by its path, never text from an answer.
  func startInTerminal() async {
    guard let n = notice, n.isForTerminal else { return }
    // Ended first, so that the one that is waited for below is the new one.
    if n.fix?.contains("stop") == true {
      guard await stopped() else { return }
      await refresh()
    }
    do {
      let tool = "'\(try await tool.path().replacingOccurrences(of: "'", with: #"'\''"#))'"
      let file = FileManager.default.temporaryDirectory.appendingPathComponent("aquaman.command")
      try? FileManager.default.removeItem(at: file)
      guard
        FileManager.default.createFile(
          atPath: file.path, contents: Data("#!/bin/sh\nexec \(tool) daemon\n".utf8),
          attributes: [.posixPermissions: 0o700])
      else { throw CocoaError(.fileWriteUnknown) }
      Outside.open(file)
    } catch {
      show(error)
      return
    }
    let wait = Notice(
      .info, "Approve 1Password in the window that opened, and leave that window open.")
    notice = wait
    waiting?.cancel()
    waiting = Task {
      for _ in 0..<90 where !running {
        try? await Task.sleep(for: .seconds(Patience.terminal))
        if Task.isCancelled { return }
        if busy == nil { await refresh() }
      }
      guard running else {
        if notice == wait {
          notice = Notice(
            .problem, "The aquaman proxy did not start. The Terminal window says why.",
            fix: "Press Start to try again.")
        }
        return
      }
      memory.set(true, forKey: "used")
      memory.set(false, forKey: "stopped")
      if notice == wait { notice = nil }
      await readAgents()
    }
  }

  /// Until the person starts it, or does something that needs it.
  func stop() async {
    waiting?.cancel()
    if await stopped() { memory.set(true, forKey: "stopped") }
  }
  private func stopped() async -> Bool {
    var ok = false
    await working("Stopping the aquaman proxy…") {
      let r = try await tool.ask(Outcome.self, ["stop", "--json"])
      ok = r.ok == true
      if !ok { notice = Notice(.problem, r.error ?? Self.notUnderstood, fix: r.fix) }
    }
    return ok
  }

  /// `to` is what `aquaman move` is given, when it is not where new keys go.
  public func move(_ keys: [FoundKey], to: String? = nil, forProject: Bool = false) async {
    var changed = false
    let open = selected
    await working("Answer the question that just appeared…") {
      guard try await started() else { return }
      let targets = keys.compactMap(\.target)
      var moved = 0
      var still: [String] = []
      for part in Self.questions(targets) {
        let (r, not) = try await act(
          ["move"] + part + (to.map { ["--to", $0] + (forProject ? ["--for-project"] : []) } ?? [])
            + ["--timeout", Self.waits], done: "moved")
        moved += r.results?.filter { $0.status == "moved" }.count ?? 0
        for one in r.results ?? [] {
          if let lines = one.still, let file = one.file {
            still.append("\(tilde(file)), line \(lines.map(String.init).joined(separator: ", "))")
          }
        }
        if let not {
          notice = not
          break
        }
      }
      changed = moved > 0
      if moved > 0 {
        var text =
          moved == 1
          ? "1 key is in your vault. Restart the app that uses it if it is running."
          : "\(moved) keys are in your vault. Restart the apps that use them if they are running."
        if let place = still.first { text += " The key itself is still written in \(place)." }
        if let rest = notice {
          notice = Notice(
            rest.kind,
            "\(text) \(rest.kind == .problem ? rest.text : "The others were not changed.")",
            fix: rest.fix)
        } else {
          notice = Notice(.done, text)
        }
      }
    }
    // Not one the person opened since: the list is read again before this.
    if changed, selected == open { selected = nil }
    attention()
    if changed { await look() }
  }

  /// The keys as questions of at most ten. Those of one folder can share an address and are then moved together, so they stay in one question.
  nonisolated static func questions(_ targets: [MoveTarget]) -> [[String]] {
    var out: [[String]] = []
    var folders: [String] = []
    let folder = { (t: MoveTarget) in (t.file as NSString).deletingLastPathComponent }
    for t in targets where !folders.contains(folder(t)) { folders.append(folder(t)) }
    for f in folders {
      let mine = targets.filter { folder($0) == f }.map { "\($0.file):\($0.name)" }
      if let last = out.last, last.count + mine.count <= perQuestion {
        out[out.count - 1] = last + mine
      } else {
        for at in stride(from: 0, to: mine.count, by: perQuestion) {
          out.append(Array(mine[at..<min(at + perQuestion, mine.count)]))
        }
      }
    }
    return out
  }

  func moveHost(_ key: FoundKey) async {
    guard let args = Self.hostArguments(key) else { return }
    var changed = false
    let open = selected
    await working("Answer the question that just appeared…") {
      guard try await started() else { return }
      let (r, not) = try await act(args + ["--timeout", Self.waits], done: "moved")
      if let not {
        notice = not
        changed = r.status == "partly"
        return
      }
      changed = true
      let name = hostTitle(args[1])
      var text =
        "\(name)'s keys are in your vault. \(r.note ?? "Restart \(name) so that it reads its new settings")."
      if let copy = r.copies?.first {
        text +=
          " Once everything works, delete its backup, which still holds the old key: \(tilde(copy))"
      }
      if r.pluginInstall != nil {
        text += " Optional: to see aquaman inside \(name), paste this in Terminal."
      }
      notice = Notice(.done, text, fix: r.pluginInstall)
    }
    // Not one the person opened since: the list is read again before this.
    if changed, selected == open { selected = nil }
    attention()
    if changed {
      await look()
      await readAgents()
    }
  }

  /// What `aquaman` is given to move an agent's key; nil for a key that it does not move.
  nonisolated static func hostArguments(_ key: FoundKey) -> [String]? {
    guard key.action == "host", let host = key.host, ["hermes", "openclaw"].contains(host),
      key.profile?.hasPrefix("-") != true
    else { return nil }
    return ["move", host] + (key.profile.map { ["--profile", $0] } ?? [])
  }

  public func restore(_ key: VaultKey) async {
    await question(
      ["keys", "restore", key.id], word: "restored",
      done: "\(key.name) is back in \(tilde(key.file)) as plain text. Your vault keeps a copy.",
      rescan: true)
  }
  public func replace(_ key: VaultKey) async {
    await question(
      ["keys", "replace", key.id], word: "replaced",
      done: "The new key is in use. You can delete the old one where you got it.")
  }
  func revoke(_ key: VaultKey) async {
    await working("Ending access…") {
      if !running { guard try await started() else { return } }
      let (_, not) = try await act(["keys", "revoke", key.id], done: "revoked", "removed")
      notice =
        not
        ?? Notice(
          .done,
          key.state == "ended"
            ? "\(key.name) of \(key.project) is off the list. The key is still in your vault."
            : "\(key.project) can no longer use this key. It is still in your vault, and you can put it back into its file."
        )
    }
  }

  private func question(_ args: [String], word: String, done: String, rescan: Bool = false) async {
    var ok = false
    await working("Answer the question that just appeared…") {
      if !running { guard try await started() else { return } }
      let (_, not) = try await act(args + ["--timeout", Self.waits], done: word)
      notice = not ?? Notice(.done, done)
      ok = notice?.kind == .done
    }
    attention()
    if ok && rescan && scan != nil { await look() }
  }

  func setLogin(_ on: Bool) async {
    var ok = false
    await working(on ? "Answer the question that just appeared…" : "Changing…") {
      if on { guard try await started() else { return } }
      let (_, not) =
        try await
        (on
        ? act(["service", "install"], done: "installed", "already_installed")
        : act(["service", "uninstall"], done: "uninstalled", "not_installed"))
      if let not {
        notice = not
        return
      }
      ok = true
      // Taking it out of the login items also ends the one that runs, and the apps still need it.
      if !on, running { _ = try await started() }
    }
    if ok { openAtLogin(on) }
    if on { attention() }
  }

  // MARK: words

  /// What the command says did not happen; nil when it says nothing of the kind.
  nonisolated static func refusal(_ r: Outcome) -> Notice? {
    switch r.status {
    case "declined":
      return Notice(
        .info,
        "Nothing was changed. \(r.reason.map { "\($0)." } ?? "")".trimmingCharacters(
          in: .whitespaces))
    case "pending":
      return Notice(
        .info,
        "Nothing was changed. \(r.reason.map { "\($0)." } ?? "Nobody answered the question.")",
        fix: r.fix)
    case "nothing": return Notice(.info, "There was nothing to move.")
    default:
      if let e = r.error { return Notice(.problem, e, fix: r.fix) }
      if let one = r.results?.first(where: { $0.status == "failed" }) {
        return Notice(
          .problem, "\(one.name ?? "One key"): \(one.error ?? "not possible")", fix: one.fix)
      }
      return nil
    }
  }

  private func show(_ error: Error) {
    // A page of its own says that, from the reading of the keys.
    if case ToolError.missing = error { return }
    // The first thing in the list of what needs the person says that one already.
    if case ToolError.old = error, update != nil { return }
    notice = Self.notice(for: error)
  }
  private static func notice(for error: Error) -> Notice {
    Notice(.problem, error.localizedDescription, fix: (error as? ToolError)?.fix)
  }
}

/// Only what starts one of the programs aquaman works with is offered for copying.
func isCommandLine(_ text: String) -> Bool {
  [
    "aquaman ", "brew ", "npm install ", "openclaw ", "hermes ", "claude ", "codex ", "grok ",
    "agy ", "copilot ",
  ]
  .contains {
    text.hasPrefix($0)
  }
    && text.unicodeScalars.allSatisfy(plain.contains)
}
private let plain = Set(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_./:@=~+".unicodeScalars)

/// An agent host as it is written: "openclaw" is OpenClaw.
func hostTitle(_ host: String) -> String {
  [
    "openclaw": "OpenClaw", "hermes": "Hermes", "claude-code": "Claude Code", "codex": "Codex",
    "grok-build": "Grok Build", "antigravity": "Antigravity", "copilot": "Copilot CLI",
  ][host] ?? host
}

/// A path as a person reads it.
public func tilde(_ path: String) -> String { (path as NSString).abbreviatingWithTildeInPath }

func plural(_ n: Int, _ one: String) -> String { "\(n) \(one)\(n == 1 ? "" : "s")" }

/// "used 3 times today", "last used yesterday", "no use recorded".
func usage(_ last: String?, _ today: Int, now: Date = Date()) -> String {
  if today > 0 { return "used \(plural(today, "time")) today" }
  guard let at = last.flatMap(moment) else { return "no use recorded" }
  let days =
    Calendar.current.dateComponents(
      [.day], from: Calendar.current.startOfDay(for: at), to: Calendar.current.startOfDay(for: now)
    ).day ?? 0
  return days <= 1 ? "last used yesterday" : "last used \(days) days ago"
}
