import AppKit
import SwiftUI

/// The window: a list of places on the left, the chosen one on the right.
public struct MainWindow: View {
  @ObservedObject var store: Store
  @State private var slow = false
  public init(store: Store) { self.store = store }

  private var waiting: Bool { store.scanning || (store.agents == nil && store.notice == nil) }

  public var body: some View {
    HStack(spacing: 0) {
      Sidebar(store: store).frame(width: 208)
      Divider()
      VStack(spacing: 0) {
        if let n = store.notice {
          NoticeView(notice: n) { store.notice = nil }.padding(.horizontal, 20).padding(.top, 12)
        }
        page.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        if let b = store.busy ?? (store.scanning ? "Reading files on this Mac…" : nil) {
          Divider()
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(b).foregroundStyle(.secondary)
            Spacer()
          }.padding(.horizontal, 20).padding(.vertical, 8)
        }
        if slow && waiting {
          Small(
            "This takes longer than usual. macOS may be asking whether Aquaman may open a folder: look for its window, also at the edge of the screen."
          ).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(
            .vertical, 8)
        }
      }.background(Color(nsColor: .textBackgroundColor)).task(id: waiting) {
        slow = false
        guard waiting else { return }
        try? await Task.sleep(for: .seconds(Patience.seconds))
        if !Task.isCancelled { slow = true }
      }
    }.frame(minWidth: 860, minHeight: 520)
  }

  @ViewBuilder private var page: some View {
    switch store.page {
    case .overview: Overview(store: store)
    case .keys: Keys(store: store)
    case .vault: VaultPage(store: store)
    case .activity: ActivityPage(store: store)
    case .feedback: FeedbackPage(store: store)
    case .settings: SettingsPage(store: store)
    case .agent(let name):
      if let a = store.agent(name) {
        AgentPage(store: store, agent: a)
      } else {
        Empty("aquaman does not know this agent any more.")
      }
    }
  }
}

struct Sidebar: View {
  @ObservedObject var store: Store
  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      place(.overview, "Overview", "water.waves", count: store.todos.count)
      place(.keys, "Keys", "key", count: store.entries.count)
      place(.vault, "Vault", "lock", count: 0)
      place(.activity, "Activity", "list.bullet.rectangle", count: 0)
      if let agents = store.agents, !agents.isEmpty {
        Text("Agents").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
          .padding(.horizontal, 8).padding(.top, 15).padding(.bottom, 4).accessibilityAddTraits(
            .isHeader)
        ForEach(agents) { agent($0) }
      }
      Spacer()
      Divider().padding(.bottom, 6)
      place(.feedback, "Feedback", "bubble.left", count: 0)
      place(.settings, "Settings", "gearshape", count: 0)
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        Dot(store.running ? .green : store.isOff ? .red : .secondary)
        VStack(alignment: .leading, spacing: 1) {
          Text(store.running ? "Running on this Mac" : "Not running")
          if let keys = store.keysAreIn { Text(keys) }
        }.font(.system(size: 11.5)).foregroundStyle(.secondary).lineLimit(1)
      }.padding(.horizontal, 8).padding(.vertical, 5)
    }
    // The window's own buttons sit above the list.
    .padding(EdgeInsets(top: 44, leading: 10, bottom: 8, trailing: 10))
    .frame(maxHeight: .infinity).background(Color(nsColor: .windowBackgroundColor))
  }

  private func place(_ page: Page, _ title: String, _ symbol: String, count: Int) -> some View {
    line(page) { on in
      Image(systemName: symbol).frame(width: 18)
      Text(title)
      Spacer(minLength: 4)
      if count > 0 {
        Text("\(count)").font(.system(size: 11)).monospacedDigit().foregroundStyle(
          on ? Color.white : .secondary)
      }
    }
  }
  /// An agent aquaman supports, also one that is not on this Mac: a dot says how it is, a word what is missing.
  private func agent(_ a: Agent) -> some View {
    let state = store.state(a)
    let word = !a.isHere ? "not installed" : store.canConnect(a) ? "connect" : nil
    return line(.agent(a.name)) { on in
      Image(nsImage: AgentMark.image(a.name, pixel: 2)).interpolation(.none).frame(width: 18)
        .opacity(a.isHere || on ? 1 : 0.45)
      Text(a.title).opacity(a.isHere || on ? 1 : 0.55)
      Spacer(minLength: 4)
      if let word, !store.trouble(a) {
        Text(word).font(.system(size: 11)).foregroundStyle(on ? Color.white : .secondary)
      } else {
        Dot(state.dot)
      }
    }.accessibilityLabel(a.title).accessibilityValue(state.text)
  }
  private func line<C: View>(_ page: Page, @ViewBuilder _ content: (Bool) -> C) -> some View {
    let on = store.page == page
    return Button {
      store.page = page
    } label: {
      HStack(spacing: 8) { content(on) }
        .padding(.horizontal, 8).padding(.vertical, 5).contentShape(Rectangle())
        .foregroundStyle(on ? Color.white : .primary)
        .background(on ? Color.accentColor : .clear, in: RoundedRectangle(cornerRadius: 6))
    }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
  }
}

