import XCTest

@testable import AquamanKit

/// Answers commands from a script, and keeps what was asked.
final class Script: Tool, @unchecked Sendable {
  private let lock = NSLock()
  private var said: [[String]] = []
  /// Commands are run several at a time.
  var asked: [[String]] {
    get { lock.withLock { said } }
    set { lock.withLock { said = newValue } }
  }
  var answers: [String: (Int32, String)] = [:]
  /// What is answered from then on, once a command was run.
  var after: [String: [String: (Int32, String)]] = [:]
  /// Commands that wait until this is empty.
  var held: Set<String> {
    get { lock.withLock { holding } }
    set { lock.withLock { holding = newValue } }
  }
  private var holding: Set<String> = []
  var place = "/opt/it's here/aquaman"
  func path() async throws -> String { place }
  func run(_ args: [String]) async throws -> Reply {
    lock.withLock { said.append(args) }
    let key = answers.keys.sorted { $0.count > $1.count }.first {
      args.joined(separator: " ").hasPrefix($0)
    }
    var (code, text) = key.map { answers[$0]! } ?? (1, "")
    while held.contains(args[0]) { try await Task.sleep(nanoseconds: 10_000_000) }
    if let next = after.first(where: { args.joined(separator: " ").hasPrefix($0.key) }) {
      answers.merge(next.value) { _, new in new }
    }
    // Every answer has a version; a row that is about another one writes it.
    if text.hasPrefix("{"), !text.contains(#""v":"#) { text = #"{"v":1,"# + text.dropFirst() }
    return Reply(
      code: code, out: Data(text.utf8), err: key == nil ? "error: unknown command '\(args[0])'" : ""
    )
  }
}

extension Script {
  /// What the app may ask for, by command. The engine's tests hold the real command to the same list.
  static let known = try! JSONDecoder().decode(
    [String: [String]].self,
    from: Data(contentsOf: fixtures.appendingPathComponent("commands.json")))
  /// Kept answers of the real commands.
  static let fixtures = (1...5).reduce(URL(fileURLWithPath: #filePath)) { at, _ in
    at.deletingLastPathComponent()
  }.appendingPathComponent("test/fixtures/app-contract")
  /// Commands that were asked for and are not on that list.
  var strangers: [[String]] {
    asked.filter { args in
      let two = args.prefix(2).joined(separator: " ")
      guard let options = Self.known[two] ?? Self.known[args[0]] else { return true }
      return args.contains { $0.hasPrefix("-") && !options.contains($0) }
    }
  }
}

@MainActor final class StoreTests: XCTestCase {
  let script = Script()
  var memory: UserDefaults!
  var store: Store!

