// Draws the Pipkin app icon (Lumen): a graphite squircle lit by one sage light, a glass chat bubble and a
// glowing prompt. One source for every size: the Mac .icns, the Windows .ico, the app's favicon and the website.
// Usage: swift design/icon/make-icon.swift <out.png> <pixels> [--flat]
//   --flat draws edge to edge (no macOS margin or shadow), for small favicons and the Windows icon.
import AppKit

let args = CommandLine.arguments
guard args.count >= 3, let px = Int(args[2]) else {
    FileHandle.standardError.write("usage: make-icon.swift <out.png> <pixels> [--flat]\n".data(using: .utf8)!)
    exit(2)
}
let flat = args.contains("--flat")
let S = CGFloat(px)
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let ctx = NSGraphicsContext.current!.cgContext
ctx.translateBy(x: 0, y: S); ctx.scaleBy(x: 1, y: -1)   // top-left origin
let u = S / 1024   // design units: a 1024 canvas

func rgb(_ hex: Int, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: a)
}
func gradient(_ stops: [(CGColor, CGFloat)]) -> CGGradient {
    CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: stops.map { $0.0 } as CFArray, locations: stops.map { $0.1 })!
}
/// A continuous-corner (squircle-like) rounded rect, close to Apple's icon shape.
func squircle(_ r: CGRect, _ radius: CGFloat) -> CGPath {
    let p = CGMutablePath(); let k: CGFloat = 1.28   // corner smoothing
    let x0 = r.minX, y0 = r.minY, x1 = r.maxX, y1 = r.maxY, c = radius * k
    p.move(to: CGPoint(x: x0 + c, y: y0))
    p.addLine(to: CGPoint(x: x1 - c, y: y0))
    p.addCurve(to: CGPoint(x: x1, y: y0 + c), control1: CGPoint(x: x1 - c * 0.28, y: y0), control2: CGPoint(x: x1, y: y0 + c * 0.28))
    p.addLine(to: CGPoint(x: x1, y: y1 - c))
    p.addCurve(to: CGPoint(x: x1 - c, y: y1), control1: CGPoint(x: x1, y: y1 - c * 0.28), control2: CGPoint(x: x1 - c * 0.28, y: y1))
    p.addLine(to: CGPoint(x: x0 + c, y: y1))
    p.addCurve(to: CGPoint(x: x0, y: y1 - c), control1: CGPoint(x: x0 + c * 0.28, y: y1), control2: CGPoint(x: x0, y: y1 - c * 0.28))
    p.addLine(to: CGPoint(x: x0, y: y0 + c))
    p.addCurve(to: CGPoint(x: x0 + c, y: y0), control1: CGPoint(x: x0, y: y0 + c * 0.28), control2: CGPoint(x: x0 + c * 0.28, y: y0))
    p.closeSubpath(); return p
}

// macOS icon grid: 824 body inside 1024 with room for the shadow. Flat: full bleed with a softer corner.
let body = flat ? CGRect(x: 0, y: 0, width: 1024 * u, height: 1024 * u) : CGRect(x: 100 * u, y: 92 * u, width: 824 * u, height: 824 * u)
let radius = (flat ? 200 : 185) * u
let shape = squircle(body, radius)

if !flat {   // soft drop shadow under the tile
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: 12 * u), blur: 30 * u, color: rgb(0x000000, 0.35))
    ctx.addPath(shape); ctx.setFillColor(rgb(0x2a7352)); ctx.fillPath()
    ctx.restoreGState()
}