/// A page's title, and what can be done on the page.
struct Bar<C: View>: View {
  let title: String, detail: String?, mark: String?
  @ViewBuilder let actions: C
  init(
    _ title: String, _ detail: String? = nil, mark: String? = nil, @ViewBuilder actions: () -> C
  ) {
    self.title = title
    self.detail = detail
    self.mark = mark
    self.actions = actions()
  }
  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        if let mark {
          Image(nsImage: AgentMark.image(mark, pixel: 2)).interpolation(.none).accessibilityHidden(
            true)
        }
        Text(title).font(.system(size: 15, weight: .bold)).accessibilityAddTraits(.isHeader)
        if let detail { Text(detail).foregroundStyle(.secondary) }
        Spacer()
        actions
      }.padding(.horizontal, 20).frame(height: 52)
      Divider()
    }
  }
}

struct PageBody<C: View>: View {
  @ViewBuilder let content: C
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) { content }.padding(20).frame(
        maxWidth: .infinity, alignment: .leading)
    }
  }
}

// MARK: overview

struct Overview: View {
  @ObservedObject var store: Store
  var body: some View {
    VStack(spacing: 0) {
      Bar("Overview") {
        Button("Check again") { Task { await store.lookAround(again: true) } }.disabled(
          store.scanning || store.busy != nil)
      }
      PageBody {
        Sea(title: store.headline, detail: store.summary)
        if !store.looked {
          Card {
            VStack(alignment: .leading, spacing: 10) {
              Text("Which keys are lying around?").font(.system(size: 15, weight: .semibold))
              Text(
                "aquaman looks for API keys in plain text in your projects and agent settings. It only reads."
              ).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
              ChatSwitch(store: store)
              Button("Look for keys") { Task { await store.lookAround(again: true) } }.buttonStyle(
                .borderedProminent
              ).controlSize(.large).disabled(store.scanning)
            }.padding(14)
          }
        }
        let todos = store.todos
        if !todos.isEmpty {
          Section("Needs you") { Rows(todos) { TodoRow(store: store, todo: $0) } }.modifier(
            Arrive(1))
        }
        if store.vault != nil {
          Section("What is connected") { Connections(store: store) }.modifier(Arrive(2))
        }
        let good = store.working
        if !good.isEmpty {
          Section("Working") {
            Rows(good) { w in Row(title: w.title, detail: w.detail, dot: .green, open: nil) }
          }.modifier(Arrive(3))
        }
      }
    }
  }
}

/// The vault, aquaman, and what uses the keys, with the lines between them as they are now.
struct Connections: View {
  @ObservedObject var store: Store
  @Environment(\.accessibilityReduceMotion) private var still
  /// How far the lines are drawn, and where the light on them is.
  @State private var drawn = 0.0
  @State private var light = 0.0
  private static let row = 34.0
  var body: some View {
    let vault = store.vaultState
    let agents = store.here
    let projects = store.projects
    let lines = [store.running && !projects.isEmpty] + agents.map { store.running && live($0) }
    let height = Self.row * Double(lines.count)
    Card {
      HStack(spacing: 0) {
        tile("Vault", store.vaultName ?? "", "lock.fill", vault.text, vault.dot) {
          store.page = .vault
        }
        wire(store.running && store.vault?.error == nil, from: 0.5, to: 0.5).frame(width: 40)
        tile(
          "On this Mac", "aquaman", "", store.running ? "Running" : "Not running",
          store.running ? .green : store.isOff ? .red : .secondary, main: true
        ) { store.page = .activity }
        ZStack {
          // The lines in use lie on top of the others.
          ForEach([false, true], id: \.self) { on in
            ForEach(lines.indices.filter { lines[$0] == on }, id: \.self) { i in
              wire(on, from: 0.5, to: (Double(i) + 0.5) / Double(lines.count))
            }
          }
        }.frame(width: 76, height: height)
        VStack(spacing: 0) {
          user(
            "Projects", projects.isEmpty ? "None yet" : plural(projects.count, "project"),
            projects.isEmpty ? .secondary : .green
          ) {
            store.filter = .vault
            store.page = .keys
          }
          ForEach(agents) { a in
            let s = store.state(a)
            HStack(spacing: 0) {
              user(a.title, s.text, s.dot) { store.page = .agent(a.name) }
              if store.canConnect(a) {
                Button("Connect") {
                  store.page = .agent(a.name)
                  Task { await store.prepare(a) }
                }.controlSize(.small).accessibilityLabel("Connect \(a.title)").disabled(
                  store.busy != nil
                ).padding(.trailing, 10)
              }
            }
          }
        }.frame(maxWidth: .infinity)
      }.padding(.horizontal, 14).padding(.vertical, 12)
    }
    .onAppear(perform: draw)
    .onChange(of: store.scanning) { if !store.scanning { shine() } }
  }
  private func draw() {
    guard Motion.on, !still else {
      drawn = 1
      return
    }
    withAnimation(.easeOut(duration: 0.9).delay(0.35)) { drawn = 1 }
    shine(after: 1.1)
  }
  /// One light runs along the lines in use, from the vault outwards.
  private func shine(after wait: Double = 0) {
    guard Motion.on, !still else { return }
    light = 0
    // In a later pass, so that a light that has run before starts at the vault again.
    Task { @MainActor in
      try? await Task.sleep(for: .seconds(wait + 0.05))
      withAnimation(.easeInOut(duration: 1.3)) { light = 1.3 }
    }
  }
  private func live(_ a: Agent) -> Bool { a.connected == true && a.access != "off" }
  private func wire(_ on: Bool, from: Double, to: Double) -> some View {
    let line = Wire(from: from, to: to)
    return ZStack {
      line.trim(from: 0, to: drawn).stroke(
        on
          ? AnyShapeStyle(
            LinearGradient(colors: [.teal, .green], startPoint: .leading, endPoint: .trailing))
          : AnyShapeStyle(Color.secondary.opacity(0.35)),
        style: StrokeStyle(lineWidth: on ? 2 : 1.2, lineCap: .round, dash: on ? [] : [2, 5]))
      if on {
        Light(line: line, at: light).stroke(
          .white.opacity(0.9), style: StrokeStyle(lineWidth: 2, lineCap: .round)
        ).shadow(color: .green, radius: 4)
      }
    }.accessibilityHidden(true)
  }
  private func tile(
    _ over: String, _ title: String, _ symbol: String, _ state: String, _ dot: Color,
    main: Bool = false, open: @escaping () -> Void
  ) -> some View {
    Button(action: open) {
      VStack(alignment: .leading, spacing: 3) {
        Group {
          if main {
            AppMark()
          } else {
            Image(systemName: symbol).font(.system(size: 13, weight: .semibold))
              .foregroundStyle(.teal).frame(width: 32, height: 32)
              .background(Color.teal.opacity(0.15), in: RoundedRectangle(cornerRadius: 7))
          }
        }.padding(.bottom, 5).accessibilityHidden(true)
        Small(over)
        Text(title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Dot(dot)
          Small(state)
        }
      }.padding(12).frame(width: 146, alignment: .leading).contentShape(Rectangle())
        .background(
          Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 11)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 11).strokeBorder(
            main ? Color.teal.opacity(0.55) : .secondary.opacity(0.18))
        )
        .shadow(color: main ? .teal.opacity(0.22) : .black.opacity(0.06), radius: main ? 10 : 3)
    }.buttonStyle(.plain)
  }
  private func user(
    _ title: String, _ state: String, _ dot: Color, open: @escaping () -> Void
  ) -> some View {
    Button(action: open) {
      HStack(spacing: 9) {
        Dot(dot)
        Text(title).font(.system(size: 12.5, weight: .medium))
        Spacer(minLength: 4)
        Small(state)
      }.lineLimit(1).padding(.horizontal, 10).frame(height: Self.row).contentShape(Rectangle())
    }.buttonStyle(.plain)
  }
}
/// A line from one height to another, level at both ends.
private struct Wire: Shape {
  let from: Double, to: Double
  func path(in r: CGRect) -> Path {
    let a = CGPoint(x: r.minX, y: r.minY + r.height * from)
    let b = CGPoint(x: r.maxX, y: r.minY + r.height * to)
    return Path {
      $0.move(to: a)
      $0.addCurve(
        to: b, control1: CGPoint(x: r.midX, y: a.y), control2: CGPoint(x: r.midX, y: b.y))
    }
  }
}