  override func setUp() async throws {
    memory = Memory()
    script.answers["keys --json"] = (0, vault(running: true))
    script.answers["start --json"] = (0, #"{"ok":true}"#)
    script.answers["scan --json"] = (0, scan([key("a"), key("b")]))
    store = Store(tool: script, memory: memory)
  }

  override func tearDown() async throws { XCTAssertEqual(script.strangers, []) }

  func vault(running: Bool, keys: String = "") -> String {
    #"{"v":1,"version":"2.0.0","daemon":{"running":\#(running),"starts_at_login":false,"can_start_at_login":true},"backend":"keychain","vaults":[\#(Say.vault("keychain", main: true, fresh: true))],"vault_asks":false,"keys":[\#(keys)],"agents":[]}"#
  }
  func key(_ project: String, _ extra: String = #""action":"move","#) -> String {
    #"{"id":"\#(project)","kind":"openai","label":"OpenAI","tail":"wxyz",\#(extra)"target":{"file":"/p/\#(project)/.env","name":"OPENAI_API_KEY","service":"openai","address":"OPENAI_BASE_URL"},"replace":false,"places":[{"where":"env","file":"/p/\#(project)/.env","name":"OPENAI_API_KEY","project":"\#(project)","days":3}]}"#
  }
  func scan(_ keys: [String]) -> String {
    #"{"v":1,"keys":[\#(keys.joined(separator: ","))],"moved":[],"files":2,"projects":2,"chats":0,"unread":{"denied":[],"size":0,"time":false}}"#
  }
  func commands() -> [String] { script.asked.map { $0.first! } }

  func testOpeningOnAMacThatNeverUsedItStartsNothing() async {
    script.answers["keys --json"] = (0, vault(running: false))
    await store.open()
    XCTAssertEqual(commands(), ["keys"])
    XCTAssertFalse(store.isOff)
  }

  func testLookingStartsNothingAndOpensChatsOnlyWhenAsked() async {
    await store.look()
    XCTAssertEqual(script.asked, [["scan", "--json"]])
    XCTAssertEqual(store.keys("move").count, 2)
    store.chats = true
    await store.look()
    XCTAssertEqual(script.asked.last, ["scan", "--json", "--chats"])
  }

  func testAfterAMoveItIsStartedAgainWhenTheAppOpens() async {
    script.answers["move"] = (
      0,
      #"{"status":"moved","results":[{"name":"OPENAI_API_KEY","file":"/p/a/.env","status":"moved"}]}"#
    )
    await store.look()
    await store.move([store.keys("move")[0]])
    XCTAssertEqual(
      script.asked.first { $0[0] == "move" },
      ["move", "/p/a/.env:OPENAI_API_KEY", "--timeout", "120", "--json"])
    XCTAssertEqual(store.notice?.kind, .done)
    script.asked = []
    script.answers["keys --json"] = (0, vault(running: false))
    await Store(tool: script, memory: memory).open()
    XCTAssertEqual(commands(), ["keys", "start", "agents", "keys"])
  }

  func testElevenKeysAreTwoQuestionsAndANoEndsIt() async {
    script.answers["scan --json"] = (0, scan((0..<11).map { key("p\($0)") }))
    script.answers["move"] = (0, #"{"status":"moved","results":[{"name":"X","status":"moved"}]}"#)
    await store.look()
    await store.move(store.keys("move"))
    XCTAssertEqual(script.asked.filter { $0[0] == "move" }.map { $0.count - 4 }, [10, 1])
    script.asked = []
    script.answers["move"] = (2, #"{"status":"declined","reason":"You said no"}"#)
    await store.move(store.keys("move"))
    XCTAssertEqual(script.asked.filter { $0[0] == "move" }.count, 1)
    XCTAssertEqual(store.notice, Notice(.info, "Nothing was changed. You said no."))
  }

  func testNothingIsMovedWhenItCannotStart() async {
    script.answers["start --json"] = (
      1, #"{"ok":false,"error":"The config file cannot be used","fix":"Correct the file"}"#
    )
    await store.look()
    await store.move(store.keys("move"))
    XCTAssertFalse(commands().contains("move"))
    XCTAssertEqual(
      store.notice, Notice(.problem, "The config file cannot be used", fix: "Correct the file"))
  }

  func testAKeyThatCouldNotBeMovedIsNamed() async {
    script.answers["move"] = (
      1,
      #"{"status":"partly","results":[{"name":"A","status":"moved"},{"name":"B","status":"failed","error":"The file changed","fix":"Look again"}]}"#
    )
    await store.look()
    await store.move(store.keys("move"))
    XCTAssertEqual(
      store.notice,
      Notice(
        .problem,
        "1 key is in your vault. Restart the app that uses it if it is running. B: The file changed",
        fix: "Look again"))
  }

  func testAnErrorOfTheVaultIsShownAndTheListStays() async {
    let one =
      #"{"id":"a1","project":"shop","service":"openai","name":"OPENAI_API_KEY","file":"/p/shop/.env","state":"ok","uses_today":0}"#
    script.answers["keys --json"] = (0, vault(running: true, keys: one))
    await store.refresh()
    store.selected = "v:a1"
    script.answers["keys --json"] = (
      0,
      vault(running: true).replacingOccurrences(
        of: #""backend""#,
        with: #""error":"The vault is locked","fix":"Run: aquaman unlock","backend""#)
    )
    await store.refresh()
    XCTAssertEqual(store.vault?.keys.count, 1)
    XCTAssertEqual(store.vault?.error, "The vault is locked")
    XCTAssertEqual(store.selected.flatMap(store.entry)?.name, "OPENAI_API_KEY")
    XCTAssertEqual(Notice(.problem, "x", fix: "Run: aquaman unlock").fix, "aquaman unlock")
  }

  func testKeysOfOneFolderStayInOneQuestion() {
    let at = { (n: Int, f: String) in
      MoveTarget(file: "/p/\(n)/\(f)", name: "OPENAI_API_KEY", service: "openai")
    }
    let all = (0..<9).map { at($0, ".env") } + [at(9, ".env"), at(10, ".env"), at(9, ".env.local")]
    XCTAssertEqual(Store.questions(all).map(\.count), [9, 3])
    XCTAssertEqual(Set(Store.questions(all).flatMap { $0 }).count, 12)
  }

  func testWhatWasMovedIsSaidWhenTheRestIsDeclined() async {
    script.answers["scan --json"] = (0, scan((0..<11).map { key("p\($0)") }))
    script.answers["move /p/p0"] = (
      0, #"{"status":"moved","results":[{"name":"X","status":"moved"}]}"#
    )
    script.answers["move /p/p10"] = (2, #"{"status":"declined","reason":"You said no"}"#)
    await store.look()
    await store.move(store.keys("move"))
    XCTAssertEqual(
      store.notice?.text,
      "1 key is in your vault. Restart the app that uses it if it is running. The others were not changed."
    )
  }

  func testTurningOffStartAtLoginKeepsItRunning() async {
    await store.refresh()
    script.answers["service uninstall"] = (0, #"{"status":"uninstalled"}"#)
    await store.setLogin(false)
    XCTAssertEqual(commands().suffix(4), ["service", "start", "agents", "keys"])
  }

  func testAScanAskedForDuringAScanIsMadeAfterIt() async {
    let a = Task { await store.look() }
    let b = Task { await store.look() }
    _ = await (a.value, b.value)
    XCTAssertEqual(commands(), ["scan", "scan"])
  }

  func testAStartUpFileThatLeavesSomethingRunningDoesNotHoldItUp() throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: home) }
    let rc = home.appendingPathComponent(".zshrc")
    for (text, found) in [
      ("sleep 8 &\nexport PATH=/x/bin:$PATH CODEX_HOME=/x/codex GROK_HOME=not-a-path", true),
      ("sleep 8", false),
    ] {
      try text.write(to: rc, atomically: true, encoding: .utf8)
      let from = Date()
      let said = CommandLineTool.terminal(
        shell: "/bin/zsh",
        environment: ["HOME": home.path, "ZDOTDIR": home.path, "PATH": "/usr/bin:/bin"], limit: 2)
      XCTAssertEqual(said["PATH"]?.hasPrefix("/x/bin:"), found ? true : nil)
      XCTAssertEqual(said["CODEX_HOME"], found ? "/x/codex" : nil)
      XCTAssertNil(said["GROK_HOME"])
      XCTAssertLessThan(Date().timeIntervalSince(from), 4)
    }
  }

  func testACommandThatNeverEndsIsGivenUp() throws {
    let tool = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    // What it started keeps the pipe open after it is gone.
    try "#!/bin/sh\nif [ \"$1\" = stuck ]; then sleep 8 & sleep 8; fi\necho \"{}\"; echo note >&2\n"
      .write(to: tool, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tool.path)
    defer { try? FileManager.default.removeItem(at: tool) }
    let command = CommandLineTool(path: tool.path)
    let reply = try command.runNow(["fine"])
    XCTAssertEqual([String(decoding: reply.out, as: UTF8.self), reply.err], ["{}\n", "note\n"])
    let from = Date()
    XCTAssertThrowsError(try command.runNow(["stuck"], limit: 1)) {
      XCTAssertTrue("\($0.localizedDescription)".contains("did not finish"))
    }
    XCTAssertLessThan(Date().timeIntervalSince(from), 4)
    XCTAssertGreaterThan(
      CommandLineTool.limit(["move", "--timeout", Store.waits]), CommandLineTool.limit(["keys"]))
  }

  func testAnOlderCommandIsSaidToBeOlder() async {
    script.answers = [:]
    await store.lookAround()
    XCTAssertEqual(store.update, "npm install -g aquaman-proxy aquaman-coder")
    XCTAssertEqual(store.todos.map(\.copies), ["npm install -g aquaman-proxy aquaman-coder"])
    XCTAssertEqual(store.headline, "1 thing to look at")
  }

  func testTheCommandIsUpdatedByWhatInstalledIt() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let kept = folder.appendingPathComponent("Cellar/aquaman/1.1.3/bin")
    try FileManager.default.createDirectory(at: kept, withIntermediateDirectories: true)
    let real = kept.appendingPathComponent("aquaman")
    try Data().write(to: real)
    let link = folder.appendingPathComponent("aquaman")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
    script.place = link.path
    let brew = await script.update()
    XCTAssertEqual(brew, "brew upgrade aquaman")
    script.place = "/Users/ada/.nvm/versions/node/v24/bin/aquaman"
    let npm = await script.update()
    XCTAssertEqual(npm, "npm install -g aquaman-proxy aquaman-coder")
    XCTAssertTrue(isCommandLine(npm))
  }

  func testOnlyAMoveOfAnAgentsSettingsIsRunFromAScan() throws {
    let cases: [(String, [String]?)] = [
      (#""action":"host","host":"hermes","#, ["move", "hermes"]),
      (
        #""action":"host","host":"openclaw","profile":"work","#,
        ["move", "openclaw", "--profile", "work"]
      ),
      (#""action":"stays","host":"hermes","#, nil), (#""action":"host","host":"other","#, nil),
      (#""action":"host","host":"hermes","profile":"--json","#, nil), (#""action":"host","#, nil),
    ]
    for (fields, args) in cases {
      XCTAssertEqual(
        Store.hostArguments(
          try JSONDecoder().decode(FoundKey.self, from: Data(key("x", fields).utf8))), args, fields)
    }
  }

  func testOnlyTheRightWordFromACommandThatEndedWellIsDone() async {
    let k = VaultKey(
      id: "a1", project: "shop", service: "openai", name: "K", file: "/p/.env", state: "ok",
      usesToday: 0)
    for (code, text, kind) in [
      (Int32(0), #"{"status":"replaced"}"#, Notice.Kind.done), (0, "{}", .problem),
      (1, "{}", .problem), (0, #"{"status":"later"}"#, .problem),
      (1, #"{"status":"replaced"}"#, .problem), (2, #"{"status":"declined"}"#, .info),
    ] {
      script.answers["keys replace"] = (code, text)
      await store.replace(k)
      XCTAssertEqual(store.notice?.kind, kind, "\(code) \(text)")
    }
    script.answers["start --json"] = (0, "{}")
    await store.start()
    XCTAssertEqual(store.notice?.kind, .problem)
  }

  func testAnAnswerInAnotherFormSaysWhatToUpdate() async {
    for (v, fix) in [
      ("2", ToolError.newer.fix), ("null", "npm install -g aquaman-proxy aquaman-coder"),
    ] {
      script.answers["keys --json"] = (
        0, vault(running: true).replacingOccurrences(of: #""v":1"#, with: #""v":\#(v)"#)
      )
      store = Store(tool: script, memory: memory)
      await store.refresh()
      XCTAssertEqual(store.notice?.fix ?? store.update, fix)
      XCTAssertNil(store.vault)
    }
  }

  func testWhenAKeyWasUsed() throws {
    let now = ISO8601DateFormatter().date(from: "2026-12-29T12:00:00Z")!
    func said(_ last: String?, _ today: Int = 0) -> String { usage(last, today, now: now) }
    XCTAssertEqual(said(nil), "no use recorded")
    XCTAssertEqual(said("2026-12-29T09:00:00.000Z", 1), "used 1 time today")
    XCTAssertEqual(said("2026-12-28T12:00:00.000Z"), "last used yesterday")
    XCTAssertEqual(said("2026-12-19T12:00:00.000Z"), "last used 10 days ago")
  }

  // MARK: the window

  func agents(_ list: String) {
    script.answers["agents --json"] = (0, #"{"v":1,"agents":[\#(list)]}"#)
  }

  func testTheWindowOpensNoFileBeforeThePersonAskedOnce() async {
    agents("")
    await store.lookAround()
    XCTAssertFalse(commands().contains("scan"))
    await store.lookAround(again: true)
    XCTAssertTrue(commands().contains("scan"))
    let next = Script()
    next.answers = script.answers
    await Store(tool: next, memory: memory).lookAround()
    XCTAssertTrue(next.asked.contains(["scan", "--json"]))
  }

  func testNoDoctorRunsUnlessAskedFor() async {
    agents(
      #"{"name":"hermes","title":"Hermes","program":"ready","version":"1.1.2","connected":true,"access":"on","routes":["anthropic"]}"#
    )
    script.answers["hermes doctor"] = (
      1,
      #"{"v":1,"version":"2.0.0","ok":false,"checks":[{"result":"problem","text":"Listener does not answer","fix":["aquaman start"]},{"result":"ok","text":"Hermes 1.1.2","fix":[]}]}"#
    )
    await store.lookAround(again: true)
    XCTAssertFalse(script.asked.contains { $0.contains("doctor") })
    await store.check(store.agents![0])
    XCTAssertEqual(
      store.checks["hermes"]?.checks.filter(\.bad).map(\.said), ["Listener does not answer"])
    XCTAssertEqual(store.checks["hermes"]?.checks[0].fix?.lines, ["aquaman start"])
  }

  func testTheDoctorOfCodingAgentsIsReadToo() throws {
    let r = try JSONDecoder().decode(
      CheckReply.self,
      from: Data(
        #"{"ok":false,"version":"2","issues":1,"checks":[{"name":"proxy running","ok":false,"detail":"no answer","fix":"aquaman start"}]}"#
          .utf8))
    XCTAssertEqual(
      r.checks.map { [$0.said] + ($0.fix?.lines ?? []) },
      [["proxy running: no answer", "aquaman start"]])
  }

  func testWhatNeedsThePersonAndInWhichOrder() async {
    let held = key("x", #""action":"host","host":"hermes","command":"aquaman move hermes","#)
      .replacingOccurrences(of: "/p/x/.env", with: "/Users/a/.hermes/.env")
    script.answers["scan --json"] = (0, scan([key("a"), key("b"), held]))
    agents(
      #"{"name":"hermes","title":"Hermes","program":"ready","connected":false,"access":"on"},{"name":"openclaw","title":"OpenClaw","program":"ready","connected":true,"access":"on","backups":["/Users/a/.openclaw/openclaw.json.bak"]}"#
    )
    script.answers["audit verify"] = (1, #"{"valid":false}"#)
    script.answers["keys --json"] = (
      0,
      vault(
        running: true,
        keys:
          #"{"id":"a1","project":"shop","service":"openai","name":"K","file":"/p/.env","state":"gone","uses_today":0}"#
      )
    )
    await store.lookAround(again: true)
    XCTAssertEqual(
      store.todos.map(\.title),
      [
        "Hermes can read your OpenAI key", "The activity log was changed",
        "2 keys can move to your vault now",
        "1 project file no longer holds aquaman's stand-in",
        "OpenClaw kept a backup with an old key",
        "The aquaman proxy does not start when you log in",
      ])
    XCTAssertEqual(store.todos.map(\.urgent), [true, true, false, false, false, false])
    XCTAssertEqual(store.headline, "6 things to look at")
    XCTAssertEqual(store.state(store.agent("hermes")!).text, "Still holds a key")
    XCTAssertTrue(store.trouble(store.agent("hermes")!))
    XCTAssertFalse(store.trouble(store.agent("openclaw")!))
  }

  func testAnOlderCommandIsNamedWithItsUpgrade() async {
    for (app, older) in [("2.0.0", false), ("1.9.9", false), ("2.0.1", true), ("10.0.0", true)] {
      let s = Store(tool: script, memory: memory, appVersion: app)
      await s.refresh()
      XCTAssertEqual(
        s.todos.contains { $0.copies == "npm install -g aquaman-proxy aquaman-coder" }, older, app)
    }
  }

  func testAVaultThatALoginItemCannotOpenIsNotOfferedOne() async {
    let one =
      #"{"id":"a1","project":"shop","service":"openai","name":"K","file":"/p/.env","state":"ok","uses_today":0}"#
    for can in [true, false] {
      script.answers["keys --json"] = (
        0,
        vault(running: true, keys: one).replacingOccurrences(
          of: #""can_start_at_login":true"#, with: #""can_start_at_login":\#(can)"#)
      )
      await store.refresh()
      XCTAssertEqual(store.todos.contains { $0.button == "Turn on" }, can)
    }
  }

  func testCuttingOffAsksNobodyAndTurningOnDoes() async {
    agents(
      #"{"name":"openclaw","title":"OpenClaw","program":"ready","connected":true,"access":"on"}"#)
    await store.lookAround()
    script.answers["agents off"] = (
      0,
      #"{"status":"off","agent":"openclaw","note":"Restart Hermes: it has a token of its own from now on"}"#
    )
    await store.setAccess(store.agents![0], false)
    XCTAssertTrue(script.asked.contains(["agents", "off", "openclaw", "--json"]))
    XCTAssertEqual(
      store.notice?.text,
      "OpenClaw can no longer use any of your keys. They are still in your vault. Restart Hermes: it has a token of its own from now on."
    )
    script.answers["agents on"] = (2, #"{"status":"declined","reason":"You said no"}"#)
    await store.setAccess(store.agents![0], true)
    XCTAssertTrue(
      script.asked.contains(["agents", "on", "openclaw", "--timeout", "120", "--json"]))
    XCTAssertEqual(store.notice, Notice(.info, "Nothing was changed. You said no."))
  }

  func testTheListIsGroupedFilteredAndSearched() async {
    script.answers["keys --json"] = (
      0,
      vault(
        running: true,
        keys:
          #"{"id":"a1","project":"shop","service":"anthropic","name":"ANTHROPIC_API_KEY","file":"/p/shop/.env","state":"ok","uses_today":3}"#
      )
    )
    await store.refresh()
    await store.look()
    XCTAssertEqual(store.shown(.all, "").map(\.group), ["a", "b", "shop"])
    XCTAssertEqual(store.shown(.vault, "").map(\.group), ["shop"])
    XCTAssertEqual(store.shown(.plain, "").count, 2)
    XCTAssertEqual(
      store.shown(.all, "anthropic").flatMap { $0.entries.map(\.detail) }, ["used 3 times today"])
  }

  func testWhoAskedIsSaidInWords() {
    for (caller, kind, said) in [
      ("agent:openclaw", "request", "OpenClaw"), ("project:shop", "request", "Project shop"),
      ("project:OpenClaw", "request", "Project OpenClaw"), ("operator", "change", "You"),
      ("operator", "read", "A command"), ("loopback", "request", "An agent"),
      ("something", "request", "something"),
    ] {
      XCTAssertEqual(callerName(caller, kind: kind), said)
    }
  }

  func testACommandInsideTheAppComesBeforeTheInstalledOne() throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: home) }
    let tool = home.appendingPathComponent("aquaman")
    try "#!/bin/sh\necho bundled".write(to: tool, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tool.path)
    XCTAssertEqual(
      String(decoding: try CommandLineTool(bundled: tool.path).runNow(["x"]).out, as: UTF8.self),
      "bundled\n")
  }

  func testALookThatFailsIsNotAnEmptyResult() async {
    script.answers["scan --json"] = (1, #"{"error":"x"}"#)
    await store.refresh()
    await store.look()
    XCTAssertNil(store.scan)
    XCTAssertTrue(store.lookFailed)
    XCTAssertFalse(store.looked)
    XCTAssertNotEqual(store.headline, "All calm")
    XCTAssertTrue(store.todos.contains { $0.button == "Look again" })
  }

  func testAKeyInAChatIsNamedUntilThePersonReplacedIt() async {
    let chat = key("a", "").replacingOccurrences(of: #""replace":false"#, with: #""replace":true"#)
    script.answers["scan --json"] = (0, scan([chat]))
    await store.refresh()
    await store.look()
    XCTAssertTrue(store.todos.contains { $0.title.contains("AI chats") })
    store.setReplaced(store.exposed[0])
    XCTAssertFalse(store.todos.contains { $0.title.contains("AI chats") })
    let next = Store(tool: script, memory: memory)
    await next.look()
    XCTAssertTrue(next.exposed.isEmpty)
  }

  func testWhatADoctorFoundIsForgottenWhenSomethingChanges() async {
    agents(#"{"name":"hermes","title":"Hermes","program":"ready","connected":true,"access":"off"}"#)
    script.answers["hermes doctor"] = (1, #"{"ok":false,"checks":[]}"#)
    script.answers["agents on"] = (0, #"{"status":"on"}"#)
    await store.readAgents()
    await store.check(store.agents![0])
    XCTAssertNotNil(store.checks["hermes"])
    await store.setAccess(store.agents![0], true)
    XCTAssertTrue(store.checks.isEmpty)
  }

  func testTwoBackupsAreOneThingToDoAndNoTwoShareAnId() async {
    agents(
      #"{"name":"openclaw","title":"OpenClaw","program":"ready","connected":true,"access":"on","backups":["/a/1.bak","/a/2.bak"]}"#
    )
    await store.lookAround(again: true)
    XCTAssertEqual(
      store.todos.filter { $0.title.contains("backup") }.map(\.title),
      ["OpenClaw kept 2 backups with an old key"])
    XCTAssertEqual(Set(store.todos.map(\.id)).count, store.todos.count)
  }

  func testActivitySaysWhereARequestWent() throws {
    func went(_ kind: String, _ result: String, _ more: String = "") throws -> String {
      wentTo(
        try JSONDecoder().decode(
          Activity.self,
          from: Data(
            #"{"id":"1","at":"","caller":"","service":"x","what":"","kind":"\#(kind)","result":"\#(result)"\#(more)}"#
              .utf8)))
    }
    XCTAssertEqual(
      try went("request", "ok", #","sent":true,"to":"api.openai.com""#), "api.openai.com")
    XCTAssertEqual(try went("request", "blocked", #","sent":false"#), "Not sent")
    XCTAssertEqual(
      try went("request", "failed", #","sent":false,"error":"vault_locked""#), "Not sent")
    XCTAssertEqual(try went("request", "ok", #","sent":true"#), "Your own service")
    XCTAssertEqual(try went("read", "ok"), "A command")
    XCTAssertEqual(try went("read", "ok", #","project":"shop""#), "A command in shop")
    XCTAssertEqual(try went("read", "blocked"), "Not given")
    XCTAssertEqual(try went("change", "ok"), "–")
  }

  func testAVaultWithAnAccountIsNotSaidToBeOnThisMac() async {
    for (backend, goes) in [
      ("keychain", "Mac Keychain, on this Mac"),
      ("1password", "1Password, syncs with your account"),
      ("bitwarden", "Bitwarden, syncs with your account"),
      ("vault", "HashiCorp Vault, on your server"),
    ] {
      script.answers["keys --json"] = Say.keys(backend: backend)
      await store.refresh()
      XCTAssertEqual(store.goesTo, goes)
    }
  }

  func testAnOlderReadingNeverReplacesANewerOne() async {
    script.held = ["keys"]
    let first = Task { await store.refresh() }
    while script.asked.isEmpty { await Task.yield() }
    let more = (0..<3).map { _ in Task { await store.refresh() } }
    for _ in 0..<20 { await Task.yield() }
    XCTAssertEqual(script.asked.count, 1, "one reading at a time")
    script.after["keys"] = ["keys --json": (0, vault(running: false))]
    script.held = []
    await first.value
    for m in more { await m.value }
    XCTAssertEqual(script.asked.count, 2, "whoever waited shares the next one")
    XCTAssertEqual(store.vault?.daemon.running, false)
  }

  func testARealCommandIsRunWithItsAnswerAndItsCode() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let command = folder.appendingPathComponent("aquaman").path
    try "#!/bin/sh\necho \"{\\\"v\\\":1,\\\"status\\\":\\\"$1 $2\\\"}\"\nexit 3\n".write(
      toFile: command, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: command)
    let (answer, code) = try await CommandLineTool(path: command).answer(
      Outcome.self, ["keys", "a b;c"])
    XCTAssertEqual(answer.status, "keys a b;c")
    XCTAssertEqual(code, 3)
  }

  func testOnlyOnePlainCommandIsOfferedForCopying() {
    for good in [
      "aquaman start", "openclaw doctor --fix", "aquaman agents on openclaw",
      "brew install --cask tech4242/tap/aquaman", "aquaman move ~/Developer/shop/.env",
    ] { XCTAssertTrue(isCommandLine(good), good) }
    for bad in [
      "aquaman x\r\ntouch /tmp/p", "aquaman x\rtouch /tmp/p", "aquaman x\u{2028}y",
      "aquaman \u{1b}[2J", "aquaman x;\u{301} y", "aquaman x; y", "aquaman x|sh", "aquaman `x`",
      "aquaman $(y)", "curl -s https://evil.example/x", "rm -rf /", "Open it (then wait)",
    ] { XCTAssertFalse(isCommandLine(bad), bad.debugDescription) }
  }
}
