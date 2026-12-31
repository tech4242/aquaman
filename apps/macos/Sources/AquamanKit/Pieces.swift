import AppKit
import ServiceManagement
import SwiftUI

struct NoticeView: View {
  let notice: Notice
  let inTerminal: () -> Void
  let close: () -> Void
  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      Image(
        systemName: notice.kind == .done
          ? "checkmark.circle.fill"
          : notice.kind == .info ? "info.circle.fill" : "exclamationmark.triangle.fill"
      )
      .foregroundStyle(
        notice.kind == .done ? Color.green : notice.kind == .info ? Color.secondary : Color.orange)
      VStack(alignment: .leading, spacing: 5) {
        Text(notice.text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        if let fix = notice.fix {
          HStack(alignment: .top) {
            Text(fix).font(.system(size: 11, design: notice.isCommand ? .monospaced : .default))
              .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
            Spacer(minLength: 4)
            if notice.isCommand { CopyButton("Copy", fix) }
            if notice.isForTerminal {
              Button("Open in Terminal", action: inTerminal).buttonStyle(.borderedProminent)
            }
          }
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
      IconButton("xmark", "Close", action: close)
    }.padding(10).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9))
  }
}

struct Section<C: View>: View {
  let title: String
  @ViewBuilder let content: C
  init(_ title: String, @ViewBuilder content: () -> C) {
    self.title = title
    self.content = content()
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(title).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
        .accessibilityAddTraits(.isHeader)
      content
    }
  }
}

struct Card<C: View>: View {
  @ViewBuilder var content: C
  var body: some View {
    content.frame(maxWidth: .infinity, alignment: .leading)
      .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 9))
  }
}

struct Rows<T: Identifiable, C: View>: View {
  let items: [T]
  let row: (T) -> C
  init(_ items: [T], @ViewBuilder row: @escaping (T) -> C) {
    self.items = items
    self.row = row
  }
  var body: some View {
    Card {
      VStack(spacing: 0) {
        ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
          if i > 0 { Divider().padding(.leading, 11) }
          row(item)
        }
      }
    }
  }
}

struct Dot: View {
  let color: Color
  init(_ color: Color) { self.color = color }
  var body: some View { Circle().fill(color).frame(width: 7, height: 7) }
}

struct Row: View {
  let title: String, detail: String, dot: Color
  var note: String? = nil
  let open: (() -> Void)?
  @State private var over = false
  var body: some View {
    if let open {
      Button(action: open) { line }.buttonStyle(.plain).onHover { over = $0 }
    } else {
      line.accessibilityElement(children: .combine)
    }
  }
  private var line: some View {
    HStack(spacing: 10) {
      Dot(dot)
      VStack(alignment: .leading, spacing: 1) {
        Text(title).font(.system(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.middle)
        Small(detail).lineLimit(1).truncationMode(.middle)
      }
      Spacer(minLength: 4)
      if let note { Text(note).foregroundStyle(.secondary) }
      if open != nil {
        Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
          .foregroundStyle(.tertiary)
      }
    }.padding(.horizontal, 11).padding(.vertical, 7).contentShape(Rectangle()).background(
      over ? Color.primary.opacity(0.05) : .clear)
  }
}

/// A line with a title in bold, a word on it, and what can be done at its end.
struct Line<C: View>: View {
  let title: String, detail: String, dot: Color?
  @ViewBuilder let end: C
  init(_ title: String, _ detail: String, dot: Color? = nil, @ViewBuilder end: () -> C) {
    self.title = title
    self.detail = detail
    self.dot = dot
    self.end = end()
  }
  var body: some View {
    HStack(spacing: 11) {
      if let dot { Dot(dot) }
      VStack(alignment: .leading, spacing: 1) {
        Text(title).font(.system(size: 13, weight: .semibold)).fixedSize(
          horizontal: false, vertical: true)
        Small(detail)
      }
      Spacer(minLength: 8)
      end
    }
  }
}

/// A switch with a word on what it does.
struct Switch: View {
  let title: String, detail: String
  @Binding var isOn: Bool
  init(_ title: String, _ detail: String, isOn: Binding<Bool>) {
    self.title = title
    self.detail = detail
    _isOn = isOn
  }
  var body: some View {
    Toggle(isOn: $isOn) {
      VStack(alignment: .leading, spacing: 1) {
        Text(title)
        Small(detail)
      }.frame(maxWidth: .infinity, alignment: .leading)
    }.toggleStyle(.switch).accessibilityLabel(title)
  }
}

struct Title: View {
  let text: String, detail: String?
  init(_ text: String, _ detail: String?) {
    self.text = text
    self.detail = detail
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(text).font(.system(size: 17, weight: .bold)).lineLimit(1).truncationMode(.middle)
      if let detail { Text(detail).foregroundStyle(.secondary) }
    }
  }
}

