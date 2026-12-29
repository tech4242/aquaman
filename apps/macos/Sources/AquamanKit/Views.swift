import AppKit
import SwiftUI

public struct Panel: View {
  @ObservedObject var store: Store
  /** How tall the list may get before it scrolls. */
  let tallest: CGFloat
  public init(store: Store, tallest: CGFloat = 520) { self.store = store; self.tallest = tallest }

  public var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      header
      if let n = store.notice { NoticeView(notice: n) { store.notice = nil }.padding(.horizontal, 14).padding(.bottom, 10) }
      ViewThatFits(in: .vertical) {
        content
        ScrollView { content }
      }.frame(maxHeight: tallest)
      if let b = store.busy ?? (store.scanning && store.scan != nil ? "Looking again…" : nil) {
        Divider()
        HStack(spacing: 8) { ProgressView().controlSize(.small); Text(b).font(.callout).foregroundStyle(.secondary) }
          .padding(.horizontal, 14).padding(.vertical, 9)
      }
    }
    .frame(width: 380, alignment: .leading)
  }

  @ViewBuilder private var header: some View {
    HStack(spacing: 8) {
      if store.screen == .home {
        Image(nsImage: Mascot.image(pixel: 1.5)).accessibilityHidden(true)
        Text("aquaman").font(.system(size: 13, weight: .semibold))
      } else {
        Button { store.screen = .home } label: { Label("Keys", systemImage: "chevron.left").font(.system(size: 13)) }.buttonStyle(.link)
      }
      Spacer()
      if store.screen != .settings {
        if store.scan != nil && store.screen == .home {
          IconButton("arrow.clockwise", "Look again") { Task { await store.look() } }.disabled(store.scanning || store.busy != nil)
        }
        IconButton("gearshape", "Settings") { store.screen = .settings }
      }
    }.padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 10)
  }

  @ViewBuilder private var content: some View {
    VStack(alignment: .leading, spacing: 14) {
      switch store.screen {
      case .home: Home(store: store)
      case .found(let ref): if let k = store.found(ref) { FoundDetail(store: store, key: k) }
      case .vault(let id): if let k = store.stored(id) { VaultDetail(store: store, key: k) }
      case .settings: SettingsView(store: store)
      }
    }.padding(.horizontal, 14).padding(.bottom, 14).frame(maxWidth: .infinity, alignment: .leading)
  }
}

// MARK: home

struct Home: View {
  @ObservedObject var store: Store