/// The lit piece of a line, 0.3 of its length, with its front at `at`.
private struct Light: Shape {
  let line: Wire
  var at: Double
  var animatableData: Double {
    get { at }
    set { at = newValue }
  }
  func path(in r: CGRect) -> Path {
    line.path(in: r).trimmedPath(from: min(1, max(0, at - 0.3)), to: min(1, max(0, at)))
  }
}

struct TodoRow: View {
  let store: Store
  let todo: Todo
  var body: some View {
    HStack(spacing: 11) {
      Dot(todo.urgent ? .red : .orange)
      VStack(alignment: .leading, spacing: 1) {
        Text(todo.title).font(.system(size: 13, weight: .semibold)).fixedSize(
          horizontal: false, vertical: true)
        Small(todo.detail)
      }
      Spacer(minLength: 8)
      if let c = todo.copies {
        CopyButton(todo.button, c)
      } else {
        Button(todo.button) {
          todo.act(store)
          if todo.shows { store.openWindow() }
        }.disabled(store.busy != nil && !todo.shows)
      }
    }.padding(.horizontal, 13).padding(.vertical, 9)
  }
}

/// The octopus in its sea. When the page opens the water rises and the octopus
/// comes up; then two swells pass and it rides them, as long as someone works
/// in the window.
struct Sea: View {
  let title: String, detail: String
  @Environment(\.accessibilityReduceMotion) private var still
  @Environment(\.colorScheme) private var scheme
  @Environment(\.controlActiveState) private var active
  @State private var here = false
  @State private var tide = Tide()
  private static let awake = Mascot.image(pixel: 5)
  private static let asleep = Mascot.image(pixel: 5, asleep: true)
  private var moves: Bool { Motion.on && !still }
  var body: some View {
    let shown = here || !moves
    TimelineView(.animation(minimumInterval: 1 / 30, paused: !moves || active == .inactive)) { t in
      let now = moves ? tide.time(at: t.date) : 1
      HStack(spacing: 16) {
        Image(nsImage: now.truncatingRemainder(dividingBy: 5.2) > 5.04 ? Self.asleep : Self.awake)
          .interpolation(.none).accessibilityHidden(true)
          .offset(y: 3 * sin(now * 1.3)).offset(y: shown ? 0 : 90)
          .animation(.spring(duration: 0.8, bounce: 0.45).delay(0.25), value: shown)
        VStack(alignment: .leading, spacing: 2) {
          Text(title).font(.system(size: 18, weight: .bold)).fixedSize(
            horizontal: false, vertical: true)
          Text(detail).fixedSize(horizontal: false, vertical: true)
        }.foregroundStyle(.white).padding(.top, 34).opacity(shown ? 1 : 0)
          .animation(.easeOut(duration: 0.4).delay(0.5), value: shown)
        Spacer()
      }
      .padding(.horizontal, 18).frame(height: 128)
      .background {
        ZStack {
          sky
          Swell(top: 46, height: 4, length: 210, shift: now * 16).fill(sea)
            .offset(y: shown ? 0 : 90).animation(.easeOut(duration: 0.7), value: shown)
          Swell(top: 97, height: 5, length: 290, shift: -now * 10).fill(deep)
            .offset(y: shown ? 0 : 40).animation(.easeOut(duration: 0.9), value: shown)
        }
      }
    }
    .clipShape(RoundedRectangle(cornerRadius: 10)).accessibilityElement(children: .combine)
    .onAppear { here = true }
  }
  private var dark: Bool { scheme == .dark }
  private var sky: Color {
    dark ? Color(red: 0.07, green: 0.21, blue: 0.27) : Color(red: 0.75, green: 0.90, blue: 0.92)
  }
  private var sea: Color {
    dark ? Color(red: 0.04, green: 0.35, blue: 0.44) : Color(red: 0.04, green: 0.44, blue: 0.54)
  }
  private var deep: Color {
    dark ? Color(red: 0.03, green: 0.25, blue: 0.31) : Color(red: 0.02, green: 0.35, blue: 0.43)
  }
}

