// Draws the window's pages and the menu into image files, from what the real
// commands print: Snapshots <aquaman command> <output folder>. Run against a
// home folder with made-up keys.
import AppKit
import SwiftUI

@testable import AquamanKit

@MainActor func draw(_ store: Store, _ name: String, menu: Bool = false, small: Bool = false) {
  for (look, suffix) in [(NSAppearance.Name.aqua, "light"), (.darkAqua, "dark")] {
    let size = NSSize(
      width: menu ? 340 : small ? 860 : 1100, height: menu ? 400 : small ? 520 : 720)
    let view = NSHostingView(
      rootView: Group { if menu { Menu(store: store) } else { MainWindow(store: store) } }
        .background(Color(nsColor: .windowBackgroundColor)))
    let window = NSWindow(
      contentRect: .init(origin: .init(x: -4000, y: -4000), size: size), styleMask: .borderless,
      backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.appearance = NSAppearance(named: look)
    window.contentView = view
    window.setContentSize(menu ? view.fittingSize : size)
    window.orderBack(nil)
    RunLoop.main.run(until: Date() + 0.4)
    view.layoutSubtreeIfNeeded()
    guard let bits = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
    view.cacheDisplay(in: view.bounds, to: bits)
    try? bits.representation(using: .png, properties: [:])?.write(
      to: URL(fileURLWithPath: "\(out)/\(name)-\(suffix).png"))
    window.close()
  }
  print(name, store.notice.map { "\($0.kind): \($0.text) \($0.fix ?? "")" } ?? "")
}

let out = CommandLine.arguments[2]
let memory = UserDefaults(suiteName: "sh.aquaman.snapshots")!
memory.removePersistentDomain(forName: "sh.aquaman.snapshots")
NSApplication.shared.setActivationPolicy(.accessory)
Motion.on = false
var finished = false
/// The screens before the command is there.
final class Nothing: Tool, Installer, @unchecked Sendable {
  var lack: Lack?
  var ends = false
  func run(_ args: [String]) async throws -> Reply { throw ToolError.missing }
  func path() async throws -> String { throw ToolError.missing }
  func lacks() -> Lack? { lack }
  func install() async -> Installed {
    while !ends { try? await Task.sleep(for: .milliseconds(20)) }
    return .failed("The download was interrupted.")
  }
  func stop() {}
  func getDeveloperTools() {}
}
Task { @MainActor in
  let nothing = Nothing()
  let first = Store(tool: nothing, installer: nothing, memory: memory, appVersion: "2.0.0")
  for (lack, name) in [
    (Lack.homebrew, "0-homebrew"), (.developerTools, "0-tools"), (nil, "0-install"),
  ] {
    nothing.lack = lack
    await first.refresh()
    draw(first, name)
  }
  draw(first, "0-menu", menu: true)
  let installing = Task { await first.install() }
  await Task.yield()
  draw(first, "0-installing")
  nothing.ends = true
  await installing.value
  draw(first, "0-failed")
  let store = Store(tool: CommandLineTool(path: CommandLine.arguments[1]), memory: memory)
  await store.open()
  await store.lookAround()
  draw(store, "1-first")
  store.chats = true
  await store.lookAround(again: true)
  draw(store, "2-overview")
  draw(store, "2-menu", menu: true)
  store.page = .keys
  for action in ["move", "code", "host", "stays"] {
    if let k = store.scan?.keys.first(where: { $0.action == action }) {
      store.selected = "f:\(k.ref)"
      draw(store, "3-\(action)")
    }
  }
  await store.move(store.scan!.keys.filter { $0.action == "move" })
  if let k = store.vault?.keys.first { store.selected = "v:\(k.id)" }
  draw(store, "4-moved")
  for a in store.agents ?? [] {
    store.page = .agent(a.name)
    draw(store, "5-\(a.name)")
  }
  if let a = store.agents?.first(where: { $0.hasSwitch }) {
    store.page = .agent(a.name)
    await store.check(a)
    draw(store, "6-checked")
    await store.setAccess(a, false)
    draw(store, "6-off")
  }
  if let a = store.agents?.first(where: { store.canConnect($0) }) {
    store.page = .agent(a.name)
    await store.prepare(a)
    draw(store, "6-connect")
  }
  await store.readVault()
  for v in store.vault?.vaults ?? [] {
    store.page = .vault(v.name)
    draw(store, "6-vault-\(v.name)")
  }
  store.page = .activity
  await store.lookAround()
  draw(store, "7-activity")
  store.page = .settings
  draw(store, "8-settings")
  store.page = .feedback
  draw(store, "8-feedback")
  store.page = .overview
  draw(store, "9-overview")
  draw(store, "9-small", small: true)
  draw(store, "9-menu", menu: true)
  finished = true
}
while !finished { RunLoop.main.run(until: Date() + 0.05) }