  var body: some View {
    if store.isOff {
      Card { VStack(alignment: .leading, spacing: 8) {
        Text("aquaman is not running").font(.system(size: 13, weight: .semibold))
        Small("Apps whose keys are in your vault cannot reach their services until it is.")
        Button("Start") { Task { await store.start() } }.buttonStyle(.borderedProminent)
      }.padding(12) }
    }
    if store.running, let problem = store.vault?.error {
      Card { VStack(alignment: .leading, spacing: 8) {
        Text(problem).font(.system(size: 13, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
        if store.vault?.fix == "aquaman start" { Button("Start again") { Task { await store.start() } }.buttonStyle(.borderedProminent) }
        else if let fix = store.vault?.fix {
          let step = Notice(.problem, "", fix: fix).fix!
          HStack(alignment: .top) { Small(step); Spacer(minLength: 4); CopyButton("Copy", step) }
        }
      }.padding(12) }
    }
    if let scan = store.scan { results(scan) } else { first }
    if let agents = store.vault?.agents, !agents.isEmpty {
      Section("In your vault, for your agents") {
        Rows(agents) { a in Row(title: lastPart(a.name), detail: "\(a.called) · \(usage(a.last_used, a.uses_today))", dot: .green, open: nil) }
      }
    }
    if let keys = store.vault?.keys, !keys.isEmpty {
      Section("In your vault, for your projects") {
        Rows(keys) { k in
          Row(title: k.name, detail: k.state == "ok" ? "\(k.project) · \(usage(k.last_used, k.uses_today))" : k.state == "gone" ? "\(k.project) · its file is not there" : k.state == "ended" ? "\(k.project) · access ended" : "\(k.project) · its file was changed",
              dot: k.state == "ok" ? .green : k.state == "ended" ? .secondary : .orange) { store.screen = .vault(k.id) }
        }
      }
    }
  }

  @ViewBuilder private var first: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("Which keys are lying around?").font(.system(size: 20, weight: .bold))
      Text("aquaman looks for API keys in plain text in your projects and agent settings. It only reads, and nothing leaves this Mac.")
        .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
    ChatSwitch(store: store)
    if store.scanning {
      HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Looking through your projects…").foregroundStyle(.secondary) }.frame(height: 28)
    } else {
      Button { Task { await store.look() } } label: { Text("Look for keys").frame(maxWidth: .infinity) }
        .buttonStyle(.borderedProminent).controlSize(.large)
    }
  }

  @ViewBuilder private func results(_ scan: ScanReply) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(scan.keys.isEmpty ? "No keys in plain text" : "\(plural(scan.keys.count, "key")) in plain text").font(.system(size: 20, weight: .bold))
      Text("Looked at \(plural(scan.files, "file")) in \(plural(scan.projects, "project"))\(scan.chats > 0 ? " and \(plural(scan.chats, "chat"))" : "").").foregroundStyle(.secondary)
    }
    let ready = store.keys("move")
    if !ready.isEmpty {
      Section("Can move to your vault now") {
        found(ready, .orange)
        Button { Task { await store.move(ready) } } label: { Text(ready.count == 1 ? "Move it to your vault" : "Move \(ready.count) keys to your vault").frame(maxWidth: .infinity) }
          .buttonStyle(.borderedProminent).controlSize(.large).disabled(store.busy != nil).padding(.top, 2)
      }
    }
    group("In an agent's settings", store.keys("host"), .orange)
    group("Can move after a small change to the code", store.keys("code"), .orange)
    group("Only in AI chats: make a new key", store.onlyInChats, .red)
    group("Stays in its file for now", store.keys("stays"), .secondary)
    if !scan.unread.denied.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        Small("macOS did not let aquaman open \(scan.unread.denied.prefix(3).map(tilde).joined(separator: ", ")).")
        Button("Open Privacy settings") { open("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders") }.controlSize(.small)
      }
    }
    if scan.unread.time { Small("There was more to look at than fits one search. In a terminal, name a folder: aquaman scan <folder>") }
  }

  @ViewBuilder private func group(_ title: String, _ keys: [FoundKey], _ dot: Color) -> some View {
    if !keys.isEmpty { Section(title) { found(keys, dot) } }
  }
  private func found(_ keys: [FoundKey], _ dot: Color) -> some View {
    Rows(keys) { k in
      Row(title: k.places.first?.name.map(lastPart) ?? k.label, detail: whereItIs(k), dot: k.replace ? .red : dot) { store.screen = .found(k.ref) }
    }
  }
  private func whereItIs(_ k: FoundKey) -> String {
    let p = k.places[0]
    let place = p.where == "chat" ? plural(k.places.count, "chat") : p.project.map { "\($0)/\((p.file as NSString).lastPathComponent)" } ?? tilde(p.file)
    let more = p.where == "chat" ? 0 : k.places.count - 1
    return "\(k.label == p.name || p.name == nil ? "" : "\(k.label) · ")\(place)\(more > 0 ? " and \(plural(more, "more place"))" : "")"
  }
}

/** A setting's path is long; its last two parts say what it is. */
func lastPart(_ name: String) -> String {
  let parts = name.split(separator: ".")
  return parts.count > 2 ? parts.suffix(2).joined(separator: ".") : name
}

// MARK: one key that was found

struct FoundDetail: View {
  @ObservedObject var store: Store
  let key: FoundKey

