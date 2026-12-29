import AppKit
import SwiftUI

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
    dark: Bool = false
  ) -> NSImage {
    let size = NSSize(width: 12 * pixel, height: CGFloat(rows.count) * pixel)
    let image = NSImage(size: size, flipped: true) { _ in
      for (y, row) in rows.enumerated() {
        for (x, c) in row.enumerated() {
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
