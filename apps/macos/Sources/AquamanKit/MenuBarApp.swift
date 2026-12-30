import AppKit
import Combine
import SwiftUI

/// The icon in the menu bar, what opens from it, and the window.
@MainActor
public final class MenuBarApp: NSObject, NSApplicationDelegate, NSPopoverDelegate, NSWindowDelegate
{
  let store: Store
  var window: NSWindow?
  let popover = NSPopover()
  private(set) var item: NSStatusItem!
  private var watching: AnyCancellable?
  private(set) var timer: Timer?
  private var reading = false

  public init(store: Store) { self.store = store }

  public func applicationDidFinishLaunching(_ note: Notification) {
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
    watching = store.objectWillChange.receive(on: RunLoop.main).sink { [weak self] in
      self?.drawIcon()
    }
    store.attention = { [weak self] in self?.answer() }
    store.openWindow = { [weak self] in self?.open() }
    store.openAtLogin = { Outside.openAtLogin($0) }
    NSApp.mainMenu = Self.menu()
    Task { await store.open() }
    // Opened by hand, it shows itself: an icon in a full menu bar is easily missed.
    if !openedAtLogin { DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self.open() } }
    watch(every: 300)
  }

  /// Without one there is no Cmd-C, Cmd-V, Cmd-W or Cmd-Q.
  private static func menu() -> NSMenu {
    func sub(_ title: String, _ items: [(String, Selector, String)?]) -> NSMenuItem {
      let m = NSMenu(title: title)
      for i in items {
        if let (name, action, key) = i {
          m.addItem(withTitle: name, action: action, keyEquivalent: key)
        } else {
          m.addItem(.separator())
        }
      }
      let item = NSMenuItem()
      item.submenu = m
      return item
    }
    let all = NSMenu()
    all.addItem(
      sub(
        "Aquaman",
        [
          ("Hide Aquaman", #selector(NSApplication.hide(_:)), "h"), nil,
          ("Quit Aquaman", #selector(NSApplication.terminate(_:)), "q"),
        ]))
    all.addItem(
      sub(
        "Edit",
        [
          ("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"),
          ("Paste", #selector(NSText.paste(_:)), "v"),
          ("Select All", #selector(NSText.selectAll(_:)), "a"),
        ]))
    all.addItem(
      sub(
        "Window",
        [
          ("Close", #selector(NSWindow.performClose(_:)), "w"),
          ("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
        ]))
    all.addItem(
      sub(
        "Help",
        [
          ("Aquaman Help", #selector(help), "?"), nil, ("Feedback…", #selector(feedback), ""),
          ("Star on GitHub", #selector(star), ""),
        ]))
    return all
  }

  @objc func help() { Outside.open(Project.docs) }
  @objc func star() { Outside.open(Project.page) }
  @objc func feedback() {
    store.page = .feedback
    open()
  }

  private var openedAtLogin: Bool {
    guard let e = NSAppleEventManager.shared().currentAppleEvent, e.eventID == kAEOpenApplication
    else { return false }
    return e.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
  }

  private func drawIcon() {
    let waiting = store.todos.contains(where: \.urgent)
    item.button?.image = Mascot.image(
      pixel: 1.25, template: !waiting, faded: store.isOff, mark: waiting,
      dark: item.button?.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua)
    item.button?.setAccessibilityLabel(waiting ? "aquaman, needs you" : "aquaman")
  }

  /// The person's answer arrived: show it where they were.
  private func answer() { if window?.isVisible == true { open() } else { show() } }

  private func open() {
    popover.performClose(nil)
    if window == nil {
      let w = NSWindow(
        contentRect: .init(x: 0, y: 0, width: 1100, height: 720),
        styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
        backing: .buffered, defer: false)
      w.title = "Aquaman"
      w.titlebarAppearsTransparent = true
      w.titleVisibility = .hidden
      w.isReleasedWhenClosed = false
      w.contentViewController = NSHostingController(
        rootView: MainWindow(store: store).ignoresSafeArea())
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
    Outside.comeForward()
    if fresh {
      Task { await store.lookAround() }
      watch(every: 15)
    }
  }
  public func windowWillClose(_ note: Notification) {
    NSApp.setActivationPolicy(.accessory)
    watch(every: 300)
  }

  /// Reads what costs little: often while something is on screen, now and then for the icon.
  private func watch(every seconds: TimeInterval) {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { _ in
      Task { @MainActor in await self.readAgain() }
    }
  }
  func readAgain() async {
    guard store.busy == nil, !reading else { return }
    reading = true
    defer { reading = false }
    await store.refresh()
    guard window?.isVisible == true else { return }
    switch store.page {
    case .activity, .agent: await store.readActivity()
    default: break
    }
  }

  @objc func toggle() { if popover.isShown { popover.performClose(nil) } else { show() } }

  private func show() {
    guard !popover.isShown, let b = item.button else { return }
    Outside.comeForward()
    Outside.showMenu(popover, b)
  }

  public func popoverDidShow(_ note: Notification) {
    Task {
      await store.refresh()
      if store.agents == nil { await store.lookAround() }
    }
    watch(every: 15)
  }
  public func popoverDidClose(_ note: Notification) {
    if window?.isVisible != true { watch(every: 300) }
  }
  public func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
    open()
    return false
  }
}