  var body: some View {
    Title(key.label, key.tail.map { "ends in \($0)" })
    switch key.action {
    case "move":
      Text("Your vault gets the key. The file gets a local token in its place, which works only on this Mac and only while aquaman runs. The app needs no change.").fixedSize(horizontal: false, vertical: true)
      if let c = key.change { BeforeAfter(file: key.places.first?.file ?? "", change: c) }
      Main("Move to your vault", store) { await store.move([key]) }
    case "code":
      Text("The app has to be told where to send its requests, in its code. Give this to your coding agent, then look again.").fixedSize(horizontal: false, vertical: true)
      if let r = key.request {
        Card { Text(r).font(.system(size: 11, design: .monospaced)).textSelection(.enabled).padding(10) }
        CopyButton("Copy for your agent", r, main: true)
      }
    case "host":
      if let w = key.why { Text(w).fixedSize(horizontal: false, vertical: true) }
      if Store.hostArguments(key.command) != nil { Main("Move to your vault", store) { await store.moveHost(key) } }
      else if let c = key.command { CopyButton("Copy the command", c, main: true) }
    default:
      if let w = key.why { Text(w).fixedSize(horizontal: false, vertical: true) }
    }
    if key.replace {
      Text(key.action == nil
        ? "You wrote this key into a chat, so it is in that chat's history. Make a new key at \(key.label) and delete this one there."
        : "It is also in \(plural(key.chats.count, "AI chat")). " + (key.action == "move" || key.action == "code"
            ? "Once it is moved, make a new key at \(key.label), enter it here with Replace, and delete the old one there."
            : "Make a new key at \(key.label), put it where this one is used, and delete this one there."))
        .fixedSize(horizontal: false, vertical: true)
    }
    Section(key.places.count == 1 ? "Found in" : "Found in \(key.places.count) places") {
      Rows(Array(key.places.prefix(8).enumerated()).map { Numbered(id: $0.offset, value: $0.element) }) { p in PlaceRow(place: p.value) }
      if key.places.count > 8 { Small("and \(key.places.count - 8) more") }
    }
  }
}

/** What the file says now, and what it will say. */
struct BeforeAfter: View {
  let file: String
  let change: Change
  var body: some View {
    Section((file as NSString).lastPathComponent + ", before and after") {
      Card { VStack(alignment: .leading, spacing: 5) {
        ForEach(change.before, id: \.self) { line("−", $0, .red) }
        ForEach(change.after, id: \.self) { line("+", $0, .green) }
      }.padding(10).frame(maxWidth: .infinity, alignment: .leading) }
      Small("Every other line stays as it is. The new value works only on this Mac, only for this service, and only while aquaman runs.")
    }
  }
  private func line(_ sign: String, _ text: String, _ color: Color) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 7) {
      Text(sign).foregroundStyle(color)
      Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }.font(.system(size: 11, design: .monospaced))
  }
}

struct Numbered<T>: Identifiable { var id: Int; var value: T }

struct PlaceRow: View {
  let place: KeyPlace
  var body: some View {
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 1) {
        Text(tilde(place.file) + (place.line.map { ":\($0)" } ?? "")).font(.system(size: 11.5)).lineLimit(1).truncationMode(.middle).help(place.file)
        Small([place.name, place.where == "chat" ? "AI chat" : nil, place.days < 1 ? "changed today" : "changed \(plural(place.days, "day")) ago"].compactMap { $0 }.joined(separator: " · ")).lineLimit(1)
      }
      Spacer(minLength: 4)
      IconButton("folder", "Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: place.file)]) }
    }.padding(.horizontal, 11).padding(.vertical, 7)
  }
}

// MARK: one key in the vault

struct VaultDetail: View {
  @ObservedObject var store: Store
  let key: VaultKey
  @State private var ending = false

