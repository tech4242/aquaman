import SwiftUI

/// What the menu bar shows: how things are, up to three things that need the person, and the way into the window.
public struct Menu: View {
  @ObservedObject var store: Store
  public init(store: Store) { self.store = store }
  public var body: some View {
    let todos = store.todos
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 10) {
        Image(nsImage: Mascot.image(pixel: 2)).interpolation(.none).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 1) {
          Text(store.headline).font(.system(size: 13, weight: .semibold))
          Small(store.summary)
        }
        Spacer(minLength: 0)
      }.padding(14)
      if let n = store.notice {
        NoticeView(notice: n, inTerminal: { Task { await store.startInTerminal() } }) {
          store.notice = nil
        }.padding(.horizontal, 14).padding(.bottom, 10)
      }
      if !todos.isEmpty {
        Divider()
        ForEach(Array(todos.prefix(3).enumerated()), id: \.element.id) { i, t in
          if i > 0 { Divider().padding(.leading, 32) }
          TodoRow(store: store, todo: t)
        }
        if todos.count > 3 {
          Small("and \(todos.count - 3) more in the window").padding(.leading, 32).padding(
            .bottom, 9)
        }
      }
      if let b = store.busy {
        Divider()
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Small(b)
        }.padding(.horizontal, 14).padding(.vertical, 8)
      }
      Divider()
      Button {
        if store.notice == nil { store.page = .overview }
        store.openWindow()
      } label: {
        Text("Open Aquaman").frame(maxWidth: .infinity)
      }.controlSize(.large).padding(.horizontal, 12).padding(.top, 12)
      HStack {
        Button("Feedback") {
          store.page = .feedback
          store.openWindow()
        }
        Spacer()
        Button {
          Outside.open(Project.page)
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "star")
            Text("Star on GitHub")
          }
        }.accessibilityLabel("Star on GitHub")
      }.buttonStyle(.plain).font(.system(size: 11.5)).foregroundStyle(.secondary).padding(
        .horizontal, 14
      ).padding(.vertical, 10)
    }.frame(width: 340)
  }
}
