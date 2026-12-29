// Writes the app's icon set: swift icon.swift <folder>.iconset <mascot.txt>
import AppKit

let rows = try! String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8).split(
  separator: "\n"
).map(Array.init)
let colors: [Character: (CGFloat, CGFloat, CGFloat)] = [
  "o": (1, 0.42, 0.29), "l": (1, 0.64, 0.54), "s": (0.79, 0.25, 0.16), "w": (1, 1, 1),
  "k": (0.04, 0.16, 0.23),
]
let out = CommandLine.arguments[1]
try! FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let n = size * scale
    let bits = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: n, pixelsHigh: n, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bits)
    let s = CGFloat(n)
    let edge = n <= 32 ? 0 : (s * 0.098).rounded()
    let tile = NSRect(x: edge, y: edge, width: s - 2 * edge, height: s - 2 * edge)
    NSColor(srgbRed: 0.25, green: 0.76, blue: 0.75, alpha: 1).setFill()
    NSBezierPath(roundedRect: tile, xRadius: tile.width * 0.2237, yRadius: tile.width * 0.2237)
      .fill()
    // Whole pixels at every size, so the drawing stays sharp.
    let p = max(1, (tile.width * 0.8 / 12).rounded(.down))
    let w = p * 12
    let h = p * CGFloat(rows.count)
    let x0 = ((s - w) / 2).rounded()
    let y0 = ((s + h) / 2).rounded()
    for (y, row) in rows.enumerated() {
      for (x, c) in row.enumerated() {
        guard let c = colors[c] else { continue }
        NSColor(srgbRed: c.0, green: c.1, blue: c.2, alpha: 1).setFill()
        NSRect(x: x0 + CGFloat(x) * p, y: y0 - CGFloat(y + 1) * p, width: p, height: p).fill()
      }
    }
    NSGraphicsContext.restoreGraphicsState()
    try! bits.representation(using: .png, properties: [:])!.write(
      to: URL(fileURLWithPath: "\(out)/icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png"))
  }
}