// The tile: Pipkin green, lit from the top. One colour, so it reads in a row of icons at a glance.
ctx.saveGState()
ctx.addPath(shape); ctx.clip()
ctx.drawLinearGradient(gradient([(rgb(0x4fae84), 0), (rgb(0x2f7d5b), 0.55), (rgb(0x1f5c42), 1)]),
                       start: CGPoint(x: body.minX + body.width * 0.2, y: body.minY), end: CGPoint(x: body.maxX - body.width * 0.2, y: body.maxY),
                       options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
ctx.saveGState()
ctx.translateBy(x: body.minX + body.width * 0.3, y: body.minY); ctx.scaleBy(x: 1.5, y: 1)
ctx.drawRadialGradient(gradient([(rgb(0xd9f5e6, 0.38), 0), (rgb(0xd9f5e6, 0), 1)]),
                       startCenter: .zero, startRadius: 0, endCenter: .zero, endRadius: body.width * 0.62, options: [])
ctx.restoreGState()
ctx.restoreGState()
// A faint light edge along the top, like a glass rim.
ctx.saveGState()
ctx.addPath(shape); ctx.setLineWidth(max(1, 4 * u)); ctx.replacePathWithStrokedPath(); ctx.clip()
ctx.drawLinearGradient(gradient([(rgb(0xffffff, 0.45), 0), (rgb(0xffffff, 0.0), 0.5)]),
                       start: CGPoint(x: body.midX, y: body.minY), end: CGPoint(x: body.midX, y: body.maxY), options: [])
ctx.restoreGState()

// The mark: one bold white chat bubble with the prompt cut out of it.
let b = CGRect(x: body.minX + body.width * 0.18, y: body.minY + body.height * 0.215, width: body.width * 0.64, height: body.height * 0.50)
let br = b.height * 0.36
let bubble = CGMutablePath()
let tailLeft = b.minX + b.width * 0.16, tailRight = b.minX + b.width * 0.40
let tip = CGPoint(x: b.minX + b.width * 0.10, y: b.maxY + b.height * 0.27)
bubble.move(to: CGPoint(x: b.midX, y: b.minY))
bubble.addArc(tangent1End: CGPoint(x: b.maxX, y: b.minY), tangent2End: CGPoint(x: b.maxX, y: b.maxY), radius: br)
bubble.addArc(tangent1End: CGPoint(x: b.maxX, y: b.maxY), tangent2End: CGPoint(x: b.minX, y: b.maxY), radius: br)
bubble.addLine(to: CGPoint(x: tailRight, y: b.maxY))
bubble.addArc(tangent1End: tip, tangent2End: CGPoint(x: tailLeft, y: b.maxY), radius: 14 * u)
bubble.addLine(to: CGPoint(x: tailLeft, y: b.maxY))
bubble.addArc(tangent1End: CGPoint(x: b.minX, y: b.maxY), tangent2End: CGPoint(x: b.minX, y: b.minY), radius: br)
bubble.addArc(tangent1End: CGPoint(x: b.minX, y: b.minY), tangent2End: CGPoint(x: b.maxX, y: b.minY), radius: br)
bubble.closeSubpath()

// The prompt ">_", as thick strokes turned into shapes so they can be cut out of the bubble.
let gw = b.height * (px <= 64 ? 0.17 : 0.14)
let cx = b.minX + b.width * 0.27, cy = b.midY
let prompt = CGMutablePath()
prompt.move(to: CGPoint(x: cx, y: cy - b.height * 0.19))
prompt.addLine(to: CGPoint(x: cx + b.width * 0.15, y: cy))
prompt.addLine(to: CGPoint(x: cx, y: cy + b.height * 0.19))
prompt.move(to: CGPoint(x: b.minX + b.width * 0.52, y: cy + b.height * 0.19))
prompt.addLine(to: CGPoint(x: b.minX + b.width * 0.73, y: cy + b.height * 0.19))
let cut = prompt.copy(strokingWithWidth: gw, lineCap: .round, lineJoin: .round, miterLimit: 10)

// Bubble and cut-out in one layer, so the shadow follows the finished shape and the prompt shows the green.
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: 10 * u), blur: 26 * u, color: rgb(0x0b3a26, 0.40))
ctx.beginTransparencyLayer(auxiliaryInfo: nil)
ctx.saveGState()
ctx.addPath(bubble); ctx.clip()
ctx.drawLinearGradient(gradient([(rgb(0xffffff), 0), (rgb(0xe3f2ea), 1)]),
                       start: CGPoint(x: b.midX, y: b.minY), end: CGPoint(x: b.midX, y: b.maxY + b.height * 0.27), options: [])
ctx.restoreGState()
ctx.setBlendMode(.clear)
ctx.addPath(cut); ctx.fillPath()
ctx.endTransparencyLayer()
ctx.restoreGState()

NSGraphicsContext.restoreGraphicsState()
guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
try png.write(to: URL(fileURLWithPath: args[1]))