  var body: some View {
    Title(key.name, "\(key.project) · \(usage(key.last_used, key.uses_today))")
    if key.state != "ok" {
      Text(key.state == "ended" ? "\(key.project) can no longer use this key. You can put it back into \(tilde(key.file)) as plain text, or take it off this list."
        : key.state == "gone" ? "\(tilde(key.file)) is not there. If you moved the folder, it goes on working from its new place. If you deleted it, end its access." : "The file no longer holds the local token, so the project may be using another key.").fixedSize(horizontal: false, vertical: true)
    } else {
      Text("\(tilde(key.file)) holds a local token. aquaman adds the real key to each request and writes it down.").fixedSize(horizontal: false, vertical: true)
    }
    HStack {
      if key.state != "ended" { Button("Replace key…") { Task { await store.replace(key) } }.buttonStyle(.borderedProminent) }
      if key.state != "gone" { Button("Put back in file…") { Task { await store.restore(key) } } }
      Spacer()
      if key.state == "ended" { Button("Take off the list") { Task { await store.revoke(key) } } }
      else { Button("End access", role: .destructive) { ending = true } }
    }.disabled(store.busy != nil)
    if ending {
      Card { VStack(alignment: .leading, spacing: 8) {
        Text("\(key.project) stops working with this key at once. The key stays in your vault.").fixedSize(horizontal: false, vertical: true)
        HStack { Button("End access", role: .destructive) { ending = false; Task { await store.revoke(key) } }; Button("Cancel") { ending = false } }
      }.padding(12) }
    }
    let mine = (store.vault?.recent ?? []).filter { $0.caller == "project:\(key.project)" && $0.service == key.service }.prefix(6)
    if !mine.isEmpty {
      Section("Last requests") {
        Rows(mine.enumerated().map { Numbered(id: $0.offset, value: $0.element) }) { u in
          HStack {
            Text("\(u.value.method) \(u.value.path)").font(.system(size: 11, design: .monospaced)).lineLimit(1).truncationMode(.middle)
            Spacer()
            Text("\(u.value.status)").font(.system(size: 11, design: .monospaced)).foregroundStyle(u.value.status < 400 ? Color.secondary : Color.red)
          }.padding(.horizontal, 11).padding(.vertical, 6)
        }
      }
    }
  }
}

// MARK: settings

struct SettingsView: View {
  @ObservedObject var store: Store
  static let vaults = ["keychain": "macOS Keychain", "1password": "1Password", "bitwarden": "Bitwarden", "vault": "HashiCorp Vault", "keepassxc": "KeePassXC", "keeper": "Keeper", "encrypted-file": "Encrypted file"]

  var body: some View {
    Card { VStack(alignment: .leading, spacing: 0) {
      line("Vault", store.vault.map { Self.vaults[$0.backend] ?? $0.backend } ?? "–")
      Divider()
      line("aquaman", store.vault.map { "\($0.version), \($0.daemon.running ? "running" : "not running")" } ?? "not found")
    } }
    Toggle(isOn: Binding(get: { store.vault?.daemon.starts_at_login ?? false }, set: { on in Task { await store.setLogin(on) } })) {
      VStack(alignment: .leading, spacing: 1) { Text("Start at login"); Small("Apps whose keys are in your vault need aquaman running.") }.frame(maxWidth: .infinity, alignment: .leading)
    }.toggleStyle(.switch).disabled(store.busy != nil || store.vault == nil)
    ChatSwitch(store: store)
    HStack {
      Button("Help") { open("https://aquaman.sh/docs") }
      Spacer()
      Button("Quit") { NSApp.terminate(nil) }
    }
    Small("Quitting closes this menu. aquaman goes on working for your apps.")
  }
  private func line(_ a: String, _ b: String) -> some View {
    HStack { Text(a); Spacer(); Text(b).foregroundStyle(.secondary) }.padding(.horizontal, 11).padding(.vertical, 8)
  }
}

