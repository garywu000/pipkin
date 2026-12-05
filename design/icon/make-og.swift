// Draws the website's link preview (Open Graph card, 1200x630) in the Lumen look: graphite, a faint grid,
// one sage light, the Pipkin mark and the headline.
// Usage: swift design/icon/make-og.swift <out.png> <logo.png>
import AppKit

let args = CommandLine.arguments
guard args.count == 3, let logo = NSImage(contentsOfFile: args[2]) else {
    FileHandle.standardError.write("usage: make-og.swift <out.png> <logo.png>\n".data(using: .utf8)!)
    exit(2)
}
let size = CGSize(width: 1200, height: 630)
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width), pixelsHigh: Int(size.height),
                           bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                           colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let ctx = NSGraphicsContext.current!.cgContext
ctx.translateBy(x: 0, y: size.height); ctx.scaleBy(x: 1, y: -1)   // top-left origin

func rgb(_ hex: Int, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}
func gradient(_ colors: [NSColor]) -> CGGradient {
    CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors.map { $0.cgColor } as CFArray, locations: nil)!
}

rgb(0x08090b).setFill(); CGRect(origin: .zero, size: size).fill()
rgb(0xffffff, 0.04).setStroke()
let grid = NSBezierPath()
for gx in stride(from: 0.0, through: size.width, by: 40) { grid.move(to: CGPoint(x: gx, y: 0)); grid.line(to: CGPoint(x: gx, y: size.height)) }
for gy in stride(from: 0.0, through: size.height, by: 40) { grid.move(to: CGPoint(x: 0, y: gy)); grid.line(to: CGPoint(x: size.width, y: gy)) }
grid.lineWidth = 1; grid.stroke()
ctx.drawRadialGradient(gradient([rgb(0x08090b, 0), rgb(0x08090b, 1)]), startCenter: CGPoint(x: 600, y: 250), startRadius: 120,
                       endCenter: CGPoint(x: 600, y: 250), endRadius: 640, options: [.drawsAfterEndLocation])
ctx.saveGState(); ctx.scaleBy(x: 2, y: 1)
ctx.drawRadialGradient(gradient([rgb(0x7cc4a0, 0.24), rgb(0x7cc4a0, 0)]), startCenter: CGPoint(x: 300, y: 0), startRadius: 0,
                       endCenter: CGPoint(x: 300, y: 0), endRadius: 360, options: [])
ctx.restoreGState()

func draw(_ text: String, size pt: CGFloat, weight: NSFont.Weight, color: NSColor, top: CGFloat, kern: CGFloat = 0) {
    let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: pt, weight: weight), .foregroundColor: color, .kern: kern]
    let s = NSAttributedString(string: text, attributes: attrs)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
    s.draw(at: CGPoint(x: (size.width - s.size().width) / 2, y: top))
    NSGraphicsContext.restoreGraphicsState()
}

// The mark, with a soft sage glow under it.
let mark = CGRect(x: 600 - 72, y: 112, width: 144, height: 144)
ctx.drawRadialGradient(gradient([rgb(0x4fae84, 0.35), rgb(0x4fae84, 0)]), startCenter: CGPoint(x: mark.midX, y: mark.midY + 10), startRadius: 0,
                       endCenter: CGPoint(x: mark.midX, y: mark.midY + 10), endRadius: 150, options: [])
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
logo.draw(in: mark, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: [.interpolation: NSImageInterpolation.high])
NSGraphicsContext.restoreGraphicsState()

draw("Your local AI workbench.", size: 68, weight: .semibold, color: rgb(0xf2f4f3), top: 296, kern: -1.6)
draw("Open models on your own machine, with an agent that asks before it acts.", size: 26, weight: .regular, color: rgb(0x9aa39f), top: 396)
draw("PIPKIN  ·  FREE FOR MAC & WINDOWS  ·  OPEN SOURCE", size: 17, weight: .semibold, color: rgb(0x7cc4a0), top: 500, kern: 2.4)

NSGraphicsContext.restoreGraphicsState()
guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
try png.write(to: URL(fileURLWithPath: args[1]))
