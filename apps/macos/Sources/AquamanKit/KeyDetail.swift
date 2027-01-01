import AppKit
import SwiftUI

/// A setting's path is long; its last two parts say what it is.
func lastPart(_ name: String) -> String {
  let parts = name.split(separator: ".")
  return parts.count > 2 ? parts.suffix(2).joined(separator: ".") : name
}

// MARK: one key that was found

/// A vault, or a place inside one, that a key goes to instead of where new keys go.
struct Goes: Hashable {
  var given: String
  var title: String
}

/// Where the key goes. The places inside a vault are read when the person wants to see them, because the vault may ask.
struct StoreIn: View {
  @ObservedObject var store: Store
  let project: String?
  @Binding var goes: Goes?
  @Binding var forProject: Bool
  @State private var places: [String: PlacesReply] = [:]
  @State private var reading = false
  private var usual: String {
    guard let v = store.newKeys else { return "Your vault" }
    return v.folder.map { "\(v.title) › \($0)" } ?? v.title
  }
  var body: some View {
    let vaults = store.vaults.filter(\.used)
    if vaults.count > 1 || vaults.contains(where: { $0.word != nil }) {
      VStack(alignment: .leading, spacing: 7) {
        HStack {
          Text("Store in")
          SwiftUI.Menu(goes?.title ?? usual) {
            Button(usual) { goes = nil }
            ForEach(vaults) { v in
              if let all = places[v.name]?.folders {
                ForEach(all.filter { !(v.newKeys && $0.now) }, id: \.self) { p in
                  item(Goes(given: "\(v.name)/\(p.given)", title: "\(v.title) › \(p.name)"))
                }
              } else {
                if !v.newKeys { item(Goes(given: v.name, title: v.title)) }
                if let word = v.word {
                  Button("Show the \(word)s in \(v.title)…") { Task { await read(v) } }
                }
              }
            }
          }.fixedSize().disabled(reading || store.busy != nil)
          if reading { ProgressView().controlSize(.small) }
        }
        if let e = places.values.compactMap(\.error).first { Small(e) }
        if goes != nil, let project {
          Toggle("Use this for every new key of “\(project)”", isOn: $forProject)
        }
      }
    }
  }
  private func item(_ g: Goes) -> some View { Button(g.title) { goes = g } }
  private func read(_ v: Vault) async {
    reading = true
    places[v.name] = await store.places(in: v)
    reading = false
  }
}

struct FoundDetail: View {
  @ObservedObject var store: Store
  let key: FoundKey
  @State private var goes: Goes?
  @State private var forProject = false

  var body: some View {
    Title(key.label, key.tail.map { "ends in \($0)" })
    switch key.action {
    case "move":
      FromTo(store: store, key: key, to: goes?.title)
      Text(
        "The file gets a local token in its place: a stand-in that works only on this Mac, and only while the aquaman proxy runs. The app needs no change."
      ).fixedSize(horizontal: false, vertical: true)
      if let c = key.change { BeforeAfter(file: key.places.first?.file ?? "", change: c) }
      StoreIn(
        store: store, project: key.places.first?.project, goes: $goes, forProject: $forProject)
      Main("Move to your vault", store) {
        await store.move([key], to: goes?.given, forProject: goes != nil && forProject)
      }
    case "code":
      Text(
        "The app has to be told where to send its requests, in its code. Give this to your coding agent, then look again."
      ).fixedSize(horizontal: false, vertical: true)
      if let r = key.request {
        Card {
          Text(r).font(.system(size: 11, design: .monospaced)).textSelection(.enabled).padding(10)
        }
        CopyButton("Copy for your agent", r, main: true)
      }
    case "host":
      if let w = key.why { Text(w).fixedSize(horizontal: false, vertical: true) }
      if Store.hostArguments(key) != nil {
        FromTo(store: store, key: key)
        Main("Move to your vault", store) { await store.moveHost(key) }
      } else if let c = key.command, isCommandLine(c) {
        CopyButton("Copy the command", c, main: true)
      }
    default:
      if let w = key.why { Text(w).fixedSize(horizontal: false, vertical: true) }
    }
    if key.replace {
      Text(
        key.action == nil
          ? "You wrote this key into a chat, so it is in that chat's history. Make a new key at \(key.label) and delete this one there."
          : "It is also in \(plural(key.chats.count, "AI chat")). "
            + (key.action == "move" || key.action == "code"
              ? "Once it is moved, make a new key at \(key.label), enter it here with Replace, and delete the old one there."
              : "Make a new key at \(key.label), put it where this one is used, and delete this one there.")
      )
      .fixedSize(horizontal: false, vertical: true)
      if store.replaced.contains(key.ref) {
        Small("You said that you replaced it.")
      } else {
        Button("I have replaced it") { store.setReplaced(key) }
      }
    }
    Section(key.places.count == 1 ? "Found in" : "Found in \(key.places.count) places") {
      Rows(
        Array(key.places.prefix(8).enumerated()).map { Numbered(id: $0.offset, value: $0.element) }
      ) { p in PlaceRow(place: p.value) }
      if key.places.count > 8 { Small("and \(key.places.count - 8) more") }
    }
  }
}

