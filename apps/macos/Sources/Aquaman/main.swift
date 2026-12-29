import AppKit
import AquamanKit
import Combine
import ServiceManagement
import SwiftUI

@MainActor final class App: NSObject, NSApplicationDelegate, NSPopoverDelegate {
  // A build from the repository names its own command; a released one finds the installed one.
  let store = Store(tool: CommandLineTool(path: Bundle.main.object(forInfoDictionaryKey: "AquamanCommand") as? String))
  let popover = NSPopover()
  var item: NSStatusItem!
  var watching: AnyCancellable?
  var timer: Timer?

  func applicationDidFinishLaunching(_ note: Notification) {
    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    item.button?.target = self
    item.button?.action = #selector(toggle)
    item.button?.setAccessibilityLabel("aquaman")
    drawIcon()
    let host = NSHostingController(rootView: Panel(store: store))
    host.sizingOptions = .preferredContentSize
    popover.contentViewController = host
    popover.behavior = .transient
    popover.delegate = self
    watching = store.objectWillChange.receive(on: RunLoop.main).sink { [weak self] in self?.drawIcon() }
    store.attention = { [weak self] in self?.show() }
    store.openAtLogin = { on in
      do { if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } } catch { NSLog("aquaman: open at login: \(error.localizedDescription)") }
    }
    Task { await store.open() }
    // Opened by hand, it shows itself: an icon in a full menu bar is easily missed.
    if !openedAtLogin { DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self.show() } }
  }

  private var openedAtLogin: Bool {
    guard let e = NSAppleEventManager.shared().currentAppleEvent, e.eventID == kAEOpenApplication else { return false }
    return e.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
  }

  private func drawIcon() { item.button?.image = Mascot.image(pixel: 1.25, template: true, faded: store.isOff) }

  @objc func toggle() { if popover.isShown { popover.performClose(nil) } else { show() } }

  private func show() {
    guard !popover.isShown, let b = item.button else { return }
    NSApp.activate(ignoringOtherApps: true)
    popover.show(relativeTo: b.bounds, of: b, preferredEdge: .minY)
    popover.contentViewController?.view.window?.makeKey()
  }

  func popoverDidShow(_ note: Notification) {
    Task { await store.refresh() }
    timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
      Task { @MainActor in if self.store.busy == nil { await self.store.refresh() } }
    }
  }
  func popoverDidClose(_ note: Notification) { timer?.invalidate(); timer = nil }
  func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool { show(); return false }
}

let app = NSApplication.shared
// One icon per person: a second start brings the first one forward.
if let id = Bundle.main.bundleIdentifier, let other = NSRunningApplication.runningApplications(withBundleIdentifier: id).first(where: { $0 != .current }) {
  if let url = other.bundleURL { NSWorkspace.shared.openApplication(at: url, configuration: .init()) { _, _ in exit(0) }; RunLoop.main.run(until: Date() + 3) }
  exit(0)
}
app.setActivationPolicy(.accessory)
let delegate = MainActor.assumeIsolated { App() }
app.delegate = delegate
app.run()