struct ChatSwitch: View {
  @ObservedObject var store: Store
  var body: some View {
    Toggle(isOn: $store.chats) {
      VStack(alignment: .leading, spacing: 1) { Text("Look in AI chats too"); Small("Your messages to Claude Code and Codex on this Mac.") }.frame(maxWidth: .infinity, alignment: .leading)
    }.toggleStyle(.switch)
  }
}

// MARK: pieces

struct NoticeView: View {
  let notice: Notice
  let close: () -> Void
  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      Image(systemName: notice.kind == .done ? "checkmark.circle.fill" : notice.kind == .info ? "info.circle.fill" : "exclamationmark.triangle.fill")
        .foregroundStyle(notice.kind == .done ? Color.green : notice.kind == .info ? Color.secondary : Color.orange)
      VStack(alignment: .leading, spacing: 5) {
        Text(notice.text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        if let fix = notice.fix {
          HStack(alignment: .top) {
            Text(fix).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Spacer(minLength: 4)
            CopyButton("Copy", fix)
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
  init(_ title: String, @ViewBuilder content: () -> C) { self.title = title; self.content = content() }
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(title).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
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
  init(_ items: [T], @ViewBuilder row: @escaping (T) -> C) { self.items = items; self.row = row }
  var body: some View {
    Card { VStack(spacing: 0) { ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
      if i > 0 { Divider().padding(.leading, 11) }
      row(item)
    } } }
  }
}

struct Row: View {
  let title: String, detail: String, dot: Color
  let open: (() -> Void)?
  @State private var over = false
  var body: some View {
    Button { open?() } label: {
      HStack(spacing: 10) {
        Circle().fill(dot).frame(width: 7, height: 7)
        VStack(alignment: .leading, spacing: 1) {
          Text(title).font(.system(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.middle)
          Small(detail).lineLimit(1).truncationMode(.middle)
        }
        Spacer(minLength: 4)
        if open != nil { Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(.tertiary) }
      }.padding(.horizontal, 11).padding(.vertical, 7).contentShape(Rectangle()).background(over && open != nil ? Color.primary.opacity(0.05) : .clear)
    }.buttonStyle(.plain).onHover { over = $0 }
  }
}

struct Title: View {
  let text: String, detail: String?
  init(_ text: String, _ detail: String?) { self.text = text; self.detail = detail }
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
  var body: some View { Text(text).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
}

struct Main: View {
  let title: String
  @ObservedObject var store: Store
  let go: () async -> Void
  init(_ title: String, _ store: Store, go: @escaping () async -> Void) { self.title = title; self.store = store; self.go = go }
  var body: some View {
    Button { Task { await go() } } label: { Text(title).frame(maxWidth: .infinity) }
      .buttonStyle(.borderedProminent).controlSize(.large).disabled(store.busy != nil)
  }
}

struct IconButton: View {
  let symbol: String, label: String, action: () -> Void
  init(_ symbol: String, _ label: String, action: @escaping () -> Void) { self.symbol = symbol; self.label = label; self.action = action }
  var body: some View {
    Button(action: action) { Image(systemName: symbol).font(.system(size: 12)).foregroundStyle(.secondary).frame(width: 20, height: 20).contentShape(Rectangle()) }
      .buttonStyle(.plain).help(label).accessibilityLabel(label)
  }
}

struct CopyButton: View {
  let title: String, text: String, main: Bool
  @State private var done = false
  init(_ title: String, _ text: String, main: Bool = false) { self.title = title; self.text = text; self.main = main }
  var body: some View {
    let button = Button {
      NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string)
      done = true
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { done = false }
    } label: { Text(done ? "Copied" : title).frame(maxWidth: main ? .infinity : nil) }
    if main { button.buttonStyle(.borderedProminent).controlSize(.large) } else { button.controlSize(.small) }
  }
}

@MainActor func open(_ address: String) { if let url = URL(string: address) { NSWorkspace.shared.open(url) } }
