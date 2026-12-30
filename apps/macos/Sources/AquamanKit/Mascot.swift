import AppKit
import SwiftUI

/// A small mark for each agent, drawn for this app in the squares of the octopus. No one's logo.
enum AgentMark {
  static let all: [String: (color: UInt32, rows: [String])] = [
    "openclaw": (
      0xE5484D,
      [
        ".xx...xx.", "xx.....xx", "xx..x..xx", "xxx.x.xxx", ".xxxxxxx.", "..xxxxx..", "...xxx...",
        "..xx.xx..",
      ]
    ),
    "hermes": (
      0xD9A521,
      [
        "xx.....xx", "xxx...xxx", ".xxx.xxx.", "xxxxxxxxx", ".xxxxxxx.", "...xxx...", "..xx.xx..",
        "..x...x..",
      ]
    ),
    "claude-code": (
      0xD97757,
      [
        "....x....", ".x..x..x.", "..x.x.x..", "...xxx...", "xxxxxxxxx", "...xxx...", "..x.x.x..",
        ".x..x..x.", "....x....",
      ]
    ),
    "codex": (
      0x10A37F,
      [
        ".xxxxxxx.", "x.......x", "x.x.....x", "x..x....x", "x...x...x", "x..x....x", "x.x..xx.x",
        "x.......x", ".xxxxxxx.",
      ]
    ),
    "grok-build": (
      0x8A8F98,
      [
        ".xxxxx..x", "xx.....x.", "x.....x.x", "x....x..x", "x...x...x", "x..x....x", "x.x.....x",
        ".x.....xx", "x..xxxxx.",
      ]
    ),
    "antigravity": (
      0x4C8BF5,
      [
        "....x....", "...xxx...", "..xxxxx..", "..xx.xx..", ".xx...xx.", ".xx...xx.", "xx.....xx",
        "xx.....xx",
      ]
    ),
  ]
  static func image(_ agent: String, pixel: CGFloat) -> NSImage {
    let mark = all[agent]
    let part = { (shift: UInt32) in CGFloat((mark?.color ?? 0) >> shift & 0xFF) / 255 }
    let color = NSColor(srgbRed: part(16), green: part(8), blue: part(0), alpha: 1)
    return NSImage(size: NSSize(width: 9 * pixel, height: 9 * pixel), flipped: true) { _ in
      color.setFill()
      for (y, row) in (mark?.rows ?? []).enumerated() {
        for (x, c) in row.enumerated() where c == "x" {
          NSRect(x: CGFloat(x) * pixel, y: CGFloat(y) * pixel, width: pixel, height: pixel).fill()
        }
      }
      return true
    }
  }
}

/// The octopus of the website, pixel for pixel.
public enum Mascot {
  static let rows = [
    "...oloooo...", "..oloooooo..", ".oooooooooo.", ".oowwoowwoo.", "ooowkoowkooo", ".oowkoowkoo.",
    ".oooooooooo.",
    "..oooooooo..", ".oooooooo.oo", ".oo.oo.oo.oo", ".oo.oo.oo.oo", "oos.os.os.os",
  ]
  static let colors: [Character: NSColor] = [
    "o": NSColor(srgbRed: 1, green: 0.42, blue: 0.29, alpha: 1),
    "l": NSColor(srgbRed: 1, green: 0.64, blue: 0.54, alpha: 1),
    "s": NSColor(srgbRed: 0.79, green: 0.25, blue: 0.16, alpha: 1), "w": .white,
    "k": NSColor(srgbRed: 0.04, green: 0.16, blue: 0.23, alpha: 1),
  ]

  /// `template`: one colour with the eyes left open, as the menu bar wants it.
  /// `mark`: the same with an orange dot, which a template cannot have, so the
  /// colour of the bar is given with `dark`.
  public static func image(
    pixel: CGFloat, template: Bool = false, faded: Bool = false, mark: Bool = false,
    dark: Bool = false, asleep: Bool = false
  ) -> NSImage {
    let size = NSSize(width: 12 * pixel, height: CGFloat(rows.count) * pixel)
    let image = NSImage(size: size, flipped: true) { _ in
      for (y, row) in rows.enumerated() {
        for (x, c) in row.enumerated() {
          // Closed eyes are the skin with a line under it.
          let c: Character = asleep && (c == "w" || c == "k") ? (y == 5 ? "s" : "o") : c
          guard let color = colors[c], !((template || mark) && c == "k") else { continue }
          (template || mark
            ? (dark ? NSColor.white : .black).withAlphaComponent(faded ? 0.4 : 1) : color).setFill()
          NSRect(x: CGFloat(x) * pixel, y: CGFloat(y) * pixel, width: pixel, height: pixel).fill()
        }
      }
      if mark {
        let d = 5 * pixel
        let at = NSRect(x: size.width - d, y: 0, width: d, height: d)
        NSGraphicsContext.current?.compositingOperation = .clear
        NSBezierPath(ovalIn: at.insetBy(dx: -pixel, dy: -pixel)).fill()
        NSGraphicsContext.current?.compositingOperation = .sourceOver
        NSColor.systemOrange.setFill()
        NSBezierPath(ovalIn: at).fill()
      }
      return true
    }
    image.isTemplate = template
    return image
  }
}

/// The app's icon, small: the octopus on its tile, in whole pixels.
struct AppMark: View {
  var body: some View {
    Image(nsImage: Mascot.image(pixel: 2)).interpolation(.none).frame(width: 32, height: 32)
      .background(
        Color(red: 0.25, green: 0.76, blue: 0.75), in: RoundedRectangle(cornerRadius: 7))
  }
}