/// The time that passed while the water moved, so that it goes on where it stopped.
@MainActor private final class Tide {
  private var passed = 0.0
  private var last: Date?
  func time(at date: Date) -> Double {
    passed += min(0.1, max(0, date.timeIntervalSince(last ?? date)))
    last = date
    return passed
  }
}

/// Water below a gentle wave that has moved on by `shift`.
private struct Swell: Shape {
  let top: Double, height: Double, length: Double, shift: Double
  func path(in r: CGRect) -> Path {
    Path { p in
      p.move(to: CGPoint(x: r.minX, y: r.maxY))
      for x in stride(from: r.minX, through: r.maxX + 4, by: 4) {
        let at = (x + shift) / length * 2 * .pi
        p.addLine(to: CGPoint(x: x, y: r.minY + top + height * (sin(at) + 0.35 * sin(2 * at + 1))))
      }
      p.addLine(to: CGPoint(x: r.maxX + 4, y: r.maxY))
      p.closeSubpath()
    }
  }
}

// MARK: keys

struct Keys: View {
  @ObservedObject var store: Store
  @State private var search = ""
  var body: some View {
    let groups = store.shown(store.filter, search)
    let ready = store.keys("move")
    VStack(spacing: 0) {
      Bar("Keys") {
        Picker("Show", selection: $store.filter) {
          ForEach(Entry.Filter.allCases, id: \.self) { Text($0.rawValue).tag($0) }
        }.pickerStyle(.segmented).labelsHidden().fixedSize()
        TextField("Search", text: $search).textFieldStyle(.roundedBorder).frame(width: 150)
          .accessibilityLabel("Search")
        if ready.count > 1 {
          Button("Move \(ready.count) keys") { Task { await store.move(ready) } }.buttonStyle(
            .borderedProminent
          ).disabled(store.busy != nil)
        }
      }
      HStack(spacing: 0) {
        if groups.isEmpty {
          if !search.isEmpty {
            Empty("No key has that name.")
          } else if store.filter == .vault {
            Empty("Nothing is in your vault yet.")
          } else if store.scanning && store.scan == nil {
            Empty("Looking…")
          } else if store.scan == nil {
            Empty(
              store.lookFailed
                ? "The last look did not finish." : "Nobody has looked for keys yet.",
              "Look for keys"
            ) { Task { await store.lookAround(again: true) } }
          } else {
            Empty(store.filter == .plain ? "No keys in plain text." : "No keys were found.")
          }
        } else {
          PageBody {
            ForEach(groups, id: \.group) { g in
              VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                  Text(g.group).font(.system(size: 13, weight: .semibold))
                  if let f = g.entries.first?.file, !f.isEmpty {
                    Small(tilde(f)).lineLimit(1).truncationMode(.middle)
                  }
                }
                Card {
                  VStack(spacing: 0) {
                    ForEach(g.entries) { e in
                      if e.id != g.entries.first?.id { Divider() }
                      KeyLine(entry: e, on: store.selected == e.id) {
                        store.selected = store.selected == e.id ? nil : e.id
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if let e = store.selected.flatMap(store.entry) {
          Divider()
          ScrollView {
            VStack(alignment: .leading, spacing: 14) { detail(e) }.padding(18).frame(
              maxWidth: .infinity, alignment: .leading)
          }.frame(width: 320).id(e.id)
        }
      }
    }
  }
  @ViewBuilder private func detail(_ e: Entry) -> some View {
    switch e.of {
    case .found(let k): FoundDetail(store: store, key: k)
    case .vault(let k): VaultDetail(store: store, key: k)
    case .agent(let k):
      Title(e.name, "\(e.group) · \(e.detail)")
      Text(
        store.agent(k.host)?.access == "off"
          ? "The key is in your vault. \(e.group) can no longer use it."
          : "The key is in your vault. \(e.group) sends its requests to aquaman, which adds the key. \(e.group)'s settings hold a local token."
      ).fixedSize(horizontal: false, vertical: true)
      Button("Open \(k.called)") { store.page = .agent(k.host) }
    }
  }
}

struct KeyLine: View {
  let entry: Entry, on: Bool, open: () -> Void
  @State private var over = false
  var body: some View {
    Button(action: open) {
      HStack(spacing: 10) {
        Dot(entry.dot)
        Text(entry.name).font(.system(size: 12.5, weight: .medium)).frame(
          maxWidth: .infinity, alignment: .leading
        ).layoutPriority(1)
        Text(entry.state).frame(width: 140, alignment: .leading).foregroundStyle(
          on ? Color.white : .secondary)
        Text(entry.detail).frame(width: 128, alignment: .leading).foregroundStyle(
          on ? Color.white : .secondary)
      }.lineLimit(1).truncationMode(.middle).padding(.horizontal, 13).padding(.vertical, 8)
        .contentShape(Rectangle())
        .foregroundStyle(on ? Color.white : .primary).background(
          on ? Color.accentColor : over ? Color.primary.opacity(0.05) : .clear)
    }.buttonStyle(.plain).onHover { over = $0 }.accessibilityAddTraits(on ? .isSelected : [])
  }
}

// MARK: vault

struct VaultPage: View {
  @ObservedObject var store: Store
  var body: some View {
    let state = store.vaultState
    let asks = store.vault?.vaultAsks == true
    VStack(spacing: 0) {
      Bar("Vault", store.vaultName) {
        if store.held != nil, store.running {
          Button("Read again") { Task { await store.readVault(wanted: true) } }.disabled(
            store.readingVault)
        }
      }
      PageBody {
        Card {
          VStack(spacing: 0) {
            HStack(spacing: 11) {
              Dot(state.dot)
              VStack(alignment: .leading, spacing: 1) {
                Text(state.text).font(.system(size: 13, weight: .semibold))
                Small("Your keys are kept here: \(store.goesTo).")
              }
            }.padding(13)
            if store.running, let e = store.vault?.error {
              Divider()
              let n = Notice(.problem, e, fix: store.vault?.fix)
              Step(e, n.fix.map { [$0] } ?? [])
            }
          }
        }
        Section("What it holds") {
          if let held = store.held?.held {
            if held.isEmpty {
              Small("No key yet.")
            } else {
              Rows(held) { h in
                Row(
                  title: "\(serviceName(h.service)) · \(h.key)", detail: store.users(of: h),
                  dot: h.lastUsed == nil ? .secondary : .green,
                  note: usage(h.lastUsed, h.usesToday),
                  open: nil)
              }
            }
            Small("Only names are shown. This app never gets a key.")
          } else if store.readingVault {
            Small("One moment…")
          } else if !store.running {
            Small("aquaman has to run to read it.")
            Button("Start aquaman") { Task { await store.start() } }.disabled(store.busy != nil)
          } else {
            if asks { Small("\(store.vaultName ?? "Your vault") may ask you before it is read.") }
            Button("Show what it holds") { Task { await store.readVault(wanted: true) } }
          }
        }
        Section("Another vault") {
          Card {
            Step(
              "To use another one, open the Terminal app and paste this. Keys that are in this vault stay in it.",
              ["aquaman setup"])
          }
        }
      }
    }.task(id: store.running) { await store.readVault() }
  }
}

// MARK: activity

struct ActivityPage: View {
  @ObservedObject var store: Store
  @State private var who = "All"
  var body: some View {
    let all = store.activity ?? []
    let agents = store.here.filter(\.hasSwitch).map(\.title)
    let mine = all.filter { a in
      who == "All"
        || (who == "Blocked"
          ? a.result == "blocked"
          : who == "Projects"
            ? a.caller.hasPrefix("project:") : a.caller == "agent:\(who.lowercased())")
    }
    VStack(spacing: 0) {
      Bar("Activity") {
        Picker("Show", selection: $who) {
          ForEach(["All", "Projects"] + agents + ["Blocked"], id: \.self) { Text($0).tag($0) }
        }.pickerStyle(.segmented).labelsHidden().fixedSize()
      }
      if mine.isEmpty {
        Empty(
          store.activity == nil
            ? (store.activityFailed ? "The activity log could not be read." : "One moment…")
            : who == "All" ? "Nothing has used your keys yet." : "Nothing here.")
      } else {
        ActivityTable(entries: mine).padding(.horizontal, 12).padding(.top, 8)
      }
      Divider()
      Small(
        "Every request that used a key, and what aquaman blocked. Keys and message contents are never written down."
      ).padding(10)
    }
  }
}

/// The host a request was sent to. What was blocked went nowhere.
func wentTo(_ a: Activity) -> String {
  a.to ?? (a.kind != "request" ? "" : a.sent == true ? "Your own service" : "Not sent")
}

struct ActivityTable: View {
  let entries: [Activity]
  var body: some View {
    Table(entries) {
      TableColumn("Time") { Text(clock($0.at)).monospacedDigit().foregroundStyle(.secondary) }
        .width(min: 60, ideal: 80, max: 140)
      TableColumn("Who") { Text(callerName($0.caller, kind: $0.kind)) }.width(min: 65, ideal: 90)
      TableColumn("Service") { Text(serviceName($0.service)) }.width(min: 65, ideal: 75)
      TableColumn("Went to") { a in
        Text(wentTo(a)).foregroundStyle(.secondary).truncationMode(.middle).help(wentTo(a))
      }.width(min: 80, ideal: 135)
      TableColumn("What") { a in
        Text(a.what).font(.system(size: 11.5, design: .monospaced)).truncationMode(.middle).help(
          a.error.map { "\(a.what)\n\($0)" } ?? a.what)
      }.width(min: 110, ideal: 215)
      TableColumn("Result") { a in Result(entry: a) }.width(min: 95, ideal: 100)
    }.tableStyle(.inset).alternatingRowBackgrounds(.disabled).scrollContentBackground(.hidden)
  }
}

struct Result: View {
  let entry: Activity
  var body: some View {
    let (text, color): (String, Color) =
      switch entry.result {
      case "ok": (entry.kind == "change" ? "Done" : "Allowed", .green)
      case "blocked": ("Blocked", .red)
      case "failed": (entry.status.map { "Failed, \($0)" } ?? "Failed", .orange)
      default: ("No answer yet", .secondary)
      }
    HStack(spacing: 6) {
      Dot(color)
      Text(text)
    }.help(entry.error ?? text)
  }
}

// MARK: one agent

struct AgentPage: View {
  @ObservedObject var store: Store
  let agent: Agent
  var body: some View {
    let state = store.state(agent)
    VStack(spacing: 0) {
      Bar(agent.title, agent.version, mark: agent.name) {
        if agent.isHere, agent.starts {
          Button("Check connection") { Task { await store.check(agent) } }.disabled(
            store.busy != nil)
        }
      }
      PageBody {
        Card {
          VStack(spacing: 0) {
            HStack(spacing: 11) {
              Dot(state.dot)
              VStack(alignment: .leading, spacing: 1) {
                Text(state.text).font(.system(size: 13, weight: .semibold))
                Small(how)
              }
              Spacer()
            }.padding(13)
            if let p = agent.problem {
              Divider()
              Step(p.text, p.fix.map { [$0] } ?? [])
            }
            if !agent.isHere, let site = agent.site {
              Divider()
              HStack {
                Text("Once it is installed, you can connect it here.").foregroundStyle(.secondary)
                Spacer()
                Button("Get \(agent.title)") { Outside.open(site) }
              }.padding(13)
            }
            if store.canConnect(agent) {
              Divider()
              ConnectSteps(store: store, agent: agent)
            }
            if agent.hasSwitch, agent.isHere, agent.access == nil {
              Divider()
              Small("Start aquaman to see or change whether \(agent.title) may use your keys.")
                .padding(13)
            }
            if agent.hasSwitch, let access = agent.access {
              Divider()
              Toggle(
                isOn: Binding(
                  get: { access == "on" }, set: { on in Task { await store.setAccess(agent, on) } })
              ) {
                VStack(alignment: .leading, spacing: 1) {
                  Text("May use your keys")
                  Small(
                    "Off takes effect at once, also for requests under way. Turning it on again asks you."
                  )
                }.frame(maxWidth: .infinity, alignment: .leading)
              }.toggleStyle(.switch).accessibilityLabel("May use your keys").disabled(
                store.busy != nil
              ).padding(13)
            }
          }
        }
        if !held.isEmpty {
          Section("Keys it can read in its own settings") {
            Rows(held) { k in
              Row(
                title: k.places.first?.name.map(lastPart) ?? k.label,
                detail: "\(k.label) · \(tilde(k.places.first?.file ?? ""))", dot: .red
              ) { store.show(key: "f:\(k.ref)") }
            }
          }
        }
        if let reply = store.checks[agent.name] {
          Section(reply.ok ? "Connection checked: all fine" : "Connection checked") {
            Checks(reply: reply)
          }
        }
        if agent.connected != true, agent.access != "off" {
          Section("What connecting does") {
            Card {
              Text(promise).fixedSize(horizontal: false, vertical: true).padding(13).frame(
                maxWidth: .infinity, alignment: .leading)
            }
          }
        }
        if agent.connected == true || !uses.isEmpty {
          Section(agent.access == "off" ? "What it can use once you turn it on" : "What it can use")
          {
            if uses.isEmpty {
              if agent.connected == true, !agent.hasSwitch {
                Card {
                  HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 5) {
                      Text(
                        "Nothing yet. Open one of your projects in \(agent.title) and tell it this. It then asks you for each key it needs."
                      ).fixedSize(horizontal: false, vertical: true)
                      Text(Self.say).font(.system(size: 13, weight: .semibold)).textSelection(
                        .enabled)
                    }
                    Spacer(minLength: 4)
                    CopyButton("Copy", Self.say)
                  }.padding(13)
                }
              } else {
                Small("Nothing yet.")
              }
            } else {
              Rows(uses) { u in
                Row(
                  title: u.title, detail: u.detail, dot: agent.access == "off" ? .secondary : u.dot,
                  open: nil)
              }
            }
          }
        }
        if let wrote = agent.wrote, !wrote.isEmpty {
          Section("What aquaman wrote for it") { Changes(store: store, agent: agent) }
        }
        if agent.hasSwitch, agent.isHere {
          let mine = (store.activity ?? []).filter { $0.caller == "agent:\(agent.name)" }.prefix(8)
          Section("Recent activity") {
            if mine.isEmpty {
              Small(
                "No request under its own name yet. One that was set up earlier appears in Activity as “An agent”."
              )
            } else {
              Rows(Array(mine)) { a in
                HStack(spacing: 12) {
                  Text(clock(a.at)).monospacedDigit().foregroundStyle(.secondary).frame(
                    width: 90, alignment: .leading)
                  Text(serviceName(a.service)).frame(width: 90, alignment: .leading)
                  Text(a.what).font(.system(size: 11.5, design: .monospaced)).lineLimit(1)
                    .truncationMode(.middle).frame(maxWidth: .infinity, alignment: .leading)
                  Result(entry: a).frame(width: 110, alignment: .leading)
                }.padding(.horizontal, 13).padding(.vertical, 7)
              }
            }
          }
        }
      }
    }
  }
  /// What a person gets from connecting this agent.
  private var promise: String {
    agent.hasSwitch
      ? "\(agent.title) sends its requests to aquaman on this Mac, and aquaman adds the key. The key itself stays in your vault, and you can end the access here at any time."
      : "\(agent.title)'s commands get the keys you approve for a project, one command at a time. When a command prints such a key, \(agent.title) sees a marker in its place."
  }
  /// What a person says to an agent to begin. aquaman's skill tells it the rest.
  static let say = "Set this project up with aquaman"
  private var held: [FoundKey] { store.held(by: agent) }
  private var how: String {
    if agent.access == "off" {
      return "aquaman refuses its requests. The keys are still in your vault."
    }
    if !held.isEmpty {
      return "It can read \(held.count == 1 ? "a key" : "\(held.count) keys") in its own settings."
    }
    if !agent.isHere { return "\(agent.title) was not found on this Mac." }
    if !agent.starts { return "aquaman cannot connect it until it does." }
    if agent.connected != true {
      return agent.connected == nil
        ? "Its settings could not be read." : "aquaman gives it nothing yet."
    }
    return agent.hasSwitch
      ? "It holds a local token, a stand-in that works only on this Mac. aquaman adds the real key to each request, so \(agent.title) does not hold it."
      : "aquaman gives its commands the keys a project names, one command at a time."
  }
  private struct Use: Identifiable {
    var id: String { title + detail }
    var title: String
    var detail: String
    var dot: Color = .green
  }
  private var uses: [Use] {
    (agent.routes ?? []).map { r in
      Use(title: serviceName(r), detail: "Requests go through aquaman")
    }
      + (agent.projects ?? []).map { p in
        let (note, dot): (String, Color) =
          switch p.state {
          case "ready": (p.routed ? " · the app gets a local token" : "", .green)
          case "needs_approval": (" · not approved yet", .orange)
          case "missing": (" · not in your vault yet", .orange)
          default: (p.routed ? " · the app gets a local token" : "", .secondary)
          }
        return Use(
          title: p.name, detail: "\(serviceName(p.service)) · \(p.project)\(note)", dot: dot)
      }
  }
}

/// The files aquaman wrote to and its own entries in them, with the way back.
struct Changes: View {
  @ObservedObject var store: Store
  let agent: Agent
  var body: some View {
    Card {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(agent.wrote ?? [], id: \.file) { w in
          VStack(alignment: .leading, spacing: 5) {
            HStack {
              Text(tilde(w.file)).font(.system(size: 12, weight: .semibold)).lineLimit(1)
                .truncationMode(.middle).help(w.file)
              Spacer(minLength: 4)
              IconButton("folder", "Show in Finder") { Outside.reveal([w.file]) }
            }
            ForEach(w.lines, id: \.self) { l in
              Text(l).font(.system(size: 11, design: .monospaced)).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            }
          }.padding(.horizontal, 13).padding(.vertical, 10)
          Divider()
        }
        HStack(spacing: 12) {
          Small(
            "The rest is yours. aquaman does not show it here, because such files can hold keys."
              + (agent.hasSwitch ? " To end its access, use the switch above." : ""))
          Spacer(minLength: 4)
          if !agent.hasSwitch {
            Button("Take it out") { Task { await store.disconnect(agent) } }.disabled(
              store.busy != nil)
          }
        }.padding(13)
      }
    }
  }
}

/// Connecting an agent: first what will change, then the person's yes.
struct ConnectSteps: View {
  @ObservedObject var store: Store
  let agent: Agent
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let p = store.plan, p.agent == agent.name {
        list("What will change", p.changes ?? [])
        if let may = p.pluginMay {
          list("\(agent.title) wants your consent to what aquaman's plugin may do", may)
        }
        if let left = p.left, !left.isEmpty { list("What stays as it is", left) }
        if let after = p.after, !after.isEmpty { list("What you do afterwards", after) }
        HStack {
          Button(p.pluginMay == nil ? "Connect" : "Agree and connect") {
            Task { await store.connect(agent) }
          }.buttonStyle(.borderedProminent)
          Button("Not now") { store.forgetPlan() }
        }.disabled(store.busy != nil)
      } else {
        HStack {
          Text("You see what will change before anything is changed.").foregroundStyle(.secondary)
          Spacer()
          Button("Connect…") { Task { await store.prepare(agent) } }.buttonStyle(
            .borderedProminent
          ).disabled(store.busy != nil)
        }
      }
    }.padding(13).frame(maxWidth: .infinity, alignment: .leading)
  }
  private func list(_ title: String, _ lines: [String]) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).font(.system(size: 12, weight: .semibold))
      ForEach(lines, id: \.self) { l in
        HStack(alignment: .firstTextBaseline, spacing: 7) {
          Text("•").foregroundStyle(.secondary).accessibilityHidden(true)
          Text(l.prefix(1).uppercased() + l.dropFirst() + ".").fixedSize(
            horizontal: false, vertical: true)
        }
      }
    }
  }
}

