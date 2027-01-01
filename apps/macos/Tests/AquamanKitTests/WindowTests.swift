import SwiftUI
import XCTest

@testable import AquamanKit

/// A person's way through the window: every row presses the real buttons, with the commands' answers written here.
@MainActor final class WindowTests: XCTestCase {
  let script = Script()
  var memory: UserDefaults!
  var store: Store!
  var outer: Outer!
  var screen: Screen!

  override func setUp() async throws {
    memory = Memory()
    outer = Outer()
    script.answers = [
      "keys --json": Say.keys(), "start --json": (0, #"{"ok":true}"#),
      "agents --json": Say.agents(), "scan --json": Say.scan(),
      "audit tail": Say.log(), "audit verify": (0, #"{"valid":true}"#),
    ]
    store = Store(tool: script, memory: memory, appVersion: "2.0.0")
    store.openAtLogin = { Outside.openAtLogin($0) }
    screen = Screen(MainWindow(store: store))
  }
  override func tearDown() async throws {
    screen.close()
    XCTAssertEqual(script.strangers, [])
  }

  private func asked(_ start: String) -> [[String]] {
    script.asked.filter { $0.joined(separator: " ").hasPrefix(start) }
  }

  func testALongWaitSaysWhatMayHoldItUp() async throws {
    let usual = Patience.seconds
    Patience.seconds = 0.05
    defer { Patience.seconds = usual }
    let hint = "This takes longer than usual"
    screen.close()
    screen = Screen(MainWindow(store: store))
    script.held = ["agents"]
    let reading = Task { await store.lookAround() }
    try await screen.until("the hint") { screen.shows(hint) }
    script.held = []
    await reading.value
    try await screen.until("the hint to go") { !screen.shows(hint) }
  }

  func testTheSidebarSaysWhichVersionThisIs() async throws {
    await store.lookAround()
    try await screen.expect("Version 2.0.0")
  }

  // MARK: moving a key and back

  func testTheFirstLookThenAMoveThenBackIntoTheFile() async throws {
    let change =
      #""change":{"before":["OPENAI_API_KEY=(your key)"],"after":["OPENAI_API_KEY=aqm_pt_x","OPENAI_BASE_URL=http://127.0.0.1:1/openai"]},"#
    script.answers["keys --json"] = Say.keys(running: false)
    script.answers["scan --json"] = Say.scan(Say.found("shop", "move", change))
    script.answers["move"] = (
      0,
      #"{"status":"moved","results":[{"name":"OPENAI_API_KEY","file":"/p/shop/.env","status":"moved"}]}"#
    )
    script.after["move"] = [
      "scan --json": Say.scan(), "keys --json": Say.keys(Say.kept("a1", "shop")),
    ]
    script.answers["keys restore"] = (0, #"{"status":"restored"}"#)
    script.after["keys restore"] = [
      "keys --json": Say.keys(), "scan --json": Say.scan(Say.found("shop", "move", change)),
    ]
    await store.lookAround()
    try await screen.expect("Welcome to the reef", "Which keys are lying around?")
    XCTAssertEqual(asked("scan").count, 0)

    try await screen.press("Look for keys")
    try await screen.expect("1 key can move to your vault now", "shop. The apps need no change.")
    try await screen.press("Review")
    try await screen.press("OPENAI_API_KEY")
    try await screen.expect(
      "ends in wxyz", "Keychain, on this Mac", ".env, before and after",
      "OPENAI_API_KEY=(your key)", "OPENAI_BASE_URL=http://127.0.0.1:1/openai", "/p/shop/.env:4",
      "changed 3 days ago")
    XCTAssertEqual(asked("start").count, 0)
    try await screen.press("Move to your vault")
    try await screen.expect("1 key is in your vault.")
    XCTAssertEqual(
      asked("move"), [["move", "/p/shop/.env:OPENAI_API_KEY", "--timeout", "120", "--json"]])
    try await screen.press("Close")
    try await screen.gone("1 key is in your vault.")

    try await screen.press("In your vault")
    try await screen.press("OPENAI_API_KEY")
    try await screen.expect("/p/shop/.env holds a local token.")
    try await screen.press("Put it back into the file…")
    try await screen.expect("is back in /p/shop/.env as plain text")
    XCTAssertEqual(
      asked("keys restore"), [["keys", "restore", "a1", "--timeout", "120", "--json"]])
    try await screen.press("In plain text")
    try await screen.expect("Plain text")
  }

  func testAKeyOpenedRightAfterAMoveStaysOpen() async throws {
    script.answers["scan --json"] = Say.scan(Say.found("shop", "move"))
    script.answers["move"] = (0, #"{"status":"moved","results":[{"name":"K","status":"moved"}]}"#)
    script.after["move"] = [
      "scan --json": Say.scan(), "keys --json": Say.keys(Say.kept("a1", "shop")),
    ]
    script.held = ["move"]
    await store.lookAround(again: true)
    let found = store.scan!.keys[0]
    store.show(key: "f:\(found.ref)")
    let moving = Task { await store.move([found]) }
    try await screen.until("the question") { asked("move").count == 1 }
    // The move is done and said, and the list is being read again.
    script.held = ["keys"]
    try await screen.expect("1 key is in your vault.")
    store.selected = "v:a1"
    script.held = []
    await moving.value
    XCTAssertEqual(store.selected, "v:a1")
    try await screen.expect("/p/shop/.env holds a local token.")
  }

  func testNothingElseCanBePressedWhileAQuestionIsOpen() async throws {
    script.answers["scan --json"] = Say.scan(Say.found("a", "move"), Say.found("b", "move"))
    script.answers["move"] = (2, #"{"status":"declined","reason":"You said no"}"#)
    script.held = ["move"]
    await store.lookAround(again: true)
    store.show(key: "f:\(store.scan!.keys[0].ref)")
    try await screen.until("the key's own button") { screen.canPress("Move to your vault") }
    try await screen.press("Move 2 keys")
    try await screen.expect("Answer the question that just appeared…")
    XCTAssertFalse(screen.canPress("Move 2 keys"))
    XCTAssertFalse(screen.canPress("Move to your vault"))
    script.held = []
    try await screen.expect("Nothing was changed. You said no.")
    try await screen.until("the button again") { screen.canPress("Move 2 keys") }
  }

  func testReplacingEndingAndTakingAKeyOffTheList() async throws {
    script.answers["keys --json"] = Say.keys(Say.kept("a1", "shop"))
    script.answers["keys replace"] = (0, #"{"status":"replaced"}"#)
    script.answers["keys revoke"] = (0, #"{"status":"revoked"}"#)
    script.after["keys revoke"] = [
      "keys --json": Say.keys(Say.kept("a1", "shop", state: "ended")),
      "keys revoke": (0, #"{"status":"removed"}"#),
    ]
    script.answers["audit tail"] = Say.log(
      Say.entry(
        "1", "project:shop", "POST /v1/responses",
        extra: #""status":200,"sent":true,"to":"api.openai.com""#))
    await store.lookAround()
    store.show(key: "v:a1")
    try await screen.expect("Last requests", "POST /v1/responses", "Allowed")
    try await screen.press("Replace the key…")
    try await screen.expect("The new key is in use.")
    XCTAssertEqual(
      asked("keys replace"), [["keys", "replace", "a1", "--timeout", "120", "--json"]])

    try await screen.press("End access…")
    try await screen.expect("shop stops working with this key at once.")
    try await screen.press("Cancel")
    try await screen.gone("shop stops working with this key at once.")
    XCTAssertEqual(asked("keys revoke").count, 0)
    try await screen.press("End access…")
    try await screen.expect("shop stops working with this key at once.")
    try await screen.until("the button that ends it") { screen.has("End access") }
    try await screen.press("End access")
    try await screen.expect(
      "shop can no longer use this key. It is still in your vault",
      "You can put it back into /p/shop/.env")
    XCTAssertFalse(screen.has("Replace the key…"))
    script.after["keys revoke"] = ["keys --json": Say.keys()]
    try await screen.press("Take it off the list")
    try await screen.expect("OPENAI_API_KEY of shop is off the list.")
    XCTAssertEqual(asked("keys revoke").count, 2)
  }

  func testAKeyWhoseFileIsGoneOrWasChangedSaysWhatToDo() async throws {
    script.answers["keys --json"] = Say.keys(
      [Say.kept("g", "old", state: "gone"), Say.kept("c", "edited", state: "changed")].joined(
        separator: ","))
    await store.lookAround()
    try await screen.expect("2 project files no longer hold aquaman's stand-in")
    try await screen.press("Review")
    try await screen.expect("/p/old/.env is not there.")
    XCTAssertFalse(screen.has("Put it back into the file…"))
    store.show(key: "v:c")
    try await screen.expect("The file no longer holds the local token")
  }

  // MARK: keys that need more than a move

  func testAKeyInCodeIsForTheCodingAgent() async throws {
    script.answers["scan --json"] = Say.scan(
      Say.found("bot", "code", #""request":"Read the address from OPENAI_BASE_URL.","#))
    await store.lookAround(again: true)
    store.page = .keys
    try await screen.expect("Code needs a change")
    try await screen.press("OPENAI_API_KEY")
    try await screen.press("Copy for your agent")
    try await screen.expect("Copied")
    XCTAssertEqual(outer.copied, ["Read the address from OPENAI_BASE_URL."])
    try await screen.press("Show in Finder")
    XCTAssertEqual(outer.revealed, [["/p/bot/.env"]])
  }

  func testAKeyInAChatIsReplacedByThePerson() async throws {
    let places = (0..<10).map { Say.place("c\($0)", where: "chat", days: 0) }.joined(separator: ",")
    script.answers["scan --json"] = Say.scan(
      Say.found("x", nil, replace: true, places: places),
      Say.found(
        "y", "stays", #""why":"Its app was not found.","#, replace: true,
        places: Say.place("y") + "," + Say.place("z", where: "chat")),
      Say.found(
        "w", "move", replace: true,
        places: Say.place("w") + "," + Say.place("z", where: "chat", days: 1)))
    await store.lookAround(again: true)
    try await screen.expect("3 keys are in your AI chats")
    store.show(key: "f:\(store.scan!.keys[0].ref)")
    try await screen.expect(
      "You wrote this key into a chat", "Found in 10 places", "and 2 more",
      "AI chat · changed today")
    try await screen.press("I have replaced it")
    try await screen.expect("You said that you replaced it.")
    store.show(key: "f:\(store.scan!.keys[1].ref)")
    try await screen.expect(
      "Its app was not found.",
      "It is also in 1 AI chat. Make a new key at OpenAI, put it where this one is used")
    store.show(key: "f:\(store.scan!.keys[2].ref)")
    try await screen.expect("Once it is moved, make a new key at OpenAI", "changed 1 day ago")
    XCTAssertEqual(store.exposed.count, 2)
  }

  func testAnAgentsKeyIsMovedByItsOwnProgram() async throws {
    let host = Say.found("h", "host", #""host":"hermes","profile":"work","#)
    let other = Say.found(
      "c", "host",
      #""host":"cursor","why":"Cursor keeps it.","command":"aquaman request aquaman://openai/api_key","#
    )
    script.answers["scan --json"] = Say.scan(host, other)
    script.answers["agents --json"] = Say.agents(
      Say.agent("hermes", "Hermes", #""connected":true,"access":"on""#))
    script.answers["move hermes"] = (
      0,
      #"{"status":"moved","copies":["/h/.env.bak"],"plugin_install":"hermes plugins install aquaman --enable"}"#
    )
    script.after["move hermes"] = [
      "scan --json": Say.scan(other),
      "keys --json": Say.keys(
        agents:
          #"{"host":"hermes","profile":"work","service":"openai","name":"OPENAI_API_KEY","uses_today":0}"#
      ),
    ]
    await store.lookAround(again: true)
    try await screen.press("Hermes")
    try await screen.expect(
      "Still holds a key", "It can read a key in its own settings.",
      "Keys it can read in its own settings")
    try await screen.press("OPENAI_API_KEY")
    try await screen.press("Move to your vault")
    try await screen.expect(
      "Hermes's keys are in your vault. Restart Hermes",
      "delete its backup, which still holds the old key: /h/.env.bak",
      "hermes plugins install aquaman --enable")
    XCTAssertEqual(
      asked("move"), [["move", "hermes", "--profile", "work", "--timeout", "120", "--json"]])
    try await screen.press("Copy")
    XCTAssertEqual(outer.copied, ["hermes plugins install aquaman --enable"])

    try await screen.until("the end of the move") {
      store.busy == nil && !store.scanning && store.scan?.keys.count == 1
    }
    store.selected = store.entries.first { $0.id.hasPrefix("a:") }?.id
    try await screen.expect("The key is in your vault. Hermes (work) sends its requests to aquaman")
    try await screen.press("Open Hermes (work)")
    XCTAssertEqual(store.page, .agent("hermes"))
    store.show(key: "f:\(store.scan!.keys[0].ref)")
    try await screen.expect("Cursor keeps it.")
    try await screen.press("Copy the command")
    XCTAssertEqual(outer.copied.last, "aquaman request aquaman://openai/api_key")
  }

  func testAnAgentsKeyIsMovedFromTheOverview() async throws {
    script.answers["scan --json"] = Say.scan(Say.found("c", "host", #""host":"openclaw","#))
    script.answers["move openclaw"] = (
      1, #"{"status":"partly","error":"OpenClaw refused the change","fix":"openclaw doctor"}"#
    )
    await store.lookAround(again: true)
    try await screen.expect("OpenClaw can read your OpenAI key")
    try await screen.press("Move it")
    try await screen.expect("OpenClaw refused the change", "openclaw doctor")
    XCTAssertEqual(asked("move"), [["move", "openclaw", "--timeout", "120", "--json"]])
    script.answers["scan --json"] = Say.scan(
      Say.found("c", "host", #""host":"cursor","why":"Cursor keeps it.","#))
    await store.look()
    store.page = .overview
    try await screen.press("Review")
    try await screen.expect("Cursor keeps it.")
  }

  // MARK: the list

  func testTheNumbersOnTopLeadToWhatTheyCount() async throws {
    let now = Date().ISO8601Format(.init(includingFractionalSeconds: true))
    let old = "2026-01-02T10:00:00.000Z"
    func today(_ id: String, result: String = "ok", kind: String = "request") -> String {
      Say.entry(id, "agent:openclaw", "POST /v1", result: result, kind: kind)
        .replacingOccurrences(of: old, with: now)
    }
    script.answers["keys --json"] = Say.keys(Say.kept("a1", "shop"))
    script.answers["scan --json"] = Say.scan(Say.found("shop", "move"))
    script.answers["audit tail"] = Say.log(
      today("1"), today("2", kind: "read"), today("3", result: "blocked"),
      today("4", kind: "change"), Say.entry("5", "agent:openclaw", "POST /v1"))
    try await screen.expect("Let's see where your keys are.")
    XCTAssertTrue(screen.canPress("Not counted yet: keys in plain text"))
    await store.lookAround(again: true)
    try await screen.press("1 key in your vault")
    XCTAssertEqual([store.page == .keys, store.filter == .vault], [true, true])
    store.page = .overview
    try await screen.press("1 key in plain text")
    XCTAssertEqual([store.page == .keys, store.filter == .plain], [true, true])
    store.page = .overview
    try await screen.press("2 uses today")
    XCTAssertEqual(store.page, .activity)

    let many = (0..<Store.logLines).map { today("\($0)") }.joined(separator: ",")
    script.answers["audit tail"] = (0, #"{"entries":[\#(many)]}"#)
    await store.readActivity()
    XCTAssertEqual(store.usesToday, "1000+", "the log goes back further than was read")
  }
  func testTheListIsSearchedAndSaysWhyItIsEmpty() async throws {
    store.page = .keys
    try await screen.expect("Nobody has looked for keys yet.")
    script.answers["scan --json"] = (1, "")
    try await screen.press("Look for keys")
    try await screen.expect("The last look did not finish.")
    script.answers["scan --json"] = Say.scan()
    try await screen.press("Look for keys")
    try await screen.expect("No keys were found.")
    try await screen.press("In plain text")
    try await screen.expect("No keys in plain text.")
    try await screen.press("In your vault")
    try await screen.expect("Nothing is in your vault yet.")
    try await screen.press("All")
    script.answers["scan --json"] = Say.scan(Say.found("shop", "move"), Say.found("blog", "move"))
    await store.look()
    try await screen.expect("/p/shop/.env", "/p/blog/.env")
    screen.type("blog")
    try await screen.gone("/p/shop/.env")
    screen.type("nothing like it")
    try await screen.expect("No key has that name.")
  }

  func testAnotherLookIsShownWhileItRuns() async throws {
    script.held = ["scan"]
    try await screen.press("Check again")
    try await screen.expect("Looking…", "Reading files on this Mac…")
    XCTAssertFalse(screen.canPress("Check again"))
    try await screen.press("Keys")
    try await screen.expect("Looking…")
    script.held = []
    try await screen.expect("No keys were found.")
  }

  // MARK: activity

  func testActivityIsReadByWhoAskedAndWhatWasBlocked() async throws {
    try await screen.press("Activity")
    try await screen.expect("One moment…")
    script.answers["audit tail"] = (1, "")
    await store.readActivity()
    try await screen.expect("The activity log could not be read.")
    script.answers["audit tail"] = Say.log()
    script.answers["agents --json"] = Say.agents(
      Say.agent("openclaw", "OpenClaw", #""connected":true,"access":"on""#))
    await store.lookAround()
    try await screen.expect("Nothing has used your keys yet.")
    script.answers["audit tail"] = Say.log(
      Say.entry(
        "1", "project:shop", "POST /v1/shop",
        extra: #""status":200,"sent":true,"to":"api.openai.com""#),
      Say.entry(
        "2", "agent:openclaw", "POST /v1/claw", result: "failed",
        extra: #""status":429,"sent":true"#),
      Say.entry(
        "3", "loopback", "DELETE /v1/files", result: "blocked",
        extra: #""error":"denied by a rule","sent":false"#),
      Say.entry("4", "route", "GET /v1/lost", result: "failed", extra: #""sent":true"#),
      Say.entry("5", "route", "GET /v1/open", result: "unknown", extra: #""sent":true"#),
      Say.entry("6", "operator", "key moved", kind: "change"),
      Say.entry(
        "7", "operator", "api_key, app_key", kind: "read",
        extra: #""agent":"claude-code","project":"shop","keys":["api_key","app_key"]"#),
      Say.entry("8", "operator", "token", result: "blocked", kind: "read"))
    await store.readActivity()
    try await screen.expect(
      "POST /v1/shop", "api.openai.com", "Project shop", "Failed, 429", "Your own service",
      "Blocked", "Not sent", "No answer yet", "You", "Done", "Claude Code", "A command in shop",
      "A command", "Not given")
    XCTAssertEqual(
      ActivityPage.filters(store.activity!),
      ["All", "Claude Code", "OpenClaw", "Projects", "Blocked"])
    try await screen.press("Claude Code")
    try await screen.gone("POST /v1/claw")
    try await screen.expect("api_key, app_key")
    try await screen.press("Projects")
    try await screen.gone("POST /v1/claw")
    try await screen.expect("POST /v1/shop")
    try await screen.press("Blocked")
    try await screen.expect("DELETE /v1/files")
    try await screen.gone("POST /v1/shop")
    // The word is on the filter too: once there, and once as the result of each line.
    XCTAssertEqual(screen.text.components(separatedBy: "\n").filter { $0 == "Blocked" }.count, 3)
    XCTAssertFalse(screen.shows("Allowed"))
    // A filter that nothing is left for falls back to everything.
    script.answers["audit tail"] = Say.log(Say.entry("9", "route", "GET /v1/last"))
    await store.readActivity()
    try await screen.expect("GET /v1/last")
    try await screen.gone("DELETE /v1/files")
    XCTAssertFalse(screen.canPress("Projects"))
  }

  // MARK: agents

  func testCheckingAnAgentAndCuttingItOff() async throws {
    let on = #""connected":true,"routes":["anthropic"]"#
    script.answers["agents --json"] = Say.agents(
      Say.agent("openclaw", "OpenClaw", on + #","access":"on""#))
    script.answers["openclaw doctor"] = (
      1,
      #"{"ok":false,"checks":[{"result":"ok","text":"The proxy answers"},{"result":"note","text":"Nothing else"},{"result":"problem","text":"The plugin is missing","fix":["aquaman openclaw setup","Then restart it; or not"]}]}"#
    )
    script.answers["audit tail"] = Say.log(Say.entry("1", "agent:openclaw", "POST /v1/messages"))
    script.answers["agents off openclaw"] = (0, #"{"status":"off","note":"One request was ended"}"#)
    script.after["agents off"] = [
      "agents --json": Say.agents(Say.agent("openclaw", "OpenClaw", on + #","access":"off""#))
    ]
    script.answers["agents on openclaw"] = (0, #"{"status":"on"}"#)
    script.after["agents on"] = [
      "agents --json": Say.agents(Say.agent("openclaw", "OpenClaw", on + #","access":"on""#))
    ]
    await store.lookAround()
    try await screen.press("OpenClaw")
    try await screen.expect(
      "Connected", "It holds a local token", "Requests go through aquaman", "Recent activity",
      "POST /v1/messages")

    try await screen.press("Check connection")
    try await screen.expect("Connection checked", "The plugin is missing", "Needs a look")
    XCTAssertFalse(screen.shows("The proxy answers"))
    try await screen.press("Show all 3 checks")
    try await screen.expect("The proxy answers", "Nothing else")
    try await screen.press("Show less")
    try await screen.gone("The proxy answers")
    try await screen.press("Copy")
    XCTAssertEqual(outer.copied, ["aquaman openclaw setup"])

    XCTAssertTrue(screen.isOn("May use your keys"))
    try await screen.press("May use your keys")
    try await screen.expect(
      "OpenClaw can no longer use any of your keys. They are still in your vault. One request was ended.",
      "Access ended", "aquaman refuses its requests.", "What it can use once you turn it on")
    XCTAssertEqual(asked("agents off"), [["agents", "off", "openclaw", "--json"]])
    try await screen.press("May use your keys")
    try await screen.expect("OpenClaw can use your keys again.", "Connected")
    XCTAssertEqual(
      asked("agents on"), [["agents", "on", "openclaw", "--timeout", "120", "--json"]])
  }

  func testEachAgentSaysHowItIsConnected() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent("openclaw", "OpenClaw", #""connected":false"#),
      Say.agent(
        "hermes", "Hermes", #""problem":{"text":"Hermes did not answer","fix":"hermes doctor"}"#),
      Say.agent(
        "claude-code", "Claude Code",
        #""connected":true,"projects":[{"project":"shop","name":"GITHUB_TOKEN","service":"github","key":"token","routed":true}]"#
      ), Say.agent("codex", "Codex", #""connected":false"#))
    await store.lookAround()
    try await screen.press("OpenClaw")
    try await screen.expect(
      "Not connected", "aquaman gives it nothing yet.",
      "You see what will change before anything is changed.",
      "Whether OpenClaw may use your keys could not be read.",
      "No request under its own name yet.", "What connecting does", "aquaman adds the key.")
    try await screen.press("Hermes")
    try await screen.expect(
      "Its settings could not be read.", "Hermes did not answer", "hermes doctor")
    try await screen.press("Claude Code")
    try await screen.expect(
      "one command at a time", "GITHUB_TOKEN", "GitHub · shop · the app gets a local token")
    try await screen.press("Codex")
    try await screen.until("its Connect button") { screen.canPress("Connect…") }
    script.answers["agents --json"] = Say.agents()
    await store.readAgents()
    try await screen.expect("aquaman does not know this agent any more.")
  }

  func testAConnectedAgentWithoutProjectsNamesTheNextStep() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent("claude-code", "Claude Code", #""connected":true,"projects":[]"#))
    await store.lookAround()
    try await screen.press("Claude Code")
    try await screen.expect(
      "Open one of your projects in Claude Code and tell it this.",
      "Set this project up with aquaman")
    try await screen.press("Copy")
    XCTAssertEqual(outer.copied, ["Set this project up with aquaman"])
  }

  func testEachKeyOfAProjectSaysWhetherItWouldBeHandedOut() async throws {
    let key = { (name: String, state: String) in
      #"{"project":"shop","name":"\#(name)","service":"github","key":"\#(name)","routed":false\#(state)}"#
    }
    let projects = [
      key("A", #","state":"ready""#), key("B", #","state":"needs_approval""#),
      key("C", #","state":"missing""#), key("D", ""),
    ].joined(separator: ",")
    script.answers["agents --json"] = Say.agents(
      Say.agent("codex", "Codex", #""connected":true,"projects":[\#(projects)]"#))
    await store.lookAround()
    try await screen.press("Codex")
    try await screen.expect(
      "GitHub · shop · not approved yet", "GitHub · shop · not in your vault yet")
  }

  func testAnAgentIsCheckedByItself() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent(
        "codex", "Codex",
        #""connected":true,"problem":{"text":"Codex does not run aquaman's hook until you trust it"}"#
      ))
    script.answers["coder doctor"] = (0, #"{"ok":true,"issues":0,"checks":[]}"#)
    await store.lookAround()
    try await screen.press("Codex")
    try await screen.expect("Needs a look", "until you trust it")
    try await screen.press("Check connection")
    try await screen.expect("Connection checked")
    XCTAssertEqual(asked("coder doctor"), [["coder", "doctor", "--agent", "codex", "--json"]])
  }

  func testAnAgentThatDidNotAnswerIsNotCalledConnected() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent("hermes", "Hermes", #""connected":null"#))
    await store.lookAround()
    try await screen.press("Hermes")
    try await screen.expect("Did not answer")
    XCTAssertFalse(screen.shows("Connected"))
  }

  func testAnAgentHostIsNotConnectedWhileAquamanCannotStart() async throws {
    script.answers["keys --json"] = Say.keys(running: false)
    script.answers["agents --json"] = Say.agents(
      Say.agent("openclaw", "OpenClaw", #""connected":false,"access":"on""#))
    script.answers["agents connect openclaw --preview"] = (0, Self.plan)
    await store.lookAround()
    script.answers["start --json"] = (1, #"{"status":"failed","error":"It did not start"}"#)
    try await screen.press("OpenClaw")
    try await screen.press("Connect…")
    try await screen.expect("It did not start")
    XCTAssertEqual(asked("agents connect openclaw --accept").count, 0)
  }

  func testEverySupportedAgentIsListedWithWhatIsMissing() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent(
        "hermes", "Hermes",
        #""program":"does_not_start","connected":null,"access":"on","problem":{"text":"Hermes is installed and does not start. This command shows why:","fix":"hermes --version"}"#
      ),
      Say.agent("codex", "Codex", #""program":"missing","connected":false"#),
      Say.agent("grok-build", "Grok Build", #""connected":false"#))
    await store.lookAround()
    try await screen.expect("Not connected", "Not installed", "Does not start")
    // It is no worry of aquaman's, so it does not ask for the person.
    XCTAssertEqual(store.todos.map(\.title), [])
    XCTAssertFalse(screen.shows("Connect Codex"))

    try await screen.press("Codex")
    try await screen.expect("Codex was not found on this Mac.", "What connecting does")
    XCTAssertFalse(screen.shows("Check connection"))
    XCTAssertFalse(screen.shows("Connect…"))
    try await screen.press("Get Codex")
    XCTAssertEqual(outer.opened, ["https://openai.com/codex/"])

    try await screen.press("Hermes")
    try await screen.expect("Hermes is installed and does not start. This command shows why:")
    XCTAssertFalse(screen.shows("Check connection"))
    try await screen.press("Copy")
    XCTAssertEqual(outer.copied, ["hermes --version"])

    try await screen.press("Grok Build")
    try await screen.expect("Check connection", "Connect…")
  }

  func testFeedbackOpensGitHubWithTheVersionsAndNothingElse() async throws {
    await store.lookAround()
    try await screen.press("Feedback")
    try await screen.press("Report it")
    try await screen.press("Report it privately")
    try await screen.press("Star on GitHub")
    let at = URLComponents(string: outer.opened[0])!
    XCTAssertEqual(at.path, "/tech4242/aquaman/issues/new")
    XCTAssertEqual(at.queryItems?.map(\.name), ["body"])
    let body = at.queryItems![0].value!.trimmingCharacters(in: .newlines)
    XCTAssertNotNil(
      body.range(
        of: #"^app 2\.0\.0, aquaman [\d.]+, macOS \d+\.\d+$"#, options: .regularExpression), body)
    XCTAssertEqual(
      Array(outer.opened.dropFirst()),
      [
        "https://github.com/tech4242/aquaman/security/advisories/new",
        "https://github.com/tech4242/aquaman",
      ])
  }

  func testAgentsThatCannotBeReadAreSaidToBe() async throws {
    script.answers["agents --json"] = (1, "nonsense")
    await store.readAgents()
    XCTAssertNotNil(store.notice)
  }

  // MARK: what aquaman wrote

  func testWhatWasWrittenIsShownFileByFileAndCanBeTakenOut() async throws {
    let wrote =
      #""connected":true,"wrote":[{"file":"/p/.grok/hooks/aquaman.json","lines":["hooks › PreToolUse: aquaman-coder hook --host grok-build"]},{"file":"/p/.cursor/hooks.json","lines":["hooks › preToolUse: aquaman-coder hook --host grok-build"]}]"#
    script.answers["agents --json"] = Say.agents(Say.agent("grok-build", "Grok Build", wrote))
    script.answers["agents disconnect"] = (1, #"{"status":"failed","error":"It did not work"}"#)
    await store.lookAround()
    try await screen.press("Grok Build")
    try await screen.expect(
      "What aquaman wrote for it", "/p/.grok/hooks/aquaman.json",
      "/p/.cursor/hooks.json", "hooks › PreToolUse: aquaman-coder hook --host grok-build",
      "The rest is yours.")
    XCTAssertFalse(screen.shows("use the switch above"))
    try await screen.press("Show in Finder")
    XCTAssertEqual(outer.revealed, [["/p/.grok/hooks/aquaman.json"]])

    try await screen.press("Take it out")
    try await screen.expect("It did not work", "What aquaman wrote for it")
    script.answers["agents disconnect"] = (
      0, #"{"status":"disconnected","agent":"grok-build","note":"Start Grok Build again"}"#
    )
    script.after["agents disconnect"] = [
      "agents --json": Say.agents(
        Say.agent("grok-build", "Grok Build", #""connected":false,"wrote":[]"#))
    ]
    try await screen.press("Take it out")
    try await screen.expect("Grok Build is no longer connected. Start Grok Build again.")
    try await screen.gone("What aquaman wrote for it")
    XCTAssertEqual(
      asked("agents disconnect").last, ["agents", "disconnect", "grok-build", "--json"])
  }

  func testAnAgentWithASwitchIsNotOfferedTheOtherWayBack() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent(
        "openclaw", "OpenClaw",
        #""connected":true,"access":"on","wrote":[{"file":"/p/openclaw.json","lines":["plugins › entries › aquaman-plugin: switched on"]}]"#
      ))
    await store.lookAround()
    try await screen.press("OpenClaw")
    try await screen.expect("plugins › entries › aquaman-plugin", "use the switch above")
    XCTAssertFalse(screen.has("Take it out"))
  }

  // MARK: connecting an agent

  private static let plan =
    #"{"status":"preview","agent":"openclaw","changes":["OpenClaw installs aquaman's plugin"],"left":[],"plugin_may":["add one tool"],"after":["Restart it"]}"#

  func testConnectingShowsWhatChangesAndGivesTheConsentOnlyAfterAYes() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent("openclaw", "OpenClaw", #""connected":false,"access":"on""#))
    script.answers["agents connect"] = (
      0, #"{"status":"connected","agent":"openclaw","note":"Restart the OpenClaw gateway"}"#
    )
    script.answers["agents connect openclaw --preview"] = (0, Self.plan)
    script.after["agents connect openclaw --accept"] = [
      "agents --json": Say.agents(
        Say.agent(
          "openclaw", "OpenClaw", #""connected":true,"access":"on","routes":["anthropic"]"#))
    ]
    await store.lookAround()
    try await screen.expect("What is connected", "Not connected")
    try await screen.press("Connect OpenClaw")
    try await screen.expect(
      "What will change", "OpenClaw installs aquaman's plugin.",
      "OpenClaw wants your consent to what aquaman's plugin may do", "Add one tool.",
      "Restart it.")
    XCTAssertFalse(screen.shows("What stays as it is"))
    try await screen.press("Not now")
    try await screen.gone("What will change")
    XCTAssertEqual(
      asked("agents connect"), [["agents", "connect", "openclaw", "--preview", "--json"]])

    try await screen.press("Connect…")
    try await screen.press("Agree and connect")
    try await screen.expect(
      "OpenClaw is connected. Restart the OpenClaw gateway.", "Requests go through aquaman")
    XCTAssertEqual(
      asked("agents connect").last,
      ["agents", "connect", "openclaw", "--accept-capabilities", "--json"])
    try await screen.gone("What will change")
    XCTAssertFalse(screen.has("Connect…"))
  }

  func testAPlanWithoutAConsentSendsNoneAndAFailureKeepsThePlan() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent("codex", "Codex", #""connected":false"#))
    script.answers["agents connect codex --preview"] = (
      0, #"{"status":"preview","agent":"codex","changes":["A hook"],"left":["No project"]}"#
    )
    script.answers["agents connect"] = (
      1, #"{"status":"failed","error":"The hook was not installed"}"#
    )
    await store.lookAround()
    try await screen.press("Codex")
    try await screen.press("Connect…")
    try await screen.expect("A hook.", "What stays as it is", "No project.")
    // A coding agent's plan needs no vault, so aquaman is not started for it.
    XCTAssertEqual(asked("start").count, 0)
    try await screen.press("Connect")
    try await screen.expect("The hook was not installed", "A hook.")
    XCTAssertEqual(
      asked("agents connect").last, ["agents", "connect", "codex", "--json"])
    // Anything but the word for it is not taken for connected.
    script.answers["agents connect"] = (0, #"{"status":"preview","agent":"codex"}"#)
    try await screen.press("Connect")
    try await screen.expect("does not understand")
    try await screen.press("Overview")
    try await screen.press("Codex")
    try await screen.gone("A hook.")
  }

  func testAnAgentThatCannotBeConnectedSaysWhyAndOneWithAKeyOfItsOwnMovesItFirst() async throws {
    script.answers["agents --json"] = Say.agents(
      Say.agent("hermes", "Hermes", #""connected":false,"access":"on""#),
      Say.agent("openclaw", "OpenClaw", #""connected":false,"access":"off""#))
    script.answers["agents connect hermes --preview"] = (
      1,
      #"{"status":"failed","error":"Your vault holds no key yet","fix":"Run: aquaman credentials add anthropic api_key"}"#
    )
    await store.lookAround()
    XCTAssertFalse(screen.has("Connect OpenClaw"))
    try await screen.press("Connect Hermes")
    try await screen.expect("Your vault holds no key yet")
    XCTAssertFalse(screen.shows("What will change"))
    try await screen.press("Copy")
    XCTAssertEqual(outer.copied, ["aquaman credentials add anthropic api_key"])
    // A plan for another agent than the one asked about is not shown.
    script.answers["agents connect hermes --preview"] = (0, Self.plan)
    try await screen.press("Connect…")
    try await screen.expect("does not understand")
    script.answers["scan --json"] = Say.scan(
      Say.found("h", "host", #""host":"hermes","#))
    await store.look()
    try await screen.gone("You see what will change")
    XCTAssertFalse(screen.has("Connect…"))
  }

  // MARK: the vault

  private static let held =
    #"{"backend":"keychain","held":[{"service":"anthropic","key":"api_key","linked":false,"vault":"keychain","shared":true,"projects":["shop"],"last_used":"2026-01-02T10:00:00.000Z","uses_today":2},{"service":"github","key":"token","linked":true,"vault":"keychain","shared":true,"projects":[],"uses_today":0}]}"#

  func testTheVaultPageShowsNamesAndWhatTheyAreFor() async throws {
    script.answers["vault --json"] = (0, Self.held)
    script.answers["agents --json"] = Say.agents(
      Say.agent("openclaw", "OpenClaw", #""connected":true,"access":"on","routes":["anthropic"]"#)
    )
    await store.lookAround()
    XCTAssertEqual(asked("vault").count, 0)
    try await screen.press("Mac Keychain")
    try await screen.expect(
      "Open", "On this Mac", "Anthropic · api_key",
      "For shop, OpenClaw", "used 2 times today", "GitHub · token",
      "For no project or agent yet · your own item, aquaman only reads it")
    script.answers["vault --json"] = (0, #"{"backend":"keychain","held":[]}"#)
    try await screen.press("Read again")
    try await screen.expect("No key yet.")
  }

  func testAVaultThatAsksThePersonIsReadOnlyWhenTheyWantIt() async throws {
    script.answers["keys --json"] = Say.keys(backend: "1password", asks: true)
    script.answers["vault --json"] = (
      1, #"{"backend":"1password","held":[],"error":"The prompt was dismissed","fix":"Approve it"}"#
    )
    await store.lookAround()
    try await screen.press("1Password")
    try await screen.expect("1Password may ask you before it is read.")
    XCTAssertEqual(asked("vault").count, 0)
    try await screen.press("Show what it holds")
    try await screen.expect("The prompt was dismissed", "Approve it")
    XCTAssertFalse(screen.shows("No key yet."))
    script.answers["vault --json"] = (
      0, Self.held.replacingOccurrences(of: "keychain", with: "1password")
    )
    try await screen.press("Show what it holds")
    try await screen.expect("Anthropic · api_key")
  }

  func testAVaultThatIsOffOrLockedSaysSo() async throws {
    script.answers["keys --json"] = Say.keys(running: false)
    script.after["start"] = [
      "keys --json": Say.keys(
        asks: true, more: #""error":"The vault is locked","fix":"Run: aquaman unlock","#)
    ]
    await store.lookAround()
    try await screen.press("Mac Keychain")
    try await screen.expect("Opens with the proxy", "The aquaman proxy has to run to read it.")
    try await screen.press("Start the aquaman proxy")
    try await screen.expect("Needs a look", "The vault is locked", "aquaman unlock")
    XCTAssertEqual(asked("vault").count, 0)
  }

  /// 1Password is the main one, Bitwarden may be in use, the Keychain and Keeper are not.
  private func several(added: Bool = true, fresh: String = "1password") -> (Int32, String) {
    Say.keys(
      backend: "1password", asks: true,
      vaults: [
        Say.vault("1password", main: true, fresh: fresh == "1password"),
        Say.vault("bitwarden", added: added, fresh: fresh == "bitwarden"),
        Say.vault("keychain"), Say.vault("keeper", needs: "Keeper's command line tool"),
      ].joined(separator: ","))
  }
  private static let two =
    #"{"held":[{"service":"anthropic","key":"api_key","linked":false,"vault":"1password","shared":false,"projects":["shop"],"uses_today":0},{"service":"github","key":"token","linked":false,"vault":"bitwarden","shared":false,"projects":["blog"],"uses_today":0}]}"#

  func testAVaultIsAddedFromTheSidebarAndTakesNewKeys() async throws {
    script.answers["keys --json"] = several(added: false)
    script.answers["vault add bitwarden --timeout 120 --json"] = (
      0, #"{"status":"added","vault":"bitwarden","found":1,"left":2}"#
    )
    script.after["vault"] = ["keys --json": several()]
    script.answers["vault use bitwarden --timeout 120 --json"] = (
      0, #"{"status":"used","vault":"bitwarden"}"#
    )
    await store.lookAround()
    XCTAssertTrue(screen.has("1Password"))
    XCTAssertFalse(screen.has("Bitwarden"), "only vaults in use are listed")
    XCTAssertTrue(screen.canPress("Add a vault"))
    store.page = .vault("bitwarden")
    try await screen.expect("Add Bitwarden?", "aquaman uses only the keys it stored there itself.")
    try await screen.press("Add Bitwarden")
    try await screen.expect(
      "Bitwarden is added. 1 key that aquaman stored there before can be used again. 2 keys there cannot be used"
    )
    try await screen.expect("In use", "New keys go to 1Password")
    script.after["vault"] = ["keys --json": several(fresh: "bitwarden")]
    try await screen.press("Use for new keys")
    try await screen.expect("Keys you move from now on go to Bitwarden.", "New keys go here")
    XCTAssertEqual(store.goesTo, "Bitwarden, syncs with your account")
    store.page = .overview
    try await screen.expect("New keys go to", "Keys in 2 vaults")
  }

  func testEachVaultShowsItsOwnKeysAndCanBeTakenOff() async throws {
    script.answers["keys --json"] = several()
    script.answers["vault --json"] = (0, Self.two)
    script.answers["vault remove bitwarden --json"] = (
      0, #"{"status":"removed","vault":"bitwarden","keys":1}"#
    )
    await store.lookAround()
    try await screen.press("Bitwarden")
    try await screen.expect("1Password may ask you before it is read.")
    try await screen.press("Show what it holds")
    try await screen.expect("GitHub · token")
    XCTAssertFalse(screen.shows("Anthropic · api_key"))
    XCTAssertTrue(screen.canPress("Remove…"))
    try await screen.press("1Password")
    try await screen.expect("Anthropic · api_key")
    XCTAssertFalse(screen.has("Remove…"), "the main vault stays")
    script.after["vault"] = ["keys --json": several(added: false)]
    await store.remove(store.vault(named: "bitwarden")!)
    try await screen.expect("Bitwarden is no longer used. What is in it stays in it")
    XCTAssertFalse(screen.has("Bitwarden"))
  }

  // MARK: places inside a vault

  private static func onePassword(_ folder: String) -> (Int32, String) {
    Say.keys(
      backend: "1password", asks: true,
      vaults: Say.vault("1password", main: true, fresh: true, folder: folder) + ","
        + Say.vault("keychain", added: true))
  }
  private static let held2 =
    #"{"held":[{"service":"anthropic","key":"api_key","linked":false,"vault":"1password","folder":"aquaman","shared":false,"projects":["shop"],"uses_today":0},{"service":"github","key":"token","linked":false,"vault":"1password","folder":"Work","folder_id":"w1","shared":false,"projects":[],"uses_today":0},{"service":"npm","key":"token","linked":true,"vault":"1password","shared":false,"projects":[],"uses_today":0}]}"#
  private static let places =
    #"{"vault":"1password","word":"vault","can_make":true,"folders":[{"id":"h0","name":"aquaman","now":true,"keys":1},{"id":"w1","name":"Work","now":false},{"id":"w2","name":"Work","now":false}]}"#

  func testTheVaultPageGroupsKeysByTheirPlaceAndSaysWhereNewOnesGo() async throws {
    script.answers["keys --json"] = Self.onePassword("Work")
    script.answers["vault --json"] = (0, Self.held2)
    await store.lookAround()
    store.page = .vault("1password")
    try await screen.expect("New keys go to “Work”", "A vault in your 1Password")
    try await screen.press("Show what it holds")
    try await screen.expect("aquaman", "New keys", "Your own items")
    XCTAssertTrue(screen.canPress("Move GitHub · token"))
    XCTAssertFalse(screen.has("Move npm · token"), "an item of the person's own stays")
    XCTAssertEqual(asked("vault place").count, 0, "the places are read when they are wanted")
  }

  func testNewKeysGetAnotherPlaceAndTheStoredOnesGoAlong() async throws {
    script.answers["keys --json"] = Self.onePassword("aquaman")
    script.answers["vault --json"] = (0, Self.held2)
    script.answers["vault place --vault 1password --json"] = (0, Self.places)
    script.answers["vault place w2 --vault 1password --timeout 120 --json"] = (
      0,
      #"{"status":"placed","vault":"1password","folder":"Work","results":[{"name":"anthropic/api_key","status":"moved"}]}"#
    )
    script.answers[
      "vault place Team --vault 1password --create --keep-stored --timeout 120 --json"] = (
        1,
        #"{"status":"failed","error":"1Password has a vault with that name already","fix":"Choose it in the list, or take another name"}"#
      )
    await store.lookAround()
    await store.readVault(wanted: true)
    let vault = store.vault(named: "1password")!
    var sheet = Screen(PlaceSheet(store: store, vault: vault, key: nil))
    try await sheet.expect("Where should new keys go?", "Move the key in “aquaman” along", "w2")
    XCTAssertFalse(sheet.canPress("Continue"), "nothing was chosen yet")
    try await sheet.press("Work, w2")
    try await sheet.press("Continue")
    try await screen.expect("New keys go to “Work” in 1Password. 1 key moved there.")
    sheet.close()
    sheet = Screen(PlaceSheet(store: store, vault: vault, key: nil))
    try await sheet.expect("New vault")
    try await sheet.press("New vault")
    XCTAssertFalse(sheet.canPress("Continue"), "it needs a name")
    sheet.close()
    await store.place(vault, "Team", make: true, along: false)
    try await screen.expect("1Password has a vault with that name already")
  }

  func testAKeyThatStayedAndACopyThatWasLeftAreSaid() async throws {
    script.answers["keys --json"] = Self.onePassword("aquaman")
    script.answers["vault place w1 --vault 1password --timeout 120 --json"] = (
      1,
      #"{"status":"partly","vault":"1password","folder":"Work","results":[{"name":"a/b","status":"moved","copy_left":true},{"name":"c/d","status":"failed","error":"It is taken"}]}"#
    )
    await store.lookAround()
    await store.place(store.vault(named: "1password")!, "w1", make: false, along: true)
    try await screen.expect(
      "1 key moved there. 1 key stayed where it was: It is taken. The vault did not delete the old copy of 1 key."
    )
  }

  func testOneKeyIsMovedToAnotherPlace() async throws {
    script.answers["keys --json"] = Self.onePassword("aquaman")
    script.answers["vault --json"] = (0, Self.held2)
    script.answers["vault place --vault 1password --json"] = (0, Self.places)
    script.answers["vault move github/token h0 --timeout 120 --json"] = (
      0, #"{"status":"moved","vault":"1password","folder":"aquaman","name":"github/token"}"#
    )
    await store.lookAround()
    await store.readVault(wanted: true)
    let key = store.held!.held[1]
    let sheet = Screen(PlaceSheet(store: store, vault: store.vault(named: "1password")!, key: key))
    try await sheet.expect("Move GitHub · token", "To another vault in your 1Password")
    XCTAssertFalse(sheet.shows("along"))
    try await sheet.press("aquaman")
    try await sheet.press("Continue")
    try await screen.expect("GitHub · token is in “aquaman” now.")
    sheet.close()
  }

  func testPlacesThatCannotBeReadSayWhy() async throws {
    script.answers["keys --json"] = Self.onePassword("aquaman")
    script.answers["vault place --vault 1password --json"] = (
      1, #"{"status":"failed","error":"1Password was not approved","fix":"Try again"}"#
    )
    await store.lookAround()
    let sheet = Screen(PlaceSheet(store: store, vault: store.vault(named: "1password")!, key: nil))
    try await sheet.expect("1Password was not approved", "Try again")
    XCTAssertFalse(sheet.canPress("Continue"))
    sheet.close()
  }

  func testAKeyOfAFileCanGoToAnotherPlace() async throws {
    script.answers["keys --json"] = Self.onePassword("aquaman")
    script.answers["scan --json"] = Say.scan(Say.found("shop", "move"))
    script.answers[
      "move /p/shop/.env:OPENAI_API_KEY --to 1password/w1 --for-project --timeout 120 --json"] = (
        0,
        #"{"status":"moved","results":[{"name":"OPENAI_API_KEY","file":"/p/shop/.env","status":"moved"}]}"#
      )
    await store.lookAround(again: true)
    let key = try XCTUnwrap(store.scan?.keys.first)
    var goes: Goes? = Goes(given: "1password/w1", title: "1Password › Work")
    var all = false
    let menu = Screen(
      StoreIn(
        store: store, project: "shop", goes: .init(get: { goes }, set: { goes = $0 }),
        forProject: .init(get: { all }, set: { all = $0 })))
    try await menu.expect("Store in", "Use this for every new key of “shop”")
    menu.close()
    await store.move([key], to: goes?.given, forProject: true)
    try await screen.expect("1 key is in your vault.")
  }

  func testALockedVaultSaysWhatOpensItAndHoldsUpNoOther() async throws {
    script.answers["keys --json"] = Say.keys(
      vaults: [
        Say.vault("keychain", main: true, fresh: true),
        Say.vault("bitwarden", added: true).replacingOccurrences(
          of: #""added":true"#, with: #""added":true,"locked":true"#),
      ].joined(separator: ","))
    await store.lookAround()
    try await screen.expect("Bitwarden is locked", "Mac Keychain")
    store.page = .vault("bitwarden")
    try await screen.expect("aquaman unlock")
    store.page = .vault("keychain")
    try await screen.gone("aquaman unlock")
  }

  func testAnAnswerInAFormTheAppCannotReadSaysWhatToUpdate() async throws {
    script.answers["keys --json"] = (0, #"{"v":1,"version":"2.0.0","keys":"none"}"#)
    await store.refresh()
    try await screen.expect("The aquaman command is older than this app")
    store.page = .settings
    try await screen.expect("too old")
  }

  func testWhatAVaultHoldsIsReadAgainAfterAChange() async throws {
    script.answers["keys --json"] = several()
    script.answers["vault --json"] = (0, Self.two)
    script.answers["vault use keychain --timeout 120 --json"] = (
      0, #"{"status":"used","vault":"keychain"}"#
    )
    await store.lookAround()
    await store.readVault(wanted: true)
    XCTAssertNotNil(store.held)
    await store.useForNewKeys(store.vault(named: "keychain")!)
    XCTAssertNil(store.held, "one that asks is not read by itself, and the old list is not shown")
  }

  func testAVaultThatCannotBeAddedSaysWhat() async throws {
    script.answers["keys --json"] = several()
    script.answers["vault add keeper --timeout 120 --json"] = (
      1,
      #"{"status":"failed","error":"Keeper cannot be opened yet: not installed","fix":"It needs: its tool"}"#
    )
    await store.lookAround()
    store.page = .vault("keeper")
    try await screen.expect("It needs this first", "Keeper's command line tool.")
    try await screen.press("Add Keeper")
    try await screen.expect("Keeper cannot be opened yet: not installed", "It needs: its tool")
    store.page = .vault("elsewhere")
    try await screen.expect("aquaman does not know this vault any more.")
  }

  func testTheMenuOfVaultsSaysWhichAreHereAndLeadsToThem() async throws {
    script.answers["keys --json"] = several()
    await store.refresh()
    var chosen: [String] = []
    let menu = Screen(
      VaultChoice(others: store.vault!.vaults.filter { !$0.used }) { chosen.append($0.name) },
      width: 240, height: 300)
    defer { menu.close() }
    try await menu.expect("On this Mac already", "Needs something first")
    try await menu.press("Mac Keychain")
    try await menu.press("Keeper")
    XCTAssertEqual(chosen, ["keychain", "keeper"])
    XCTAssertEqual(menu.nameless, [])
  }

  func testEveryAgentAndVaultHasAMarkOfItsOwn() throws {
    func read<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
      try JSONDecoder.answers.decode(
        type, from: Data(contentsOf: Script.fixtures.appendingPathComponent("\(name).json")))
    }
    let agents = try read(AgentsReply.self, "agents").agents
    let vaults = try read(KeysReply.self, "keys").vaults
    XCTAssertEqual(Set(Mark.all.keys), Set(agents.map(\.name) + vaults.map(\.name)))
    for a in agents { XCTAssertEqual(a.site?.scheme, "https", a.name) }
    for (name, mark) in Mark.all {
      XCTAssertEqual(mark.rows.map(\.count), Array(repeating: 16, count: 16), name)
      let used = Set(mark.rows.joined()).subtracting(["."])
      XCTAssertEqual(used, Set(mark.colors.keys), name)
    }
  }

  func testThePictureOnTheOverviewLeadsToEachPart() async throws {
    script.answers["keys --json"] = Say.keys(Say.kept("a1", "shop"))
    script.answers["vault --json"] = (0, Self.held)
    await store.lookAround()
    try await screen.expect("1 project")
    try await screen.press("Projects")
    XCTAssertEqual([store.page == .keys, store.filter == .vault], [true, true])
    store.page = .overview
    try await screen.press("On this Mac")
    XCTAssertEqual(store.page, .activity)
    store.page = .overview
    try await screen.until("the vault's tile") { screen.has("Vault, Mac Keychain") }
    try await screen.press("Vault, Mac Keychain")
    XCTAssertEqual(store.page, .vault("keychain"))
  }

  // MARK: overview and settings

  func testWhatNeedsThePersonIsDoneFromTheOverview() async throws {
    memory.set(true, forKey: "used")
    script.answers["keys --json"] = Say.keys(running: false)
    script.after["start"] = ["keys --json": Say.keys()]
    script.answers["service install"] = (0, #"{"status":"installed"}"#)
    script.after["service install"] = ["keys --json": Say.keys(login: true)]
    script.answers["agents --json"] = Say.agents(
      Say.agent(
        "openclaw", "OpenClaw",
        #""connected":true,"access":"on","backups":["/h/openclaw.json.bak"]"#))
    script.answers["scan --json"] = Say.scan(
      unread: #"{"denied":["/p/private"],"size":0,"time":false}"#)
    await store.lookAround(again: true)
    try await screen.expect("The aquaman proxy is not running", "Not running")
    try await screen.press("Start")
    try await screen.expect(
      "Running", "Open", "The activity log checks out", "Running on this Mac"
    )
    try await screen.press("Show in Finder")
    XCTAssertEqual(outer.revealed, [["/h/openclaw.json.bak"]])
    try await screen.press("Open Settings")
    XCTAssertEqual(outer.opened.count, 1)
    try await screen.press("Turn on")
    try await screen.expect("Starts when you log in")
    XCTAssertEqual(outer.login, [true])
    try await screen.until("the agent's line") { screen.has("OpenClaw") }
  }

  func testTheProxyIsStartedAndStoppedWhenNothingNeedsIt() async throws {
    script.answers["keys --json"] = Say.keys(running: false)
    script.after["start"] = ["keys --json": Say.keys()]
    script.answers["stop --json"] = (0, #"{"ok":true,"stopped":true}"#)
    script.after["stop"] = ["keys --json": Say.keys(running: false)]
    await store.lookAround()
    try await screen.expect("aquaman proxy", "Not running", "Opens with the proxy")
    XCTAssertFalse(store.isOff, "off, and nothing is missing it")
    try await screen.gone("The aquaman proxy is not running")
    try await screen.press("Start the aquaman proxy")
    try await screen.expect("Running on this Mac")
    try await screen.gone("Start the aquaman proxy")
    try await screen.press("Stop the aquaman proxy")
    try await screen.expect("Not running")
  }

  func testAProxyThatWasStoppedStaysOffWhenTheAppIsOpenedAgain() async throws {
    let kept = Say.kept("a", "shop")
    script.answers["keys --json"] = Say.keys(kept)
    script.answers["stop --json"] = (0, #"{"ok":true,"stopped":true}"#)
    script.after["stop"] = ["keys --json": Say.keys(kept, running: false)]
    script.after["start"] = ["keys --json": Say.keys(kept)]
    await store.open()
    await store.stop()
    await store.open()
    XCTAssertEqual(asked("start").count, 0)
    try await screen.expect("The aquaman proxy is not running")
    await store.start()
    script.answers["keys --json"] = Say.keys(kept, running: false)
    await store.open()
    XCTAssertEqual(asked("start").count, 2, "started once, it is started at launch again")
  }

  func testTheProxyIsStartedInATerminalWindow() async throws {
    Patience.terminal = 0.05
    defer { Patience.terminal = 2 }
    script.answers["keys --json"] = Say.keys(running: false, backend: "1password")
    script.answers["stop --json"] = (0, #"{"ok":true,"stopped":true}"#)
    for (fix, stops) in [("aquaman daemon", 0), ("aquaman stop; aquaman daemon", 1)] {
      script.answers["start --json"] = (1, #"{"ok":false,"error":"Not from here","fix":"\#(fix)"}"#)
      await store.start()
      outer.opened = []
      try await screen.press("Open in Terminal")
      try await screen.expect("Approve 1Password in the window that opened")
      let file = try XCTUnwrap(outer.opened.first.flatMap(URL.init(string:)))
      let me = #"'/opt/it'\''s here/aquaman'"#
      XCTAssertEqual(
        try String(contentsOf: file, encoding: .utf8),
        "#!/bin/sh\nexec \(me) daemon\n")
      XCTAssertEqual(asked("stop").count, stops)
      XCTAssertEqual(
        try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int,
        0o700)
    }
    script.answers["keys --json"] = Say.keys(backend: "1password")
    await store.waiting?.value
    try await screen.expect("Running on this Mac")
    try await screen.gone("Approve 1Password in the window that opened")
  }

  func testARestartInATerminalWaitsForTheNewProxyAndSaysWhenItDoesNotCome() async throws {
    Patience.terminal = 0.01
    defer { Patience.terminal = 2 }
    script.answers["keys --json"] = Say.keys(backend: "1password")
    script.answers["stop --json"] = (0, #"{"ok":true,"stopped":true}"#)
    script.after["stop"] = ["keys --json": Say.keys(running: false, backend: "1password")]
    await store.lookAround()
    store.notice = Notice(.problem, "Not from here", fix: "aquaman stop; aquaman daemon")
    await store.startInTerminal()
    XCTAssertEqual(outer.opened.count, 1)
    XCTAssertFalse(store.running)
    try await screen.expect("Approve 1Password in the window that opened")
    await store.waiting?.value
    try await screen.expect("The aquaman proxy did not start")
    // One that cannot be stopped is not started beside.
    script.answers["stop --json"] = (1, #"{"ok":false,"error":"Another program started it"}"#)
    store.notice = Notice(.problem, "Not from here", fix: "aquaman stop; aquaman daemon")
    await store.startInTerminal()
    XCTAssertEqual(outer.opened.count, 1)
    try await screen.expect("Another program started it")
  }

  func testAListThatCouldNotBeReadIsNotAnEmptyOne() async throws {
    let off = Say.keys(running: false, more: #""error":"aquaman is not running","#)
    script.answers["keys --json"] = Say.keys(Say.kept("a", "shop"))
    await store.lookAround()
    script.answers["keys --json"] = off
    store = Store(tool: script, memory: memory)
    screen.close()
    screen = Screen(MainWindow(store: store))
    await store.lookAround()
    XCTAssertTrue(store.isOff, "it had keys when it was last read")
    try await screen.expect("The aquaman proxy is not running", "Not known")
    store.list(.vault)
    try await screen.expect("The aquaman proxy has to run to show what is in your vault.")
    try await screen.gone("Nothing is in your vault yet.")
  }

  func testWhatNeedsTheProxyStartsItFirst() async throws {
    script.answers["keys --json"] = Say.keys(Say.kept("a", "shop"), running: false)
    script.answers["keys revoke"] = (0, #"{"status":"revoked"}"#)
    await store.lookAround()
    await store.revoke(try XCTUnwrap(store.vault?.keys.first))
    XCTAssertEqual(script.asked.map { $0[0] }.filter { $0 == "start" }.count, 1)
    XCTAssertEqual(store.notice?.kind, .done)
  }

  func testTheLoginSwitchIsOffWhereItCannotWork() async throws {
    script.answers["keys --json"] = Say.keys(canLogin: false)
    await store.lookAround()
    store.page = .settings
    try await screen.expect("Not with a vault that has to ask you when the proxy starts.")
    XCTAssertFalse(store.canLogin)
  }

  func testOnlyTheProxyIsOfferedForATerminal() async throws {
    await store.lookAround()
    store.notice = Notice(.problem, "Locked", fix: "aquaman unlock")
    try await screen.expect("aquaman unlock")
    try await screen.gone("Open in Terminal")
    await store.startInTerminal()
    XCTAssertEqual(outer.opened, [])
  }

  func testAStartOrStopThatIsRefusedSaysWhy() async throws {
    script.answers["keys --json"] = Say.keys(running: false)
    script.answers["start --json"] = (
      1, #"{"ok":false,"error":"With 1Password it needs a window","fix":"aquaman daemon"}"#
    )
    await store.lookAround()
    try await screen.press("Start the aquaman proxy")
    try await screen.expect("With 1Password it needs a window", "aquaman daemon")
    script.answers["keys --json"] = Say.keys()
    script.answers["stop --json"] = (1, #"{"ok":false,"error":"Another program started it"}"#)
    await store.stop()
    try await screen.expect("Another program started it")
    XCTAssertFalse(memory.bool(forKey: "stopped"))
  }

  func testAProblemOfTheVaultHasACommandASentenceOrAnotherTry() async throws {
    script.answers["keys --json"] = Say.keys(
      more: #""error":"The vault is locked","fix":"Run: aquaman unlock","#)
    await store.lookAround()
    try await screen.expect("The vault is locked", "paste: aquaman unlock")
    try await screen.press("Copy")
    XCTAssertEqual(outer.copied, ["aquaman unlock"])
    script.answers["keys --json"] = Say.keys(
      more: #""error":"The vault did not open","fix":"Unlock 1Password, then try again","#)
    await store.refresh()
    try await screen.expect("Unlock 1Password, then try again")
    script.answers["keys --json"] = Say.keys(more: #""error":"The key list is old","#)
    try await screen.press("Try again")
    try await screen.expect("Starting it again usually helps.")
    script.after["start"] = ["keys --json": Say.keys()]
    try await screen.press("Start again")
    try await screen.gone("Needs a look")
  }

  func testSettings() async throws {
    script.answers["service uninstall"] = (0, #"{"status":"uninstalled"}"#)
    script.answers["service install"] = (
      3, #"{"status":"pending","fix":"aquaman service install"}"#
    )
    script.answers["keys --json"] = Say.keys(login: true)
    script.after["service uninstall"] = ["keys --json": Say.keys()]
    await store.lookAround(again: true)
    try await screen.press("Settings")
    try await screen.expect("aquaman command", "2.0.0", "This app")
    XCTAssertTrue(screen.isOn("Start at login"))
    try await screen.press("Start at login")
    try await screen.until("the switch off") {
      !screen.isOn("Start at login") && screen.canPress("Start at login")
    }
    XCTAssertEqual(outer.login, [false])
    XCTAssertEqual(asked("start").count, 1, "the apps still need the one that runs")
    try await screen.press("Start at login")
    try await screen.expect("Nothing was changed. Nobody answered the question.")
    XCTAssertEqual(outer.login, [false])
    try await screen.press("Look in AI chats too")
    try await screen.until("a look into the chats") { asked("scan --json --chats").count == 1 }
    try await screen.press("Help")
    XCTAssertEqual(outer.opened, ["https://aquaman.sh/docs"])
    try await screen.press("Quit")
    XCTAssertEqual(outer.quits, 1)
  }

  func testEveryControlHasANameOnEveryPage() async throws {
    script.answers["keys --json"] = Say.keys(
      Say.kept("a1", "shop"),
      vaults: [Say.vault("keychain", main: true, fresh: true), Say.vault("bitwarden")].joined(
        separator: ","))
    script.answers["scan --json"] = Say.scan(Say.found("shop", "move"))
    script.answers["agents --json"] = Say.agents(
      Say.agent("openclaw", "OpenClaw", #""connected":true,"access":"on""#))
    await store.lookAround(again: true)
    for (page, title) in [
      (Page.overview, "Overview"), (.keys, "Search"), (.activity, "Every request"),
      (.agent("openclaw"), "May use your keys"), (.settings, "Start at login"),
      (.feedback, "Report it"), (.vault("keychain"), "What it holds"),
      (.vault("bitwarden"), "Add Bitwarden"),
    ] {
      store.page = page
      if page == .keys { store.selected = store.entries.first?.id }
      try await screen.expect(title)
      XCTAssertEqual(screen.nameless, [], "\(page)")
    }
  }
}