struct Small: View {
  let text: String
  init(_ text: String) { self.text = text }
  var body: some View {
    Text(text).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(
      horizontal: false, vertical: true)
  }
}

struct Main: View {
  let title: String
  @ObservedObject var store: Store
  let go: () async -> Void
  init(_ title: String, _ store: Store, go: @escaping () async -> Void) {
    self.title = title
    self.store = store
    self.go = go
  }
  var body: some View {
    Button {
      Task { await go() }
    } label: {
      Text(title).frame(maxWidth: .infinity)
    }
    .buttonStyle(.borderedProminent).controlSize(.large).disabled(store.busy != nil)
  }
}

struct IconButton: View {
  let symbol: String, label: String, action: () -> Void
  init(_ symbol: String, _ label: String, action: @escaping () -> Void) {
    self.symbol = symbol
    self.label = label
    self.action = action
  }
  var body: some View {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 12)).foregroundStyle(.secondary).frame(
        width: 20, height: 20
      ).contentShape(Rectangle())
    }
    .buttonStyle(.plain).help(label).accessibilityLabel(label)
  }
}

struct CopyButton: View {
  let title: String, text: String, main: Bool
  @State private var done = false
  init(_ title: String, _ text: String, main: Bool = false) {
    self.title = title
    self.text = text
    self.main = main
  }
  var body: some View {
    let button = Button {
      Outside.copy(text)
      done = true
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { done = false }
    } label: {
      Text(done ? "Copied" : title).frame(maxWidth: main ? .infinity : nil)
    }
    if main {
      button.buttonStyle(.borderedProminent).controlSize(.large)
    } else {
      button.controlSize(.small)
    }
  }
}

/// What reaches beyond this app's own window, in one place: a test puts its own in.
@MainActor enum Outside {
  static var copy: (String) -> Void = {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString($0, forType: .string)
  }
  static var reveal: ([String]) -> Void = { files in
    NSWorkspace.shared.activateFileViewerSelecting(files.map { URL(fileURLWithPath: $0) })
  }
  static var open: (URL) -> Void = { NSWorkspace.shared.open($0) }
  static var quit: () -> Void = { NSApp.terminate(nil) }
  static var comeForward: () -> Void = { NSApp.activate(ignoringOtherApps: true) }
  static var inDock: (Bool) -> Void = { NSApp.setActivationPolicy($0 ? .regular : .accessory) }
  /// Whether macOS really shows it depends on the menu bar being visible.
  static var showMenu: (NSPopover, NSView) -> Void = { menu, icon in
    menu.show(relativeTo: icon.bounds, of: icon, preferredEdge: .minY)
    menu.contentViewController?.view.window?.makeKey()
  }
  static var openAtLogin: (Bool) -> Void = { on in
    do {
      if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
    } catch { NSLog("aquaman: open at login: \(error.localizedDescription)") }
  }
}

struct ChatSwitch: View {
  @ObservedObject var store: Store
  var body: some View {
    Switch(
      "Look in AI chats too", "For keys you typed to an agent on this Mac.", isOn: $store.chats
    ).help("Claude Code, Codex, OpenClaw, Antigravity and Copilot CLI").onChange(of: store.chats) {
      if store.scan != nil { Task { await store.look() } }
    }
  }
}

/// Whether anything moves. Off in tests and pictures, whose windows nobody watches.
@MainActor enum Motion {
  static var on = true
}

/// How long the window waits in silence before it says what may be holding things up.
@MainActor enum Patience {
  static var seconds = 8.0
  /// Between two looks whether the proxy runs in its terminal window.
  static var terminal = 2.0
}

/// A part of the page that comes in when the page opens, one shortly after the other.
struct Arrive: ViewModifier {
  let place: Int
  init(_ place: Int) { self.place = place }
  @Environment(\.accessibilityReduceMotion) private var still
  @State private var here = false
  func body(content: Content) -> some View {
    let shown = here || still || !Motion.on
    content.opacity(shown ? 1 : 0).offset(y: shown ? 0 : 10)
      .animation(.easeOut(duration: 0.35).delay(0.12 * Double(place)), value: shown)
      .onAppear { here = true }
  }
}