/// Something to do outside this app, with the command to paste.
struct Step: View {
  let text: String, commands: [String]
  init(_ text: String, _ commands: [String]) {
    self.text = text
    self.commands = commands
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      ForEach(commands, id: \.self) { c in
        HStack(alignment: .firstTextBaseline) {
          Text(c).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          Spacer(minLength: 4)
          if isCommandLine(c) { CopyButton("Copy", c) }
        }
      }
    }.padding(13).frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct Checks: View {
  let reply: CheckReply
  @State private var all = false
  var body: some View {
    let bad = reply.checks.filter(\.bad)
    let shown = all ? reply.checks : bad
    if !shown.isEmpty {
      Rows(shown.enumerated().map { Numbered(id: $0.offset, value: $0.element) }) { c in
        HStack(alignment: .top, spacing: 0) {
          Dot(c.value.bad ? .red : c.value.result == "note" ? .secondary : .green).padding(.top, 18)
            .padding(.leading, 13)
          Step(c.value.said, c.value.bad ? c.value.fix?.lines ?? [] : [])
        }
      }
    }
    if bad.count < reply.checks.count {
      Button(all ? "Show less" : "Show all \(reply.checks.count) checks") { all.toggle() }
        .buttonStyle(.link)
    }
  }
}

// MARK: feedback

/// The project's pages on GitHub. They open in the browser; the app itself sends nothing.
enum Project {
  static let page = URL(string: "https://github.com/tech4242/aquaman")!
  static let docs = URL(string: "https://aquaman.sh/docs")!
  static let advisory = page.appendingPathComponent("security/advisories/new")
  /// An empty issue with the versions in it, which is all it starts with.
  static func issue(_ versions: String) -> URL {
    var at = URLComponents(
      url: page.appendingPathComponent("issues/new"), resolvingAgainstBaseURL: false)!
    at.queryItems = [URLQueryItem(name: "body", value: "\n\n\n\(versions)")]
    return at.url!
  }
}

struct FeedbackPage: View {
  @ObservedObject var store: Store
  var body: some View {
    VStack(spacing: 0) {
      Bar("Feedback") {}
      PageBody {
        Card {
          VStack(spacing: 0) {
            row(
              "Something is wrong or missing",
              "Opens a new issue on GitHub. It starts with \(store.versions) and nothing else.",
              "Report it"
            ) { Outside.open(Project.issue(store.versions)) }
            Divider()
            row(
              "You found a security problem",
              "Opens a private report on GitHub, which only the maintainers can read.",
              "Report it privately"
            ) { Outside.open(Project.advisory) }
          }
        }
        Small(
          "Issues are public. Leave out keys, and names of files and projects you do not want to share."
        )
        Card {
          row(
            "You like aquaman", "A star on GitHub helps others find it.", "Star on GitHub",
            symbol: "star"
          ) { Outside.open(Project.page) }
        }
      }
    }
  }
  private func row(
    _ title: String, _ detail: String, _ button: String, symbol: String? = nil,
    act: @escaping () -> Void
  ) -> some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 1) {
        Text(title).font(.system(size: 13, weight: .semibold))
        Small(detail)
      }
      Spacer(minLength: 8)
      Button(action: act) {
        HStack(spacing: 5) {
          if let symbol { Image(systemName: symbol) }
          Text(button)
        }
      }.accessibilityLabel(button)
    }.padding(13)
  }
}

