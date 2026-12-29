import AppKit
import SwiftUI

/** The octopus of the website, pixel for pixel. */
public enum Mascot {
  static let rows = [
    "...oloooo...", "..oloooooo..", ".oooooooooo.", ".oowwoowwoo.", "ooowkoowkooo", ".oowkoowkoo.", ".oooooooooo.",
    "..oooooooo..", ".oooooooo.oo", ".oo.oo.oo.oo", ".oo.oo.oo.oo", "oos.os.os.os",
  ]
  static let colors: [Character: NSColor] = [
    "o": NSColor(srgbRed: 1, green: 0.42, blue: 0.29, alpha: 1), "l": NSColor(srgbRed: 1, green: 0.64, blue: 0.54, alpha: 1),
    "s": NSColor(srgbRed: 0.79, green: 0.25, blue: 0.16, alpha: 1), "w": .white, "k": NSColor(srgbRed: 0.04, green: 0.16, blue: 0.23, alpha: 1),
  ]

  /** `template`: one colour with the eyes left open, as the menu bar wants it. */
  public static func image(pixel: CGFloat, template: Bool = false, faded: Bool = false) -> NSImage {
    let size = NSSize(width: 12 * pixel, height: CGFloat(rows.count) * pixel)
    let image = NSImage(size: size, flipped: true) { _ in
      for (y, row) in rows.enumerated() {
        for (x, c) in row.enumerated() {
          guard let color = colors[c], !(template && c == "k") else { continue }
          (template ? NSColor.black.withAlphaComponent(faded ? 0.4 : 1) : color).setFill()
          NSRect(x: CGFloat(x) * pixel, y: CGFloat(y) * pixel, width: pixel, height: pixel).fill()
        }
      }
      return true
    }
    image.isTemplate = template
    return image
  }
}