/// Which way the key itself goes.
struct FromTo: View {
  @ObservedObject var store: Store
  let key: FoundKey
  /// Where the person wants it, when it is not where new keys go.
  var to: String?
  var body: some View {
    Card {
      Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 10, verticalSpacing: 5) {
        GridRow {
          Text("From").foregroundStyle(.secondary)
          Text(tilde(key.places.first?.file ?? "")).lineLimit(1).truncationMode(.middle)
        }
        GridRow {
          Text("To").foregroundStyle(.secondary)
          Text(to ?? store.goesTo).fontWeight(.semibold).fixedSize(
            horizontal: false, vertical: true)
        }
      }.padding(10)
    }
  }
}

/// What the file says now, and what it will say.
struct BeforeAfter: View {
  let file: String
  let change: Change
  var body: some View {
    Section((file as NSString).lastPathComponent + ", before and after") {
      Card {
        VStack(alignment: .leading, spacing: 5) {
          ForEach(change.before, id: \.self) { line("−", $0, .red) }
          ForEach(change.after, id: \.self) { line("+", $0, .green) }
        }.padding(10).frame(maxWidth: .infinity, alignment: .leading)
      }
      Small(
        "Every other line stays as it is. The new value works only on this Mac, only for this service, and only while the aquaman proxy runs."
      )
    }
  }
  private func line(_ sign: String, _ text: String, _ color: Color) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 7) {
      Text(sign).foregroundStyle(color)
      Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }.font(.system(size: 11, design: .monospaced))
  }
}

struct Numbered<T>: Identifiable {
  var id: Int
  var value: T
}

struct PlaceRow: View {
  let place: KeyPlace
  var body: some View {
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 1) {
        Text(tilde(place.file) + (place.line.map { ":\($0)" } ?? "")).font(.system(size: 11.5))
          .lineLimit(1).truncationMode(.middle).help(place.file)
        Small(
          [
            place.name, place.where == "chat" ? "AI chat" : nil,
            place.days < 1 ? "changed today" : "changed \(plural(place.days, "day")) ago",
          ].compactMap { $0 }.joined(separator: " · ")
        ).lineLimit(1)
      }
      Spacer(minLength: 4)
      IconButton("folder", "Show in Finder") { Outside.reveal([place.file]) }
    }.padding(.horizontal, 11).padding(.vertical, 7)
  }
}

// MARK: one key in the vault

struct VaultDetail: View {
  @ObservedObject var store: Store
  let key: VaultKey
  @State private var ending = false

  var body: some View {
    Title(key.name, "\(key.project) · \(usage(key.lastUsed, key.usesToday))")
    if key.state != "ok" {
      Text(
        key.state == "ended"
          ? "\(key.project) can no longer use this key. You can put it back into \(tilde(key.file)) as plain text, or take it off this list."
          : key.state == "gone"
            ? "\(tilde(key.file)) is not there. If you moved the folder, it goes on working from its new place. If you deleted it, end its access."
            : "The file no longer holds the local token, so the project may be using another key."
      ).fixedSize(horizontal: false, vertical: true)
    } else {
      Text(
        "\(tilde(key.file)) holds a local token. aquaman adds the real key to each request, and lists the request under Activity."
      ).fixedSize(horizontal: false, vertical: true)
    }
    VStack(spacing: 7) {
      if key.state != "ended" { wide("Replace the key…") { Task { await store.replace(key) } } }
      if key.state == "ok" || key.state == "ended" {
        wide("Put it back into the file…") { Task { await store.restore(key) } }
      }
      if key.state == "ended" {
        wide("Take it off the list") { Task { await store.revoke(key) } }
      } else {
        wide("End access…") { ending = true }
      }
    }.disabled(store.busy != nil)
    if ending {
      Card {
        VStack(alignment: .leading, spacing: 8) {
          Text("\(key.project) stops working with this key at once. The key stays in your vault.")
            .fixedSize(horizontal: false, vertical: true)
          HStack {
            Button("End access", role: .destructive) {
              ending = false
              Task { await store.revoke(key) }
            }
            Button("Cancel") { ending = false }
          }
        }.padding(12)
      }
    }
    let mine = (store.activity ?? []).filter {
      $0.kind == "request" && $0.caller == "project:\(key.project)" && $0.service == key.service
    }.prefix(6)
    if !mine.isEmpty {
      Section("Last requests") {
        Rows(Array(mine)) { u in
          HStack {
            Text(u.what).font(.system(size: 11, design: .monospaced)).lineLimit(1).truncationMode(
              .middle)
            Spacer()
            Result(entry: u)
          }.padding(.horizontal, 11).padding(.vertical, 6)
        }
      }
    }
  }
  private func wide(_ title: String, _ go: @escaping () -> Void) -> some View {
    Button(action: go) { Text(title).frame(maxWidth: .infinity) }
  }
}