// MARK: settings

struct SettingsPage: View {
  @ObservedObject var store: Store
  var body: some View {
    VStack(spacing: 0) {
      Bar("Settings") { Button("Help") { Outside.open(Project.docs) } }
      PageBody {
        Card {
          VStack(spacing: 0) {
            Toggle(
              isOn: Binding(
                get: { store.vault?.daemon.startsAtLogin ?? false },
                set: { on in Task { await store.setLogin(on) } })
            ) {
              VStack(alignment: .leading, spacing: 1) {
                Text("Start at login")
                Small("Apps and agents whose keys are in your vault need aquaman running.")
              }.frame(maxWidth: .infinity, alignment: .leading)
            }.toggleStyle(.switch).accessibilityLabel("Start at login").disabled(
              store.busy != nil || store.vault == nil
            ).padding(13)
            Divider()
            ChatSwitch(store: store).padding(13)
          }
        }
        Card {
          VStack(spacing: 0) {
            line("aquaman command", store.vault?.version ?? "not found", nil)
            if let v = store.appVersion {
              Divider()
              line("This app", v, nil)
            }
          }
        }
        HStack {
          Small("Quitting closes this window and the menu. aquaman goes on working for your apps.")
          Spacer()
          Button("Quit") { Outside.quit() }
        }
      }
    }
  }
  private func line(_ a: String, _ b: String, _ note: String?) -> some View {
    HStack {
      VStack(alignment: .leading, spacing: 1) {
        Text(a)
        if let note { Small(note) }
      }
      Spacer()
      Text(b).foregroundStyle(.secondary).textSelection(.enabled)
    }.padding(13)
  }
}

struct Empty: View {
  let text: String, button: String?, act: () -> Void
  init(_ text: String, _ button: String? = nil, act: @escaping () -> Void = {}) {
    self.text = text
    self.button = button
    self.act = act
  }
  var body: some View {
    VStack(spacing: 14) {
      Image(nsImage: Mascot.image(pixel: 3)).interpolation(.none).opacity(0.7).accessibilityHidden(
        true)
      Text(text).foregroundStyle(.secondary)
      if let button { Button(button, action: act) }
    }.frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}
