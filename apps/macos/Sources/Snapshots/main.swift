// Draws the panel's screens into image files, from what the real commands
// print: Snapshots <aquaman command> <output folder>. Run by make-snapshots.sh
// against a home folder with made-up keys.
import AppKit
import AquamanKit
import SwiftUI

@MainActor func draw(_ store: Store, _ name: String) {
  for (look, suffix) in [(NSAppearance.Name.aqua, "light"), (.darkAqua, "dark")] {
    let view = NSHostingView(rootView: Panel(store: store).background(Color(nsColor: .windowBackgroundColor)))
    view.appearance = NSAppearance(named: look)
    let window = NSWindow(contentRect: .init(x: -4000, y: -4000, width: 380, height: 400), styleMask: .borderless, backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.appearance = view.appearance
    window.contentView = view
    window.setContentSize(view.fittingSize)
    window.orderBack(nil)
    RunLoop.main.run(until: Date() + 0.4)
    window.setContentSize(view.fittingSize)
    view.layoutSubtreeIfNeeded()
    guard let bits = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(view.bounds.width * 2), pixelsHigh: Int(view.bounds.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return }
    bits.size = view.bounds.size
    view.cacheDisplay(in: view.bounds, to: bits)
    try? bits.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(out)/\(name)-\(suffix).png"))
    window.close()
  }
  print(name, store.notice.map { "\($0.kind): \($0.text)" } ?? "")
}

let out = CommandLine.arguments[2]
let memory = UserDefaults(suiteName: "sh.aquaman.snapshots")!
memory.removePersistentDomain(forName: "sh.aquaman.snapshots")
NSApplication.shared.setActivationPolicy(.accessory)
var finished = false
Task { @MainActor in
  let store = Store(tool: CommandLineTool(path: CommandLine.arguments[1]), memory: memory)
  await store.open()
  draw(store, "1-first")
  store.chats = true
  await store.look()
  draw(store, "2-found")
  for action in ["move", "code", "host", "stays"] {
    if let k = store.scan?.keys.first(where: { $0.action == action }) { store.screen = .found(k.ref); draw(store, "3-\(action)") }
  }
  if let k = store.scan?.keys.first(where: { $0.action == nil }) { store.screen = .found(k.ref); draw(store, "3-chat") }
  store.screen = .home
  await store.move(store.scan!.keys.filter { $0.action == "move" })
  draw(store, "4-moved")
  if let k = store.vault?.keys.first {
    store.screen = .vault(k.id); draw(store, "5-vault")
    await store.replace(k); draw(store, "6-replaced")
    await store.restore(k); draw(store, "7-restored")
  }
  store.notice = nil; store.screen = .settings
  draw(store, "8-settings")
  finished = true
}
while !finished { RunLoop.main.run(until: Date() + 0.05) }
