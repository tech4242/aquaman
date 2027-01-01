import SwiftUI
import XCTest

@testable import AquamanKit

/// The window or the menu as a person meets it: what can be read there, and
/// buttons that are found by their name and pressed. It goes through what macOS
/// tells VoiceOver, so a control without a name cannot be used here either.
@MainActor final class Screen {
  let window: NSWindow
  private let view: NSView

  init<V: View>(_ root: V, width: CGFloat = 1100, height: CGFloat = 900) {
    Self.listen()
    view = NSHostingView(rootView: root)
    window = NSWindow(
      contentRect: .init(x: -5000, y: -5000, width: width, height: height), styleMask: .borderless,
      backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = view
    window.orderBack(nil)
  }
  private static func listen() {
    Motion.on = false
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    // Without someone listening SwiftUI does not say what is on screen.
    _ = app.perform(
      NSSelectorFromString("accessibilitySetValue:forAttribute:"), with: true as NSNumber,
      with: "AXEnhancedUserInterface")
  }
  /// A window the app made itself.
  init(of window: NSWindow) {
    Self.listen()
    self.window = window
    view = window.contentView!
  }
  func close() { window.close() }

  private struct Thing {
    let object: NSObject
    let role: String
    let name: String
    let value: String
    let enabled: Bool
  }
  private func things() -> [Thing] {
    var out: [Thing] = []
    func ask(_ o: NSObject, _ what: String) -> Any? {
      o.responds(to: NSSelectorFromString(what)) ? o.value(forKey: what) : nil
    }
    func walk(_ any: Any, _ depth: Int) {
      guard depth < 40, let o = any as? NSObject else { return }
      out.append(
        Thing(
          object: o, role: ask(o, "accessibilityRole") as? String ?? "",
          name: ask(o, "accessibilityLabel") as? String ?? "",
          value: (ask(o, "accessibilityValue") as? CustomStringConvertible)?.description ?? "",
          enabled: ask(o, "isAccessibilityEnabled") as? Bool ?? true))
      for c in ask(o, "accessibilityChildren") as? [Any] ?? [] { walk(c, depth + 1) }
    }
    walk(view, 0)
    // A table's lines are not among what the window lists.
    func tables(_ v: NSView) -> [NSTableView] {
      (v as? NSTableView).map { [$0] } ?? v.subviews.flatMap(tables)
    }
    for t in tables(view) {
      for row in 0..<t.numberOfRows {
        for column in 0..<t.numberOfColumns {
          if let cell = t.view(atColumn: column, row: row, makeIfNecessary: true) { walk(cell, 0) }
        }
      }
    }
    return out
  }
  private static let pressed = ["AXButton", "AXCheckBox", "AXRadioButton", "AXLink"]

  /// Everything that can be read, a line each.
  var text: String {
    things().flatMap { [$0.name, $0.value] }.filter { !$0.isEmpty }.joined(separator: "\n")
  }
  func shows(_ s: String) -> Bool { text.contains(s) }
  private func button(_ name: String) -> Thing? {
    let all = things().filter { Self.pressed.contains($0.role) }
    return all.first { $0.name == name } ?? all.first { $0.name.hasPrefix(name) }
  }
  func has(_ name: String) -> Bool { button(name) != nil }
  func canPress(_ name: String) -> Bool { button(name)?.enabled ?? false }
  func isOn(_ name: String) -> Bool { button(name)?.value == "1" }
  /// Controls that VoiceOver would announce without saying what they are.
  var nameless: [String] {
    things().filter { (Self.pressed + ["AXTextField"]).contains($0.role) && $0.name.isEmpty }.map(
      \.role)
  }

  func press(_ name: String, file: StaticString = #filePath, line: UInt = #line) async throws {
    try await until("a button “\(name)” that can be pressed", file: file, line: line) {
      canPress(name)
    }
    guard let b = button(name) else { return }
    _ = (b.object as AnyObject).accessibilityPerformPress?()
    await Task.yield()
  }
  func expect(_ s: String..., file: StaticString = #filePath, line: UInt = #line) async throws {
    for one in s { try await until("“\(one)”", file: file, line: line) { shows(one) } }
  }
  func gone(_ s: String, file: StaticString = #filePath, line: UInt = #line) async throws {
    try await until("no “\(s)”", file: file, line: line) { !shows(s) }
  }
  func type(_ s: String, file: StaticString = #filePath, line: UInt = #line) {
    func fields(_ v: NSView) -> [NSTextField] {
      (v as? NSTextField).map { $0.isEditable ? [$0] : [] } ?? v.subviews.flatMap(fields)
    }
    guard let field = fields(view).first else {
      return XCTFail("no text field", file: file, line: line)
    }
    window.makeFirstResponder(field)
    field.currentEditor()?.selectAll(nil)
    (field.currentEditor() as? NSTextView)?.insertText(
      s, replacementRange: NSRange(location: NSNotFound, length: 0))
  }
  func until(_ what: String, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool)
    async throws
  {
    let end = Date() + 5
    while !done() {
      if Date() > end, !done() {
        XCTFail("not on screen after 5 seconds: \(what)\nwhat is:\n\(text)", file: file, line: line)
        throw Stopped()
      }
      try? await Task.sleep(nanoseconds: 15_000_000)
    }
  }
}

/// What was waited for did not come: the rest of the test would only say the same.
struct Stopped: Error {}

/// Keeps what the app would have done outside its window.
@MainActor final class Outer {
  var copied: [String] = [], revealed: [[String]] = [], opened: [String] = [], quits = 0, front = 0,
    menus = 0, login: [Bool] = [], dock: [Bool] = []
  init() {
    Outside.copy = { self.copied.append($0) }
    Outside.reveal = { self.revealed.append($0) }
    Outside.open = { self.opened.append($0.absoluteString) }
    Outside.quit = { self.quits += 1 }
    Outside.showMenu = { _, _ in self.menus += 1 }
    Outside.comeForward = { self.front += 1 }
    Outside.openAtLogin = { self.login.append($0) }
    // A test run that shows itself in the Dock leaves its icon there.
    Outside.inDock = { self.dock.append($0) }
  }
}

/// Answers of the commands, short ones. The full forms are in test/fixtures/app-contract.
enum Say {
  static func keys(
    _ keys: String = "", agents: String = "", running: Bool = true, login: Bool = false,
    canLogin: Bool = true, backend: String = "keychain", asks: Bool = false,
    vaults: String? = nil, more: String = ""
  ) -> (Int32, String) {
    (
      0,
      #"{"version":"2.0.0",\#(more)"daemon":{"running":\#(running),"starts_at_login":\#(login),"can_start_at_login":\#(canLogin)},"backend":"\#(backend)","vault_asks":\#(asks),"vaults":[\#(vaults ?? vault(backend, main: true, fresh: true))],"keys":[\#(keys)],"agents":[\#(agents)]}"#
    )
  }
  static func vault(
    _ name: String, main: Bool = false, added: Bool = false, fresh: Bool = false,
    needs: String? = nil, folder: String? = nil
  ) -> String {
    let title = [
      "keychain": "Mac Keychain", "1password": "1Password", "bitwarden": "Bitwarden",
      "keeper": "Keeper", "vault": "HashiCorp Vault",
    ][name]!
    return
      #"{"name":"\#(name)","title":"\#(title)","main":\#(main),"added":\#(added),"new_keys":\#(fresh),"found":\#(needs == nil),"asks":\#(name != "keychain")\#(needs.map { #","needs":"\#($0)""# } ?? "")\#(folder.map { #","word":"vault","folder":"\#($0)""# } ?? "")}"#
  }
  static func kept(_ id: String, _ project: String, state: String = "ok") -> String {
    #"{"id":"\#(id)","project":"\#(project)","service":"openai","name":"OPENAI_API_KEY","file":"/p/\#(project)/.env","state":"\#(state)","uses_today":3,"last_used":"2026-01-02T10:00:00.000Z"}"#
  }
  static func scan(_ keys: String..., unread: String = #"{"denied":[],"size":0,"time":false}"#) -> (
    Int32, String
  ) {
    (
      0,
      #"{"keys":[\#(keys.joined(separator: ","))],"moved":[],"files":2,"projects":2,"chats":0,"unread":\#(unread)}"#
    )
  }
  static func found(
    _ project: String, _ action: String?, _ extra: String = "", replace: Bool = false,
    places: String? = nil
  ) -> String {
    #"{"id":"\#(project)","kind":"openai","label":"OpenAI","tail":"wxyz",\#(action.map { #""action":"\#($0)","# } ?? "")\#(extra)"target":{"file":"/p/\#(project)/.env","name":"OPENAI_API_KEY","service":"openai"},"replace":\#(replace),"places":[\#(places ?? place(project))]}"#
  }
  static func place(_ project: String, where at: String = "env", days: Int = 3) -> String {
    #"{"where":"\#(at)","file":"/p/\#(project)/.env","name":"OPENAI_API_KEY","line":4,"project":"\#(project)","days":\#(days)}"#
  }
  static func agents(_ a: String...) -> (Int32, String) {
    (0, #"{"agents":[\#(a.joined(separator: ","))]}"#)
  }
  static func agent(_ name: String, _ title: String, _ extra: String = "") -> String {
    #"{"name":"\#(name)","title":"\#(title)"\#(extra.contains(#""program""#) ? "" : #","program":"ready","version":"1.2.3""#)\#(extra.isEmpty ? "" : ",")\#(extra)}"#
  }
  static func log(_ e: String...) -> (Int32, String) {
    (0, #"{"entries":[\#(e.joined(separator: ","))]}"#)
  }
  static func entry(
    _ id: String, _ caller: String, _ what: String, result: String = "ok", kind: String = "request",
    extra: String = ""
  ) -> String {
    #"{"id":"\#(id)","at":"2026-01-02T10:00:00.000Z","caller":"\#(caller)","service":"openai","kind":"\#(kind)","what":"\#(what)","result":"\#(result)"\#(extra.isEmpty ? "" : ",")\#(extra)}"#
  }
}

/// Settings that are kept for one test and written nowhere.
final class Memory: UserDefaults {
  private var kept: [String: Any] = [:]
  override func object(forKey key: String) -> Any? { kept[key] }
  override func bool(forKey key: String) -> Bool { kept[key] as? Bool ?? false }
  override func stringArray(forKey key: String) -> [String]? { kept[key] as? [String] }
  override func set(_ value: Any?, forKey key: String) { kept[key] = value }
  override func set(_ value: Bool, forKey key: String) { kept[key] = value }
}
