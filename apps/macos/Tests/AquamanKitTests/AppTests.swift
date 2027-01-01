import SwiftUI
import XCTest

@testable import AquamanKit

/// The menu, the icon and when the window comes.
@MainActor final class AppTests: XCTestCase {
  let script = Script()
  var memory: UserDefaults!
  var store: Store!
  var outer: Outer!

  override func setUp() async throws {
    memory = Memory()
    outer = Outer()
    script.answers = [
      "keys --json": Say.keys(), "start --json": (0, #"{"ok":true}"#),
      "agents --json": Say.agents(), "scan --json": Say.scan(),
      "audit tail": Say.log(), "audit verify": (0, #"{"valid":true}"#),
    ]
    store = Store(tool: script, memory: memory)
  }

  func testTheMenuShowsThreeThingsAndLeadsToTheWindow() async throws {
    var opened = 0
    store.openWindow = { opened += 1 }
    let menu = Screen(Menu(store: store), width: 340, height: 500)
    defer { menu.close() }
    script.answers["scan --json"] = Say.scan(
      Say.found("a", "move"), Say.found("c", nil, replace: true),
      unread: #"{"denied":["/p/x"],"size":0,"time":true}"#)
    await store.lookAround(again: true)
    try await menu.expect(
      "4 things to look at", "1 key can move to your vault now", "and 1 more in the window")
    XCTAssertFalse(menu.shows("macOS did not let aquaman look everywhere"))
    try await menu.press("Review")
    XCTAssertEqual(store.page, .keys)
    XCTAssertEqual(opened, 1)
    script.held = ["scan"]
    script.answers["scan --json"] = Say.scan()
    try await menu.press("Look again")
    script.held = []
    try await menu.expect("All calm")
    store.notice = Notice(.problem, "It did not work", fix: "aquaman doctor")
    try await menu.expect("It did not work", "aquaman doctor")
    try await menu.press("Open Aquaman")
    XCTAssertEqual(store.page, .keys, "what the notice is about stays on screen")
    try await menu.press("Close")
    try await menu.gone("It did not work")
    try await menu.press("Open Aquaman")
    XCTAssertEqual(store.page, .overview)
    XCTAssertEqual(opened, 3)
  }

  func testTheMenuSaysWhatIsGoingOn() async throws {
    let menu = Screen(Menu(store: store), width: 340, height: 500)
    defer { menu.close() }
    script.held = ["start"]
    let starting = Task { await store.start() }
    try await menu.expect("Starting the aquaman proxy…")
    script.held = []
    await starting.value
    try await menu.gone("Starting the aquaman proxy…")
  }

  /// The app as it is started by hand, with its window open.
  private func started() async throws -> (MenuBarApp, NSWindow, Screen) {
    _ = NSApplication.shared
    let menuBefore = NSApp.mainMenu
    let app = MenuBarApp(store: store)
    app.applicationDidFinishLaunching(
      Notification(name: NSApplication.didFinishLaunchingNotification))
    addTeardownBlock { @MainActor in
      app.popover.close()
      app.window?.close()
      app.timer?.invalidate()
      NSStatusBar.system.removeStatusItem(app.item)
      NSApp.mainMenu = menuBefore
    }
    XCTAssertEqual(app.timer?.timeInterval, 300)
    let end = Date() + 5
    while app.window?.isVisible != true, Date() < end {
      try await Task.sleep(nanoseconds: 20_000_000)
    }
    let window = try XCTUnwrap(app.window)
    let screen = Screen(of: window)
    try await screen.until("the first reading to end") {
      store.activity != nil && store.logIsWhole != nil && store.agents != nil
    }
    // The keys are read beside those three. One more reading waits for what is under way.
    await store.refresh()
    return (app, window, screen)
  }

  func testOpenedByHandItShowsItsWindowAndCanBeOpenedAgain() async throws {
    let (app, window, screen) = try await started()
    try await screen.expect("Overview", "Running on this Mac")
    XCTAssertEqual(
      NSApp.mainMenu?.items.compactMap { $0.submenu?.title }, ["Aquaman", "Edit", "Window", "Help"])
    let help = NSApp.mainMenu!.items.last!.submenu!
    for title in ["Aquaman Help", "Star on GitHub", "Feedback…"] {
      let i = help.items.first { $0.title == title }!
      XCTAssertTrue(app.responds(to: i.action!), title)
      app.perform(i.action!)
    }
    XCTAssertEqual(
      outer.opened, ["https://aquaman.sh/docs", "https://github.com/tech4242/aquaman"])
    XCTAssertEqual(store.page, .feedback)
    XCTAssertEqual(outer.dock.last, true)
    window.close()
    XCTAssertEqual(outer.dock.last, false)
    XCTAssertFalse(app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false))
    XCTAssertTrue(window.isVisible)
    store.openAtLogin(true)
    XCTAssertEqual(outer.login, [true])
  }

  func testItReadsOftenWhileItIsLookedAtAndOnlyWhatIsOnScreen() async throws {
    let (app, window, _) = try await started()
    XCTAssertEqual(app.timer?.timeInterval, 15)
    script.asked = []
    store.page = .keys
    await app.readAgain()
    XCTAssertEqual(script.asked, [["keys", "--json"]])
    for page in [Page.overview, .activity] {
      store.page = page
      script.asked = []
      await app.readAgain()
      XCTAssertEqual(script.asked.map { $0[0] }, ["keys", "audit"])
    }
    window.close()
    XCTAssertEqual(app.timer?.timeInterval, 300)
    script.asked = []
    await app.readAgain()
    XCTAssertEqual(script.asked, [["keys", "--json"]])
  }

  func testTheIconIsMarkedAndOpensTheMenu() async throws {
    let (app, window, screen) = try await started()
    XCTAssertEqual(app.item.button?.accessibilityLabel(), "aquaman")
    script.answers["audit verify"] = (1, #"{"valid":false}"#)
    await store.lookAround()
    try await screen.until("a marked icon") {
      app.item.button?.accessibilityLabel() == "aquaman, needs you"
    }
    store.attention()
    XCTAssertEqual(outer.menus, 0, "an answer is shown in the window when it is open")
    window.close()
    app.item.button?.performClick(nil)
    XCTAssertEqual(outer.menus, 1)
    store.attention()
    XCTAssertEqual(outer.menus, 2, "without a window the answer is shown in the menu")
    XCTAssertFalse(window.isVisible)
  }

  func testTheMenuIsKeptUpToDateWhileItIsOpen() async throws {
    let (app, window, screen) = try await started()
    window.close()
    script.asked = []
    app.popoverDidShow(Notification(name: NSPopover.didShowNotification))
    XCTAssertEqual(app.timer?.timeInterval, 15)
    try await screen.until("a fresh reading") { script.asked == [["keys", "--json"]] }
    app.popoverDidClose(Notification(name: NSPopover.didCloseNotification))
    XCTAssertEqual(app.timer?.timeInterval, 300)
  }

  func testTheOctopusIsDrawnInEveryState() throws {
    func pixel(_ i: NSImage, _ x: Int, _ y: Int) throws -> NSColor {
      let rep = try XCTUnwrap(NSBitmapImageRep(data: XCTUnwrap(i.tiffRepresentation)))
      let scale = rep.pixelsWide / Int(i.size.width)
      return try XCTUnwrap(rep.colorAt(x: x * scale, y: y * scale)?.usingColorSpace(.sRGB))
    }
    let body = try pixel(Mascot.image(pixel: 10), 55, 65)
    XCTAssertGreaterThan(body.redComponent, 0.8)
    XCTAssertTrue(Mascot.image(pixel: 10, template: true).isTemplate)
    XCTAssertLessThan(
      try pixel(Mascot.image(pixel: 10, template: true, faded: true), 55, 65).alphaComponent, 0.6)
    let marked = Mascot.image(pixel: 10, mark: true, dark: true)
    XCTAssertFalse(marked.isTemplate)
    XCTAssertGreaterThan(try pixel(marked, 55, 65).blueComponent, 0.9)
  }
}
