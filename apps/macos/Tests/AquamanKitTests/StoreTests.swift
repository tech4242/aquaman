import XCTest
@testable import AquamanKit

/** Answers commands from a script, and keeps what was asked. */
final class Script: Tool, @unchecked Sendable {
  var asked: [[String]] = []
  var answers: [String: (Int32, String)] = [:]
  func run(_ args: [String]) async throws -> Reply {
    asked.append(args)
    let key = answers.keys.sorted { $0.count > $1.count }.first { args.joined(separator: " ").hasPrefix($0) }
    let (code, text) = key.map { answers[$0]! } ?? (1, "")
    return Reply(code: code, out: Data(text.utf8), err: key == nil ? "error: unknown command '\(args[0])'" : "")
  }
}

@MainActor final class StoreTests: XCTestCase {
  let script = Script()
  var memory: UserDefaults!
  var store: Store!

  override func setUp() async throws {
    memory = UserDefaults(suiteName: "sh.aquaman.tests")!
    memory.removePersistentDomain(forName: "sh.aquaman.tests")
    script.answers["keys --json"] = (0, vault(running: true))
    script.answers["start --json"] = (0, #"{"ok":true}"#)
    script.answers["scan --json"] = (0, scan([key("a"), key("b")]))
    store = Store(tool: script, memory: memory)
  }

  func vault(running: Bool, keys: String = "") -> String {
    #"{"v":1,"version":"2.0.0","daemon":{"running":\#(running),"starts_at_login":false},"backend":"keychain","origin":null,"dialogs":true,"keys":[\#(keys)],"agents":[],"recent":[]}"#
  }
  func key(_ project: String, _ extra: String = #""action":"move","#) -> String {
    #"{"id":"\#(project)","kind":"openai","label":"OpenAI","tail":"wxyz",\#(extra)"target":{"file":"/p/\#(project)/.env","name":"OPENAI_API_KEY","service":"openai","address":"OPENAI_BASE_URL"},"replace":false,"places":[{"where":"env","file":"/p/\#(project)/.env","name":"OPENAI_API_KEY","project":"\#(project)","days":3}]}"#
  }
  func scan(_ keys: [String]) -> String {
    #"{"v":1,"keys":[\#(keys.joined(separator: ","))],"moved":[],"files":2,"projects":2,"chats":0,"ms":5,"unread":{"denied":[],"size":0,"time":false}}"#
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
    script.answers["move"] = (0, #"{"status":"moved","results":[{"name":"OPENAI_API_KEY","file":"/p/a/.env","status":"moved"}]}"#)
    await store.look()
    await store.move([store.keys("move")[0]])
    XCTAssertEqual(script.asked[2], ["move", "/p/a/.env:OPENAI_API_KEY", "--timeout", "120", "--json"])
    XCTAssertEqual(store.notice?.kind, .done)
    script.asked = []
    script.answers["keys --json"] = (0, vault(running: false))
    await Store(tool: script, memory: memory).open()
    XCTAssertEqual(commands(), ["keys", "start", "keys"])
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
    script.answers["start --json"] = (1, #"{"ok":false,"error":"The config file cannot be used","fix":"Correct the file"}"#)
    await store.look()
    await store.move(store.keys("move"))
    XCTAssertFalse(commands().contains("move"))
    XCTAssertEqual(store.notice, Notice(.problem, "The config file cannot be used", fix: "Correct the file"))
  }

  func testAKeyThatCouldNotBeMovedIsNamed() async {
    script.answers["move"] = (1, #"{"status":"partly","results":[{"name":"A","status":"moved"},{"name":"B","status":"failed","error":"The file changed","fix":"Look again"}]}"#)
    await store.look()
    await store.move(store.keys("move"))
    XCTAssertEqual(store.notice, Notice(.problem, "B: The file changed", fix: "Look again"))
  }

  func testAnOlderCommandIsSaidToBeOlder() async {
    script.answers = [:]
    await store.refresh()
    XCTAssertEqual(store.notice?.fix, "brew upgrade aquaman")
  }

  func testOnlyAMoveOfAnAgentsSettingsIsRunFromAScan() {
    let cases: [(String?, [String]?)] = [
      ("aquaman move hermes", ["move", "hermes"]), ("aquaman move openclaw --profile work", ["move", "openclaw", "--profile", "work"]),
      ("aquaman stop", nil), ("aquaman move .env", nil), ("rm move hermes", nil), ("aquaman move hermes --profile --json", nil), ("aquaman move hermes --timeout 5", nil), (nil, nil),
    ]
    for (command, args) in cases { XCTAssertEqual(Store.hostArguments(command), args, command ?? "nil") }
  }

  func testWhenAKeyWasUsed() throws {
    let now = ISO8601DateFormatter().date(from: "2026-12-29T12:00:00Z")!
    func said(_ last: String?, _ today: Int = 0) -> String { usage(last, today, now: now) }
    XCTAssertEqual(said(nil), "no use recorded")
    XCTAssertEqual(said("2026-12-29T09:00:00.000Z", 1), "used 1 time today")
    XCTAssertEqual(said("2026-12-28T12:00:00.000Z"), "last used yesterday")
    XCTAssertEqual(said("2026-12-19T12:00:00.000Z"), "last used 10 days ago")
  }
}
