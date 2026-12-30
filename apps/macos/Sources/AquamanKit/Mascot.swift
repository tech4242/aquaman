import AppKit
import SwiftUI

/// Draws a picture given as lines of letters, one square for each letter that has a colour.
private func squares(
  _ rows: [String], _ pixel: CGFloat, _ color: (Character, Int) -> NSColor?
) {
  for (y, row) in rows.enumerated() {
    for (x, c) in row.enumerated() {
      guard let color = color(c, y) else { continue }
      color.setFill()
      NSRect(x: CGFloat(x) * pixel, y: CGFloat(y) * pixel, width: pixel, height: pixel).fill()
    }
  }
}

/// A mark for each agent and vault: what its own icon looks like, drawn again in squares, 16 by 16.
enum Mark {
  static let all: [String: (colors: [Character: UInt32], rows: [String])] = [
    "1password": (
      ["b": 0x1A6FE8, "w": 0xFFFFFF],
      [
        ".....bbbbbb.....",
        "...bbbbbbbbbb...",
        "..bbbbwwwwbbbb..",
        ".bbbwwwwwwwwbbb.",
        ".bbwwwwbbwwwwbb.",
        "bbbwwwbbbbwwwbbb",
        "bbwwwwbbbbwwwwbb",
        "bbwwwwwbbbwwwwbb",
        "bbwwwwbbbwwwwwbb",
        "bbwwwwbbbbwwwwbb",
        "bbbwwwbbbbwwwbbb",
        ".bbwwwwbbwwwwbb.",
        ".bbbwwwwwwwwbbb.",
        "..bbbbwwwwbbbb..",
        "...bbbbbbbbbb...",
        ".....bbbbbb.....",
      ]
    ),
    "bitwarden": (
      ["b": 0x175DDC, "w": 0xFFFFFF],
      [
        "..bbbbbbbbbbbb..",
        ".bbbbbbbbbbbbbb.",
        "bbbbbbbbbbbbbbbb",
        "bbbbwwwwwwwwbbbb",
        "bbbbwwwwbbbwbbbb",
        "bbbbwwwwbbbwbbbb",
        "bbbbwwwwbbbwbbbb",
        "bbbbwwwwbbbwbbbb",
        "bbbbwwwwbbbwbbbb",
        "bbbbwwwwbbbwbbbb",
        "bbbbbwwwbbwbbbbb",
        "bbbbbwwwbbwbbbbb",
        "bbbbbbwwbwbbbbbb",
        "bbbbbbbwwbbbbbbb",
        ".bbbbbbbbbbbbbb.",
        "..bbbbbbbbbbbb..",
      ]
    ),
    "keepassxc": (
      ["g": 0x6CBF4B, "d": 0x243B2A],
      [
        ".....gggggg.....",
        "...gggddddggg...",
        "..ggdddggdddgg..",
        ".ggdddggggdddgg.",
        ".gdddggddggdddg.",
        "ggdddggddggdddgg",
        "gddddggggggddddg",
        "gdddddggggdddddg",
        "gddddddggddddddg",
        "gddddddggddddddg",
        "ggdddddggggdddgg",
        ".gdddddggdddddg.",
        ".ggddddggggddgg.",
        "..ggdddggdddgg..",
        "...gggddddggg...",
        ".....gggggg.....",
      ]
    ),
    "keeper": (
      ["k": 0x1B1B1D, "y": 0xFFC700],
      [
        "..kkkkkkkkkkkk..",
        ".kkkkkkkkkkkkkk.",
        "kkkkkkkkkkkkkkkk",
        "kkkyykkkkkyyykkk",
        "kkkyykkkkyyykkkk",
        "kkkyykkkyyykkkkk",
        "kkkyykkyyykkkkkk",
        "kkkyykyyykkkkkkk",
        "kkkyykyyykkkkkkk",
        "kkkyykkyyykkkkkk",
        "kkkyykkkyyykkkkk",
        "kkkyykkkkyyykkkk",
        "kkkyykkkkkyyykkk",
        "kkkkkkkkkkkkkkkk",
        ".kkkkkkkkkkkkkk.",
        "..kkkkkkkkkkkk..",
      ]
    ),
    "vault": (
      ["k": 0x1B1B1D, "y": 0xFFD814],
      [
        "..kkkkkkkkkkkk..",
        ".kkkkkkkkkkkkkk.",
        "kkkkkkkkkkkkkkkk",
        "kyyyyyyyyyyyyyyk",
        "kkyyyyyyyyyyyykk",
        "kkkyykykkykyykkk",
        "kkkyykykkykyykkk",
        "kkkkyyyyyyyykkkk",
        "kkkkyyykkyyykkkk",
        "kkkkkyykkyykkkkk",
        "kkkkkkyyyykkkkkk",
        "kkkkkkyyyykkkkkk",
        "kkkkkkkyykkkkkkk",
        "kkkkkkkyykkkkkkk",
        ".kkkkkkkkkkkkkk.",
        "..kkkkkkkkkkkk..",
      ]
    ),
    "keychain": (
      ["g": 0xE3AE34, "d": 0xB9831A, "s": 0xB4BBC4, "t": 0x858D98],
      [
        "................",
        "..........sss...",
        "..gggg...sssst..",
        ".gggggg.sst.tst.",
        "gggddggdss...st.",
        "ggd..ggdss..sst.",
        "ggd..ggd.sssst..",
        "ggggggd..ssst...",
        ".ggggd....st....",
        "..ggd.....sts...",
        "..ggd.....sst...",
        "..gggd....st....",
        "..gggd....sts...",
        "..ggd.....sst...",
        "..gggd.....t....",
        "...gd...........",
      ]
    ),
    "encrypted-file": (
      ["p": 0xDCE7EA, "e": 0x7FA3AE, "k": 0x2B6777],
      [
        "..eeeeeeee......",
        "..eppppppee.....",
        "..eppppppepe....",
        "..eppppppeppe...",
        "..eppppppeeeee..",
        "..eppkkkkpppee..",
        "..epkkppkkppee..",
        "..epkppppkppee..",
        "..ekkkkkkkkpee..",
        "..ekkkppkkkpee..",
        "..ekkkppkkkpee..",
        "..ekkkkkkkkpee..",
        "..ekkkkkkkkpee..",
        "..epppppppppee..",
        "..eeeeeeeeeeee..",
        "................",
      ]
    ),
    "openclaw": (
      ["r": 0xF04E43, "d": 0xB92F2A, "k": 0x14171C, "t": 0x3FE0C8],
      [
        "....r......r....",
        ".....r....r.....",
        ".....rrrrrr.....",
        "...rrrrrrrrrr...",
        "..rrrrrrrrrrrr..",
        "..rrrkkrrkkrrr..",
        "r.rrrktrrktrrr.r",
        "rrrrrrrrrrrrrrrr",
        "rrrrrrrrrrrrrrrr",
        "rr.rrrrrrrrrr.rr",
        "...rrrrrrrrrr...",
        "...drrrrrrrrd...",
        "....drrrrrrd....",
        ".....dddddd.....",
        ".....rr..rr.....",
        ".....dd..dd.....",
      ]
    ),
    "hermes": (
      ["g": 0xC98F14, "y": 0xF5C542, "s": 0xE0A92B],
      [
        ".......gg.......",
        "......gyyg......",
        ".......gg.......",
        "gyyyyy.gg.yyyyyg",
        ".gyyyyyggyyyyyg.",
        "..ggyyyggyyygg..",
        "....gggggggg....",
        ".....ssggss.....",
        "....ss.gg.ss....",
        ".....ssggss.....",
        "......sggs......",
        ".....ssggss.....",
        ".....s.gg.s.....",
        ".....ssggss.....",
        ".......gg.......",
        ".......gg.......",
      ]
    ),
    "claude-code": (
      ["c": 0xD97757, "k": 0x1D1A18],
      [
        "................",
        "................",
        "................",
        "..cccccccccccc..",
        "..cccccccccccc..",
        "..cckcccccckcc..",
        "..cckcccccckcc..",
        "cccccccccccccccc",
        "cccccccccccccccc",
        "..cccccccccccc..",
        "..cccccccccccc..",
        "...c.c....c.c...",
        "...c.c....c.c...",
        "................",
        "................",
        "................",
      ]
    ),
    "codex": (
      ["b": 0x5A8BFF, "v": 0x7A5CF5, "w": 0xFFFFFF],
      [
        ".......bb.......",
        "......bbbb......",
        ".....bbbbbb.....",
        "..bbbbbbbbbbbb..",
        ".bbbbbbbbbbbbbv.",
        ".bbbwwbbbbbbbvv.",
        ".bbbbwwbbbbbvvv.",
        ".bbbbbwwbbvvvvv.",
        ".bbbbbwwbvvvvvv.",
        ".bbbbwwbvvvvvvv.",
        ".bbbwwbvwwwwvvv.",
        ".bbbbvvvvvvvvvv.",
        "..bbvvvvvvvvvv..",
        ".....vvvvvv.....",
        "......vvvv......",
        ".......vv.......",
      ]
    ),
    "grok-build": (
      ["k": 0x131316, "w": 0xFFFFFF],
      [
        "..kkkkkkkkkkkk..",
        ".kkkkkkkkkkkkkk.",
        "kkkkkkkkkkkkkwkk",
        "kkkkkwwwwwwkwkkk",
        "kkkkwwkkkkkwkkkk",
        "kkkwwkkkkkwkwkkk",
        "kkkwkkkkkwkkwkkk",
        "kkkwkkkkwkkkwkkk",
        "kkkwkkkwkkkkwkkk",
        "kkkwkkwkkkkkwkkk",
        "kkkwkwkkkkkwwkkk",
        "kkkkwkkkkkwwkkkk",
        "kkkwkwwwwwwkkkkk",
        "kkkkkkkkkkkkkkkk",
        ".kkkkkkkkkkkkkk.",
        "..kkkkkkkkkkkk..",
      ]
    ),
    "copilot": (
      ["k": 0x1F2328, "w": 0xFFFFFF, "v": 0xA371F7],
      [
        "..kkkkkkkkkkkk..",
        ".kkkkkkkkkkkkkk.",
        "kkkwwwwwwwwwwkkk",
        "kkwwkkkwwkkkwwkk",
        "kkwkkkkwwkkkkwkk",
        "kkwkkkkwwkkkkwkk",
        "kkwwkkkwwkkkwwkk",
        "kkwwwwwkkwwwwwkk",
        "kwwwwwwwwwwwwwwk",
        "kwwkkkkkkkkkkwwk",
        "kwwkkvkkkkvkkwwk",
        "kwwkkvkkkkvkkwwk",
        "kkwwkkkkkkkkwwkk",
        "kkkwwwwwwwwwwkkk",
        ".kkkkkkkkkkkkkk.",
        "..kkkkkkkkkkkk..",
      ]
    ),
    "antigravity": (
      [
        "r": 0xF0503C, "o": 0xF98B2B, "y": 0xF9C22E, "g": 0x3BB35A, "t": 0x2FA6C9, "b": 0x3E82F7,
        "w": 0xFFFFFF,
      ],
      [
        "..wwwwwwwwwwww..",
        ".wwwwwwwwwwwwww.",
        "wwwwwwwwwwwwwwww",
        "wwwwwwwrrwwwwwww",
        "wwwwwwrrrrwwwwww",
        "wwwwwgggooowwwww",
        "wwwwwtttyyywwwww",
        "wwwwtttwwyyywwww",
        "wwwwbbwwwwbbwwww",
        "wwwwbbwwwwbbwwww",
        "wwwbbbwwwwbbbwww",
        "wwwbbwwwwwwbbwww",
        "wwwbbwwwwwwbbwww",
        "wwbbbwwwwwwbbbww",
        ".wwwwwwwwwwwwww.",
        "..wwwwwwwwwwww..",
      ]
    ),
  ]
  @MainActor private static var drawn: [String: NSImage] = [:]
  @MainActor static func image(_ name: String, pixel: CGFloat = 1) -> NSImage {
    if let have = drawn["\(name) \(pixel)"] { return have }
    let mark = all[name] ?? ([:], [])
    let colors = mark.colors.mapValues { rgb in
      let part = { (shift: UInt32) in CGFloat(rgb >> shift & 0xFF) / 255 }
      return NSColor(srgbRed: part(16), green: part(8), blue: part(0), alpha: 1)
    }
    let image = NSImage(size: NSSize(width: 16 * pixel, height: 16 * pixel), flipped: true) { _ in
      squares(mark.rows, pixel) { c, _ in colors[c] }
      return true
    }
    drawn["\(name) \(pixel)"] = image
    return image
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
      squares(rows, pixel) { c, y in
        // Closed eyes are the skin with a line under it.
        let c: Character = asleep && (c == "w" || c == "k") ? (y == 5 ? "s" : "o") : c
        guard let color = colors[c], !((template || mark) && c == "k") else { return nil }
        return template || mark
          ? (dark ? NSColor.white : .black).withAlphaComponent(faded ? 0.4 : 1) : color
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
