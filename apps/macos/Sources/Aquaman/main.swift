import AppKit
import AquamanKit
import Combine
import ServiceManagement
import SwiftUI

@MainActor final class App: NSObject, NSApplicationDelegate, NSPopoverDelegate, NSWindowDelegate {
  // A build from the repository names its own command; a released one finds the installed one.
  let store = Store(tool: CommandLineTool(path: Bundle.main.object(forInfoDictionaryKey: "AquamanCommand") as? String,
                                          bundled: Bundle.main.resourceURL?.appendingPathComponent("engine/bin/aquaman").path),
                    appVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
  var window: NSWindow?
  let popover = NSPopover()
  var item: NSStatusItem!
  var watching: AnyCancellable?
  var timer: Timer?
  private var reading = false

  func applicationDidFinishLaunching(_ note: Notification) {
    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    item.button?.target = self
    item.button?.action = #selector(toggle)
    item.button?.setAccessibilityLabel("aquaman")
    drawIcon()
    let host = NSHostingController(rootView: Menu(store: store))
    host.sizingOptions = .preferredContentSize
    popover.contentViewController = host
    popover.behavior = .transient
    popover.delegate = self
    watching = store.objectWillChange.receive(on: RunLoop.main).sink { [weak self] in self?.drawIcon() }
    store.attention = { [weak self] in self?.answer() }
    store.openWindow = { [weak self] in self?.open() }
    store.openAtLogin = { on in
      do { if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } } catch { NSLog("aquaman: open at login: \(error.localizedDescription)") }
    }
    NSApp.mainMenu = Self.menu()
    Task { await store.open() }
    // Opened by hand, it shows itself: an icon in a full menu bar is easily missed.
    if !openedAtLogin { DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self.open() } }
    watch(every: 300)
  }

  /** Without one there is no Cmd-C, Cmd-V, Cmd-W or Cmd-Q. */
  private static func menu() -> NSMenu {
    func sub(_ title: String, _ items: [(String, Selector, String)?]) -> NSMenuItem {
      let m = NSMenu(title: title)
      for i in items { if let (name, action, key) = i { m.addItem(withTitle: name, action: action, keyEquivalent: key) } else { m.addItem(.separator()) } }
      let item = NSMenuItem(); item.submenu = m
      return item
    }
    let all = NSMenu()
    all.addItem(sub("Aquaman", [("Hide Aquaman", #selector(NSApplication.hide(_:)), "h"), nil, ("Quit Aquaman", #selector(NSApplication.terminate(_:)), "q")]))
    all.addItem(sub("Edit", [("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")]))
    all.addItem(sub("Window", [("Close", #selector(NSWindow.performClose(_:)), "w"), ("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")]))
    return all
  }

  private var openedAtLogin: Bool {
    guard let e = NSAppleEventManager.shared().currentAppleEvent, e.eventID == kAEOpenApplication else { return false }
    return e.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
  }

  private func drawIcon() {
    let waiting = store.todos.contains(where: \.urgent)
    item.button?.image = Mascot.image(pixel: 1.25, template: !waiting, faded: store.isOff, mark: waiting, dark: item.button?.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua)
    item.button?.setAccessibilityLabel(waiting ? "aquaman, needs you" : "aquaman")
  }

  /** The person's answer arrived: show it where they were. */
  private func answer() { if window?.isVisible == true { open() } else { show() } }

  private func open() {
    popover.performClose(nil)
    if window == nil {
      let w = NSWindow(contentRect: .init(x: 0, y: 0, width: 1100, height: 720), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
      w.title = "Aquaman"
      w.titlebarAppearsTransparent = true
      w.titleVisibility = .hidden
      w.isReleasedWhenClosed = false
      w.contentViewController = NSHostingController(rootView: MainWindow(store: store).ignoresSafeArea())
      w.setContentSize(.init(width: 1100, height: 720))
      w.center()
      w.setFrameAutosaveName("main")
      w.delegate = self
      window = w
    }
    // With a window it is an app like others: in the Dock and among the open ones.
    NSApp.setActivationPolicy(.regular)
    let fresh = window?.isVisible != true
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if fresh { Task { await store.lookAround() }; watch(every: 15) }
  }
  func windowWillClose(_ note: Notification) { NSApp.setActivationPolicy(.accessory); watch(every: 300) }

  /** Reads what costs little: often while something is on screen, now and then for the icon. */
  private func watch(every seconds: TimeInterval) {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { _ in
      Task { @MainActor in
        guard self.store.busy == nil, !self.reading else { return }
        self.reading = true; defer { self.reading = false }
        await self.store.refresh()
        guard self.window?.isVisible == true else { return }
        switch self.store.page { case .activity, .agent: await self.store.readActivity(); default: break }
      }
    }
  }

  @objc func toggle() { if popover.isShown { popover.performClose(nil) } else { show() } }

  private func show() {
    guard !popover.isShown, let b = item.button else { return }
    NSApp.activate(ignoringOtherApps: true)
    popover.show(relativeTo: b.bounds, of: b, preferredEdge: .minY)
    popover.contentViewController?.view.window?.makeKey()
  }

  func popoverDidShow(_ note: Notification) {
    Task { await store.refresh(); if store.agents == nil { await store.lookAround() } }
    watch(every: 15)
  }
  func popoverDidClose(_ note: Notification) { if window?.isVisible != true { watch(every: 300) } }
  func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool { open(); return false }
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
