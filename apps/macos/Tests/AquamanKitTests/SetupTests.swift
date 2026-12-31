import XCTest

@testable import AquamanKit

/// Stands for Homebrew, and for the command that is there once it was installed.
final class FakeInstaller: Installer, Tool, @unchecked Sendable {
  let command: Script
  var lack: Lack?
  var there = false
  var end: Installed = .done
  var brings = true
  var waits = false
  var asked: [String] = []
  init(_ command: Script) { self.command = command }
  func lacks() -> Lack? { lack }
  func install() async -> Installed {
    asked.append("install")
    while waits { try? await Task.sleep(nanoseconds: 5_000_000) }
    if end == .done { there = brings }
    return end
  }
  func stop() {
    asked.append("stop")
    end = .stopped
    waits = false
  }
  func getDeveloperTools() { asked.append("tools") }
  func path() async throws -> String { throw ToolError.missing }
  func run(_ args: [String]) async throws -> Reply {
    if !there { throw ToolError.missing }
    return try await command.run(args)
  }
}

@MainActor final class SetupTests: XCTestCase {
  var brew: FakeInstaller!
  var store: Store!
  var outer: Outer!
  var screen: Screen!

  override func setUp() async throws {
    let script = Script()
    script.answers = [
      "keys --json": Say.keys(running: false), "agents --json": Say.agents(),
      "scan --json": Say.scan(), "audit tail": Say.log(),
      "audit verify": (0, #"{"valid":true}"#),
    ]
    brew = FakeInstaller(script)
    outer = Outer()
    store = Store(tool: brew, installer: brew, memory: Memory(), appVersion: "2.0.0")
    screen = Screen(MainWindow(store: store))
  }
  override func tearDown() async throws { screen.close() }

  func testTheCommandIsInstalledAndTheAppGoesOn() async throws {
    var seen = 0
    store.attention = { seen += 1 }
    brew.waits = true
    await store.lookAround()
    try await screen.expect("One more part to install", "Setting up")
    XCTAssertEqual(brew.asked, [], "nothing is installed before the person says so")
    XCTAssertNil(store.notice)
    XCTAssertFalse(screen.canPress("Keys"))
    XCTAssertEqual(screen.nameless, [])
    try await screen.press("Install")
    try await screen.expect("Installing…", "You can close the window")
    XCTAssertEqual(store.headline, "Installing…")
    XCTAssertEqual(store.todos.count, 0)
    await store.install()
    XCTAssertEqual(brew.asked, ["install"], "one at a time")
    // It is there a moment before Homebrew has finished.
    brew.there = true
    await store.refresh()
    XCTAssertTrue(screen.shows("Installing…"))
    brew.waits = false
    try await screen.expect("Which keys are lying around?")
    XCTAssertTrue(screen.canPress("Keys"))
    try await screen.until("the person is told") { seen == 1 }
  }

  func testACommandThatWasInstalledInTerminalIsNoticedAndLookedAround() async throws {
    await store.lookAround()
    brew.there = true
    // As the timer does.
    await store.refresh()
    try await screen.until("the agents are read") { store.agents != nil && store.activity != nil }
  }

  func testWhatHomebrewNeedsComesFirst() async throws {
    brew.lack = .homebrew
    await store.lookAround()
    try await screen.expect("Homebrew comes first")
    XCTAssertFalse(screen.has("Install"))
    try await screen.press("Get Homebrew")
    try await screen.until("the page") { outer.opened == [Homebrew.page.absoluteString] }
    brew.lack = .developerTools
    try await screen.press("Check again")
    try await screen.expect("Apple's developer tools come next")
    try await screen.press("Get the tools")
    try await screen.until("macOS's window") { brew.asked == ["tools"] }
    brew.lack = nil
    try await screen.press("Check again")
    try await screen.expect("One more part to install")
  }

  func testAFailureSaysWhyAndOffersTheCommand() async throws {
    brew.end = .failed("No internet")
    await store.lookAround()
    try await screen.press("Install")
    try await screen.expect("Homebrew could not install it.", "No internet", Homebrew.command)
    try await screen.press("Copy")
    try await screen.until("the command") { outer.copied == [Homebrew.command] }
    brew.end = .done
    brew.brings = false
    try await screen.press("Install")
    try await screen.expect("the command is not where it should be")
  }

  func testStoppingIsNoFailure() async throws {
    brew.waits = true
    await store.lookAround()
    try await screen.press("Install")
    try await screen.press("Stop")
    try await screen.expect("One more part to install")
    XCTAssertNil(store.installFailed)
    try await screen.press("Show the command")
    try await screen.expect(Homebrew.command)
    try await screen.press("Hide the command")
    try await screen.gone(Homebrew.command)
  }

  func testFeedbackAndTheMenuWorkWithoutTheCommand() async throws {
    await store.lookAround()
    try await screen.press("Feedback")
    try await screen.gone("One more part to install")
    try await screen.press("Overview")
    try await screen.expect("One more part to install")
    let menu = Screen(Menu(store: store), width: 340)
    defer { menu.close() }
    var opened = 0
    store.openWindow = { opened += 1 }
    try await menu.expect("Aquaman needs its command line tool.")
    try await menu.press("Open")
    try await menu.until("the window") { opened == 1 }
  }

  // MARK: a real program in Homebrew's place

  private func program(_ text: String) throws -> String {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
    let file = folder.appendingPathComponent("program").path
    try "#!/bin/sh\n\(text)\n".write(toFile: file, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file)
    return file
  }

  func testWhatIsMissingIsFoundOut() throws {
    let yes = try program("exit 0")
    let no = try program("exit 2")
    XCTAssertEqual(Homebrew(places: ["/nowhere"], developerTools: yes).lacks(), .homebrew)
    XCTAssertEqual(
      Homebrew(places: ["/nowhere", yes], developerTools: no).lacks(), .developerTools)
    XCTAssertEqual(
      Homebrew(places: [yes], developerTools: "/nowhere").lacks(), .developerTools)
    XCTAssertNil(Homebrew(places: [yes], developerTools: yes).lacks())
  }

  func testHomebrewIsAskedForOneFormulaAndItsReasonIsPassedOn() async throws {
    let asked = try program("")
    let good = try program(#"echo "$@" > "\#(asked)"; [ -t 0 ] && exit 9; exit 0"#)
    let end = await Homebrew(places: [good]).install()
    XCTAssertEqual(end, .done)
    XCTAssertEqual(
      try String(contentsOfFile: asked, encoding: .utf8),
      "install --formula tech4242/tap/aquaman\n")
    let bad = try program(
      "yes 'a long line of output' | head -5000; echo 'Error: no space left' >&2; echo bye; exit 1")
    let why = await Homebrew(places: [bad]).install()
    XCTAssertEqual(why, .failed("no space left"))
    let none = await Homebrew(places: []).install()
    XCTAssertEqual(none, .failed("Homebrew is not on this Mac."))
    XCTAssertEqual(Homebrew.reason(""), "Homebrew gave no reason.")
    XCTAssertEqual(Homebrew.reason(String(repeating: "x", count: 900)).count, 300)
  }

  func testStoppingEndsWhatHomebrewStartedToo() async throws {
    // A program in the background of a script does not hear the interrupt.
    for work in ["sleep 30", "sleep 30 & wait"] {
      let mark = try program("")
      let brew = Homebrew(
        places: [try program("echo here > '\(mark)'; \(work)")], patience: 0.3)
      brew.stop()
      let installing = Task { await brew.install() }
      for _ in 0..<400 where (try? String(contentsOfFile: mark, encoding: .utf8)) != "here\n" {
        try await Task.sleep(nanoseconds: 10_000_000)
      }
      let began = Date()
      brew.stop()
      let end = await installing.value
      XCTAssertEqual(end, .stopped, work)
      XCTAssertLessThan(Date().timeIntervalSince(began), 5, work)
    }
  }
}
