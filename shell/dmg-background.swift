// Draws the Pipkin installer window's backdrop in the Lumen look: near-black graphite, one soft sage light from
// the top, the Pipkin mark, and a quiet arrow from the app to Applications.
// Usage: swift shell/dmg-background.swift <out.png> <scale> <logo.png>   (make-dmg.sh joins 1x and 2x into a TIFF)
import AppKit

let args = CommandLine.arguments
guard args.count == 4, let scale = Double(args[2]) else {
    FileHandle.standardError.write("usage: dmg-background.swift <out.png> <scale> <logo.png>\n".data(using: .utf8)!)
    exit(2)
}
let size = CGSize(width: 640, height: 400)   // keep in sync with make-dmg.sh's window bounds and icon positions
let appCenter = CGPoint(x: 170, y: 220), applicationsCenter = CGPoint(x: 470, y: 220)   // top-left origin, like Finder

let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
                           bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                           colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
rep.size = size
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let ctx = NSGraphicsContext.current!.cgContext
ctx.translateBy(x: 0, y: size.height)
ctx.scaleBy(x: 1, y: -1)   // top-left coordinates, matching Finder's icon positions

func rgb(_ hex: Int, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}

// Graphite background, a faint grid, and a sage light from the top edge.
rgb(0x08090b).setFill()
CGRect(origin: .zero, size: size).fill()
rgb(0xffffff, 0.035).setStroke()
let grid = NSBezierPath()
for gx in stride(from: 0.0, through: size.width, by: 32) { grid.move(to: CGPoint(x: gx, y: 0)); grid.line(to: CGPoint(x: gx, y: size.height)) }
for gy in stride(from: 0.0, through: size.height, by: 32) { grid.move(to: CGPoint(x: 0, y: gy)); grid.line(to: CGPoint(x: size.width, y: gy)) }
grid.lineWidth = 0.5
grid.stroke()
let fade = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                      colors: [rgb(0x08090b, 0).cgColor, rgb(0x08090b, 1).cgColor] as CFArray, locations: [0, 1])!
ctx.drawRadialGradient(fade, startCenter: CGPoint(x: size.width / 2, y: 150), startRadius: 60,
                       endCenter: CGPoint(x: size.width / 2, y: 150), endRadius: 360, options: [.drawsAfterEndLocation])
let light = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                       colors: [rgb(0x7cc4a0, 0.20).cgColor, rgb(0x7cc4a0, 0).cgColor] as CFArray, locations: [0, 1])!
ctx.saveGState()
ctx.scaleBy(x: 1.8, y: 1)
ctx.drawRadialGradient(light, startCenter: CGPoint(x: size.width / 2 / 1.8, y: 0), startRadius: 0,
                       endCenter: CGPoint(x: size.width / 2 / 1.8, y: 0), endRadius: 230, options: [])
ctx.restoreGState()

func draw(_ text: String, size pt: CGFloat, weight: NSFont.Weight, color: NSColor, centerX: CGFloat, top: CGFloat, kern: CGFloat = 0) {
    let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: pt, weight: weight), .foregroundColor: color, .kern: kern]
    let s = NSAttributedString(string: text, attributes: attrs)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
    s.draw(at: CGPoint(x: centerX - s.size().width / 2, y: top))
    NSGraphicsContext.restoreGraphicsState()
}

// The mark and the headline.
if let logo = NSImage(contentsOfFile: args[3]) {
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
    logo.draw(in: CGRect(x: size.width / 2 - 17, y: 30, width: 34, height: 34))
    NSGraphicsContext.restoreGraphicsState()
}
draw("Your local AI workbench.", size: 21, weight: .semibold, color: rgb(0xeef1f6), centerX: size.width / 2, top: 76, kern: -0.4)

// Arrow from the app to Applications: a dotted run ending in a sage chevron.
let y = appCenter.y
let from = appCenter.x + 78, to = applicationsCenter.x - 78
rgb(0xffffff, 0.28).setFill()
var x = from
while x < to - 16 {
    NSBezierPath(ovalIn: CGRect(x: x - 2, y: y - 2, width: 4, height: 4)).fill()
    x += 12
}
let chevron = NSBezierPath()
chevron.move(to: CGPoint(x: to - 12, y: y - 8))
chevron.line(to: CGPoint(x: to - 3, y: y))
chevron.line(to: CGPoint(x: to - 12, y: y + 8))
chevron.lineWidth = 2.4
chevron.lineCapStyle = .round
chevron.lineJoinStyle = .round
rgb(0x7cc4a0, 0.9).setStroke()
chevron.stroke()

draw("Drag Pipkin into Applications, then open it from Launchpad or Spotlight.",
     size: 12.5, weight: .regular, color: rgb(0x8a93a2), centerX: size.width / 2, top: 344)

NSGraphicsContext.restoreGraphicsState()
guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
try png.write(to: URL(fileURLWithPath: args[1]))
