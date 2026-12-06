// Quick Ask: global shortcut → frozen, dimmed screen → drag a region → a floating card next to it that asks a
// local vision model. See PipkinQuickAsk.h. The capture, the overlay and the card's window are native; the card's
// contents are the page at /quickask on Pipkin's local server.
#import "PipkinQuickAsk.h"
#import <Carbon/Carbon.h>
#import <QuartzCore/QuartzCore.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <WebKit/WebKit.h>

static const CGFloat kCardWidth = 360;
static const CGFloat kCardGap = 12;
static const CGFloat kScreenMargin = 8;
static const CGFloat kMinSelection = 8;
static const NSUInteger kMaxImageChars = 1350000;   // under the server's MAX_IMAGE_LENGTH (1,400,000)
static const CGFloat kMaxLongSide = 1600;
static const CGFloat kThumbLongSide = 240;
static NSString *const kDefaultCode = @"Space";

static BOOL QAReduceMotion(void) { return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion; }

static CAMediaTimingFunction *QAEase(void) {
    return [CAMediaTimingFunction functionWithControlPoints:0.22 :1.0 :0.36 :1.0];
}

#pragma mark - Shortcut keys

/// KeyboardEvent.code → (virtual key code, label). Only keys that make sense with modifiers.
static NSDictionary<NSString *, NSArray *> *QAKeyTable(void) {
    static NSDictionary *table;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSMutableDictionary *t = [NSMutableDictionary dictionary];
        const int letters[26] = {kVK_ANSI_A, kVK_ANSI_B, kVK_ANSI_C, kVK_ANSI_D, kVK_ANSI_E, kVK_ANSI_F, kVK_ANSI_G,
            kVK_ANSI_H, kVK_ANSI_I, kVK_ANSI_J, kVK_ANSI_K, kVK_ANSI_L, kVK_ANSI_M, kVK_ANSI_N, kVK_ANSI_O, kVK_ANSI_P,
            kVK_ANSI_Q, kVK_ANSI_R, kVK_ANSI_S, kVK_ANSI_T, kVK_ANSI_U, kVK_ANSI_V, kVK_ANSI_W, kVK_ANSI_X, kVK_ANSI_Y,
            kVK_ANSI_Z};
        for (int i = 0; i < 26; i++) {
            NSString *letter = [NSString stringWithFormat:@"%c", 'A' + i];
            t[[@"Key" stringByAppendingString:letter]] = @[@(letters[i]), letter];
        }
        const int digits[10] = {kVK_ANSI_0, kVK_ANSI_1, kVK_ANSI_2, kVK_ANSI_3, kVK_ANSI_4, kVK_ANSI_5, kVK_ANSI_6,
            kVK_ANSI_7, kVK_ANSI_8, kVK_ANSI_9};
        for (int i = 0; i < 10; i++) t[[NSString stringWithFormat:@"Digit%d", i]] = @[@(digits[i]), [NSString stringWithFormat:@"%d", i]];
        const int functions[12] = {kVK_F1, kVK_F2, kVK_F3, kVK_F4, kVK_F5, kVK_F6, kVK_F7, kVK_F8, kVK_F9, kVK_F10,
            kVK_F11, kVK_F12};
        for (int i = 0; i < 12; i++) t[[NSString stringWithFormat:@"F%d", i + 1]] = @[@(functions[i]), [NSString stringWithFormat:@"F%d", i + 1]];
        [t addEntriesFromDictionary:@{
            @"Space": @[@(kVK_Space), @"Space"], @"Slash": @[@(kVK_ANSI_Slash), @"/"], @"Period": @[@(kVK_ANSI_Period), @"."],
            @"Comma": @[@(kVK_ANSI_Comma), @","], @"Semicolon": @[@(kVK_ANSI_Semicolon), @";"],
            @"Quote": @[@(kVK_ANSI_Quote), @"'"], @"BracketLeft": @[@(kVK_ANSI_LeftBracket), @"["],
            @"BracketRight": @[@(kVK_ANSI_RightBracket), @"]"], @"Backslash": @[@(kVK_ANSI_Backslash), @"\\"],
            @"Minus": @[@(kVK_ANSI_Minus), @"-"], @"Equal": @[@(kVK_ANSI_Equal), @"="], @"Backquote": @[@(kVK_ANSI_Grave), @"`"],
        }];
        table = t;
    });
    return table;
}

static NSString *QAShortcutLabel(NSString *code, UInt32 mods) {
    NSMutableString *label = [NSMutableString string];
    if (mods & controlKey) [label appendString:@"⌃"];
    if (mods & optionKey) [label appendString:@"⌥"];
    if (mods & shiftKey) [label appendString:@"⇧"];
    if (mods & cmdKey) [label appendString:@"⌘"];
    [label appendString:QAKeyTable()[code][1] ?: code];
    return label;
}

#pragma mark - Small views and windows

@interface QAPanel : NSPanel
@property (nonatomic, copy) void (^onEscape)(void);
@end

@implementation QAPanel
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return NO; }
- (void)cancelOperation:(id)sender { if (self.onEscape) self.onEscape(); }
- (void)keyDown:(NSEvent *)event {
    if (event.keyCode == kVK_Escape && self.onEscape) self.onEscape();
    else [super keyDown:event];
}
@end

@interface QAWebView : WKWebView
@property (nonatomic, strong) NSEvent *lastMouseDown;
@end

@implementation QAWebView
- (void)mouseDown:(NSEvent *)event {
    self.lastMouseDown = event;
    [super mouseDown:event];
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
@end

@class QAOverlayView;

@interface PipkinQuickAsk () <WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, weak) id<PipkinQuickAskHost> host;
@property (nonatomic, strong) NSMutableArray<QAPanel *> *overlays;
@property (nonatomic, weak) QAOverlayView *selectionView;
@property (nonatomic, strong) QAPanel *card;
@property (nonatomic, strong) QAWebView *webView;
@property (nonatomic, assign) BOOL pageReady, pageLoading, capturing, holding, sent, cardShown, cardStarted;
@property (nonatomic, assign) NSInteger loadedPort;
@property (nonatomic, strong) NSMutableArray<void (^)(void)> *whenReady;
@property (nonatomic, assign) EventHotKeyRef hotKey;
@property (nonatomic, assign) EventHandlerRef hotKeyHandler;
@property (nonatomic, assign) NSUInteger captureGeneration;
@property (nonatomic, assign) NSUInteger selectionRevision;
@property (nonatomic, strong) dispatch_queue_t holdQueue;   // hold requests go out one at a time, in order
@property (atomic, assign) BOOL serverHeld;                // only touched on holdQueue: the server acknowledged our hold  // bumped on every selection change; stale crops are dropped
@property (nonatomic, assign) NSRect selectionScreenRect;
- (void)overlayView:(QAOverlayView *)view beganSelectionAt:(NSPoint)point;
- (void)overlayViewChanged:(QAOverlayView *)view;
- (void)overlayViewCleared:(QAOverlayView *)view;
- (void)overlayView:(QAOverlayView *)view beganAdjusting:(BOOL)adjusting;
- (void)cancel;
@end

#pragma mark - Overlay

typedef NS_ENUM(NSInteger, QADragMode) { QADragNone, QADragNew, QADragMove, QADragCorner };

@interface QAOverlayView : NSView
@property (nonatomic, weak) PipkinQuickAsk *owner;
@property (nonatomic, strong) id frozen;   // CGImageRef
@property (nonatomic, assign) NSRect selection;
@property (nonatomic, assign) BOOL hasSelection;
@property (nonatomic, assign) QADragMode mode;
@property (nonatomic, assign) NSPoint anchor, grab;
@property (nonatomic, assign) NSRect startSelection;
@property (nonatomic, strong) CAShapeLayer *dim, *border, *outline;
@property (nonatomic, strong) NSArray<CALayer *> *handles;
@property (nonatomic, strong) CALayer *sizePill, *hint;
@property (nonatomic, strong) CATextLayer *sizeText;
@end

@implementation QAOverlayView

- (instancetype)initWithFrame:(NSRect)frame image:(CGImageRef)image scale:(CGFloat)scale showHint:(BOOL)showHint {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    _frozen = (__bridge id)image;
    self.wantsLayer = YES;
    self.layer.contents = _frozen;
    self.layer.contentsGravity = kCAGravityResize;
    self.layer.contentsScale = scale;

    _dim = [CAShapeLayer layer];
    _dim.fillRule = kCAFillRuleEvenOdd;
    _dim.fillColor = [NSColor colorWithWhite:0 alpha:0.45].CGColor;
    [self.layer addSublayer:_dim];

    _outline = [CAShapeLayer layer];   // dark outer line, so the edge reads on white pages too
    _outline.fillColor = NSColor.clearColor.CGColor;
    _outline.strokeColor = [NSColor colorWithWhite:0 alpha:0.45].CGColor;
    _outline.lineWidth = 1;
    [self.layer addSublayer:_outline];

    _border = [CAShapeLayer layer];
    _border.fillColor = NSColor.clearColor.CGColor;
    _border.strokeColor = [NSColor colorWithWhite:1 alpha:0.9].CGColor;
    _border.lineWidth = 1.5;
    _border.shadowColor = NSColor.blackColor.CGColor;
    _border.shadowOpacity = 0.35;
    _border.shadowRadius = 6;
    _border.shadowOffset = CGSizeZero;
    [self.layer addSublayer:_border];

    NSMutableArray *handles = [NSMutableArray array];
    for (int i = 0; i < 4; i++) {
        CALayer *dot = [CALayer layer];
        dot.bounds = CGRectMake(0, 0, 10, 10);
        dot.cornerRadius = 5;
        dot.borderColor = [NSColor colorWithWhite:0 alpha:0.35].CGColor;
        dot.borderWidth = 0.5;
        dot.backgroundColor = NSColor.whiteColor.CGColor;
        dot.shadowColor = NSColor.blackColor.CGColor;
        dot.shadowOpacity = 0.4;
        dot.shadowRadius = 2;
        dot.shadowOffset = CGSizeMake(0, -0.5);
        dot.hidden = YES;
        [self.layer addSublayer:dot];
        [handles addObject:dot];
    }
    _handles = handles;

    _sizePill = [CALayer layer];
    _sizePill.backgroundColor = [NSColor colorWithWhite:0.08 alpha:0.82].CGColor;
    _sizePill.cornerRadius = 6;
    _sizePill.hidden = YES;
    _sizeText = [CATextLayer layer];
    _sizeText.font = (__bridge CFTypeRef)[NSFont monospacedDigitSystemFontOfSize:11 weight:NSFontWeightMedium];
    _sizeText.fontSize = 11;
    _sizeText.foregroundColor = NSColor.whiteColor.CGColor;
    _sizeText.alignmentMode = kCAAlignmentCenter;
    _sizeText.contentsScale = scale;
    [_sizePill addSublayer:_sizeText];
    [self.layer addSublayer:_sizePill];

    if (showHint) {
        NSString *text = @"Drag to select  ·  Esc to cancel";
        NSFont *font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
        NSSize size = [text sizeWithAttributes:@{NSFontAttributeName: font}];
        _hint = [CALayer layer];
        _hint.bounds = CGRectMake(0, 0, ceil(size.width) + 28, 32);
        _hint.position = CGPointMake(NSMidX(frame), NSHeight(frame) - 64);
        _hint.cornerRadius = 16;
        _hint.backgroundColor = [NSColor colorWithWhite:0.08 alpha:0.78].CGColor;
        _hint.borderColor = [NSColor colorWithWhite:1 alpha:0.14].CGColor;
        _hint.borderWidth = 1;
        CATextLayer *label = [CATextLayer layer];
        label.string = text;
        label.font = (__bridge CFTypeRef)font;
        label.fontSize = 13;
        label.foregroundColor = [NSColor colorWithWhite:1 alpha:0.92].CGColor;
        label.alignmentMode = kCAAlignmentCenter;
        label.contentsScale = scale;
        label.frame = CGRectMake(0, (32 - ceil(size.height)) / 2 - 1, _hint.bounds.size.width, ceil(size.height) + 2);
        [_hint addSublayer:label];
        [self.layer addSublayer:_hint];
    }
    [self refresh];
    return self;
}

- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (BOOL)acceptsFirstResponder { return YES; }

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    for (NSTrackingArea *area in self.trackingAreas) [self removeTrackingArea:area];
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseMoved | NSTrackingCursorUpdate | NSTrackingActiveAlways | NSTrackingInVisibleRect
        owner:self userInfo:nil]];
}

- (NSInteger)cornerAt:(NSPoint)point {
    if (!self.hasSelection) return -1;
    NSRect s = self.selection;
    NSPoint corners[4] = {{NSMinX(s), NSMinY(s)}, {NSMaxX(s), NSMinY(s)}, {NSMaxX(s), NSMaxY(s)}, {NSMinX(s), NSMaxY(s)}};
    for (NSInteger i = 0; i < 4; i++) {
        if (fabs(point.x - corners[i].x) <= 12 && fabs(point.y - corners[i].y) <= 12) return i;
    }
    return -1;
}

- (void)updateCursorAt:(NSPoint)point {
    if (self.mode == QADragMove) [[NSCursor closedHandCursor] set];
    else if (self.mode == QADragNone && [self cornerAt:point] < 0 && self.hasSelection && NSPointInRect(point, self.selection))
        [[NSCursor openHandCursor] set];
    else [[NSCursor crosshairCursor] set];
}

- (void)cursorUpdate:(NSEvent *)event { [self updateCursorAt:[self convertPoint:event.locationInWindow fromView:nil]]; }
- (void)mouseMoved:(NSEvent *)event { [self updateCursorAt:[self convertPoint:event.locationInWindow fromView:nil]]; }

- (void)mouseDown:(NSEvent *)event {
    NSPoint point = [self convertPoint:event.locationInWindow fromView:nil];
    NSInteger corner = [self cornerAt:point];
    if (corner >= 0) {
        NSRect s = self.selection;
        NSPoint opposite[4] = {{NSMaxX(s), NSMaxY(s)}, {NSMinX(s), NSMaxY(s)}, {NSMinX(s), NSMinY(s)}, {NSMaxX(s), NSMinY(s)}};
        self.anchor = opposite[corner];
        self.mode = QADragCorner;
        [self.owner overlayView:self beganAdjusting:YES];
    } else if (self.hasSelection && NSPointInRect(point, self.selection)) {
        self.mode = QADragMove;
        self.grab = point;
        self.startSelection = self.selection;
        [self.owner overlayView:self beganAdjusting:YES];
    } else {
        self.mode = QADragNew;
        self.anchor = point;
        self.hasSelection = NO;
        self.selection = NSMakeRect(point.x, point.y, 0, 0);
        [self.owner overlayView:self beganSelectionAt:point];
    }
    [self refresh];
    [self updateCursorAt:point];
}

- (void)mouseDragged:(NSEvent *)event {
    NSPoint point = [self convertPoint:event.locationInWindow fromView:nil];
    point.x = MAX(0, MIN(NSWidth(self.bounds), point.x));
    point.y = MAX(0, MIN(NSHeight(self.bounds), point.y));
    if (self.hint && !self.hint.hidden) {
        [CATransaction begin];
        [CATransaction setAnimationDuration:0.18];
        self.hint.opacity = 0;
        [CATransaction commit];
    }
    if (self.mode == QADragMove) {
        NSRect s = self.startSelection;
        s.origin.x = MAX(0, MIN(NSWidth(self.bounds) - NSWidth(s), s.origin.x + point.x - self.grab.x));
        s.origin.y = MAX(0, MIN(NSHeight(self.bounds) - NSHeight(s), s.origin.y + point.y - self.grab.y));
        self.selection = s;
    } else if (self.mode == QADragNew || self.mode == QADragCorner) {
        self.selection = NSMakeRect(MIN(point.x, self.anchor.x), MIN(point.y, self.anchor.y),
                                    fabs(point.x - self.anchor.x), fabs(point.y - self.anchor.y));
    }
    [self refresh];
}

- (void)mouseUp:(NSEvent *)event {
    QADragMode mode = self.mode;
    self.mode = QADragNone;
    if (mode == QADragNone) return;
    if (NSWidth(self.selection) < kMinSelection || NSHeight(self.selection) < kMinSelection) {
        if (mode == QADragNew) {
            self.hasSelection = NO;
            self.selection = NSZeroRect;
            [self refresh];
            [self.owner overlayViewCleared:self];
            return;
        }
    }
    self.selection = NSIntegralRect(self.selection);
    self.hasSelection = YES;
    [self refresh];
    [self updateCursorAt:[self convertPoint:event.locationInWindow fromView:nil]];
    [self.owner overlayViewChanged:self];
}

- (void)rightMouseDown:(NSEvent *)event { [self.owner cancel]; }

- (void)keyDown:(NSEvent *)event {
    if ((event.keyCode == kVK_Return || event.keyCode == kVK_ANSI_KeypadEnter) && self.mode == QADragNone) {
        // Keyboard path: select the whole screen (or keep the current selection) and open the card.
        if (!self.hasSelection) {
            [self.owner overlayView:self beganSelectionAt:NSZeroPoint];
            self.selection = self.bounds;
            self.hasSelection = YES;
            [self refresh];
        }
        [self.owner overlayViewChanged:self];
        return;
    }
    [super keyDown:event];
}

- (void)clearSelection {
    self.hasSelection = NO;
    self.mode = QADragNone;
    self.selection = NSZeroRect;
    [self refresh];
}

- (CGFloat)pixelScale {
    CGImageRef image = (__bridge CGImageRef)self.frozen;
    return NSWidth(self.bounds) > 0 ? CGImageGetWidth(image) / NSWidth(self.bounds) : 1;
}

/// Lays out the cut-out, border, handles and size label with no implicit animation, so they track the pointer.
- (void)refresh {
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    NSRect s = self.selection;
    BOOL visible = NSWidth(s) > 0 && NSHeight(s) > 0;
    CGMutablePathRef dimPath = CGPathCreateMutable();
    CGPathAddRect(dimPath, NULL, self.bounds);
    if (visible) CGPathAddRect(dimPath, NULL, s);
    self.dim.frame = self.bounds;
    self.dim.path = dimPath;
    CGPathRelease(dimPath);
    self.border.frame = self.bounds;
    CGPathRef borderPath = visible ? CGPathCreateWithRect(NSInsetRect(s, -0.75, -0.75), NULL) : NULL;
    self.border.path = borderPath;
    if (borderPath) CGPathRelease(borderPath);
    self.outline.frame = self.bounds;
    CGPathRef outlinePath = visible ? CGPathCreateWithRect(NSInsetRect(s, -2, -2), NULL) : NULL;
    self.outline.path = outlinePath;
    if (outlinePath) CGPathRelease(outlinePath);
    NSPoint corners[4] = {{NSMinX(s), NSMinY(s)}, {NSMaxX(s), NSMinY(s)}, {NSMaxX(s), NSMaxY(s)}, {NSMinX(s), NSMaxY(s)}};
    for (NSUInteger i = 0; i < 4; i++) {
        self.handles[i].position = corners[i];
        self.handles[i].hidden = !(self.hasSelection && self.mode == QADragNone);
    }
    self.sizePill.hidden = !visible;
    if (visible) {
        NSString *text = [NSString stringWithFormat:@"%.0f × %.0f", round(NSWidth(s)), round(NSHeight(s))];
        NSFont *font = [NSFont monospacedDigitSystemFontOfSize:11 weight:NSFontWeightMedium];
        NSSize size = [text sizeWithAttributes:@{NSFontAttributeName: font}];
        CGFloat width = ceil(size.width) + 14, height = 20;
        CGFloat y = NSMinY(s) - height - 8;
        if (y < 32) y = NSMinY(s) + 6;
        CGFloat x = MIN(MAX(4, NSMinX(s)), NSWidth(self.bounds) - width - 4);
        self.sizePill.frame = CGRectMake(x, y, width, height);
        self.sizeText.string = text;
        self.sizeText.frame = CGRectMake(0, (height - ceil(size.height)) / 2 - 0.5, width, ceil(size.height) + 1);
    }
    [CATransaction commit];
}

/// The selected pixels from the frozen frame.
- (CGImageRef)copySelectionImage CF_RETURNS_RETAINED {
    CGImageRef image = (__bridge CGImageRef)self.frozen;
    CGFloat scale = [self pixelScale];
    NSRect s = self.selection;
    CGRect crop = CGRectMake(floor(NSMinX(s) * scale), floor((NSHeight(self.bounds) - NSMaxY(s)) * scale),
                             ceil(NSWidth(s) * scale), ceil(NSHeight(s) * scale));
    crop = CGRectIntersection(crop, CGRectMake(0, 0, CGImageGetWidth(image), CGImageGetHeight(image)));
    if (CGRectIsEmpty(crop)) return NULL;
    return CGImageCreateWithImageInRect(image, crop);
}

@end

#pragma mark - Image encoding

static CGImageRef QAScaled(CGImageRef image, CGFloat longSide) CF_RETURNS_RETAINED {
    size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
    CGFloat factor = MIN(1.0, longSide / MAX(width, height));
    size_t w = MAX(1, (size_t)round(width * factor)), h = MAX(1, (size_t)round(height * factor));
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(NULL, w, h, 8, 0, space, kCGImageAlphaNoneSkipLast | kCGBitmapByteOrderDefault);
    CGColorSpaceRelease(space);
    if (!context) return CGImageRetain(image);
    CGContextSetInterpolationQuality(context, kCGInterpolationHigh);
    CGContextDrawImage(context, CGRectMake(0, 0, w, h), image);
    CGImageRef scaled = CGBitmapContextCreateImage(context);
    CGContextRelease(context);
    return scaled ?: CGImageRetain(image);
}

static NSString *QAJPEGBase64(CGImageRef image, CGFloat quality) {
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
    NSData *data = [rep representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @(quality)}];
    return [data base64EncodedStringWithOptions:0];
}

/// JPEG base64 that fits the server's limit: long side ≤ 1600 px, quality stepping down, then smaller sizes.
static NSDictionary *QAEncode(CGImageRef crop) {
    CGFloat longSide = MIN(kMaxLongSide, MAX(CGImageGetWidth(crop), CGImageGetHeight(crop)));
    NSString *image = nil;
    size_t width = 0, height = 0;
    for (int attempt = 0; attempt < 8 && !image; attempt++) {
        CGImageRef scaled = QAScaled(crop, longSide);
        for (NSNumber *quality in @[@0.85, @0.72, @0.6]) {
            NSString *encoded = QAJPEGBase64(scaled, quality.doubleValue);
            if (encoded.length && encoded.length <= kMaxImageChars) {
                image = encoded;
                width = CGImageGetWidth(scaled);
                height = CGImageGetHeight(scaled);
                break;
            }
        }
        CGImageRelease(scaled);
        longSide *= 0.8;
    }
    if (!image) return nil;
    CGImageRef thumb = QAScaled(crop, kThumbLongSide);
    NSString *thumbnail = QAJPEGBase64(thumb, 0.7);
    CGImageRelease(thumb);
    return @{@"image": image, @"thumbnail": thumbnail ?: @"", @"width": @(width), @"height": @(height)};
}

#pragma mark - Controller

static OSStatus QAHotKeyPressed(EventHandlerCallRef next, EventRef event, void *context) {
    PipkinQuickAsk *owner = (__bridge PipkinQuickAsk *)context;
    dispatch_async(dispatch_get_main_queue(), ^{ [owner trigger]; });
    return noErr;
}

@implementation PipkinQuickAsk

- (instancetype)initWithHost:(id<PipkinQuickAskHost>)host {
    self = [super init];
    if (!self) return nil;
    _host = host;
    _overlays = [NSMutableArray array];
    _whenReady = [NSMutableArray array];
    _holdQueue = dispatch_queue_create("app.pipkin.quickask.hold", DISPATCH_QUEUE_SERIAL);
    EventTypeSpec spec = {kEventClassKeyboard, kEventHotKeyPressed};
    InstallApplicationEventHandler(&QAHotKeyPressed, 1, &spec, (__bridge void *)self, &_hotKeyHandler);
    [self registerSavedShortcut];
    return self;
}

#pragma mark Shortcut

- (NSString *)savedCode {
    NSString *code = [[NSUserDefaults standardUserDefaults] stringForKey:@"QuickAskCode"];
    return QAKeyTable()[code] ? code : kDefaultCode;
}

- (UInt32)savedModifiers {
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    if (![defaults objectForKey:@"QuickAskModifiers"]) return optionKey | shiftKey;
    return (UInt32)[defaults integerForKey:@"QuickAskModifiers"];
}

- (BOOL)enabled {
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    return ![defaults objectForKey:@"QuickAskEnabled"] || [defaults boolForKey:@"QuickAskEnabled"];
}

- (void)unregister {
    if (self.hotKey) UnregisterEventHotKey(self.hotKey);
    self.hotKey = NULL;
}

- (BOOL)registerCode:(NSString *)code modifiers:(UInt32)mods {
    [self unregister];
    NSArray *entry = QAKeyTable()[code];
    if (!entry) return NO;
    EventHotKeyID identifier = {'PQak', 1};
    EventHotKeyRef ref = NULL;
    OSStatus status = RegisterEventHotKey([entry[0] unsignedIntValue], mods, identifier, GetApplicationEventTarget(), 0, &ref);
    if (status != noErr) return NO;
    self.hotKey = ref;
    return YES;
}

- (BOOL)registerSavedShortcut {
    [self unregister];
    BOOL ok = !self.enabled || [self registerCode:[self savedCode] modifiers:[self savedModifiers]];
    [self syncMenuItem];
    return ok;
}

- (void)setMenuItem:(NSMenuItem *)menuItem {
    _menuItem = menuItem;
    [self syncMenuItem];
}

- (void)syncMenuItem {
    NSMenuItem *item = self.menuItem;
    if (!item) return;
    item.hidden = !self.enabled;
    NSString *code = [self savedCode];
    NSString *label = QAKeyTable()[code][1];
    NSString *key = [code isEqual:@"Space"] ? @" " : label.length == 1 ? label.lowercaseString : @"";
    if ([code hasPrefix:@"F"] && code.length > 1 && [code characterAtIndex:1] >= '0' && [code characterAtIndex:1] <= '9') {
        unichar f = NSF1FunctionKey + (unichar)([code substringFromIndex:1].integerValue - 1);
        key = [NSString stringWithCharacters:&f length:1];
    }
    UInt32 mods = [self savedModifiers];
    NSEventModifierFlags flags = 0;
    if (mods & cmdKey) flags |= NSEventModifierFlagCommand;
    if (mods & optionKey) flags |= NSEventModifierFlagOption;
    if (mods & shiftKey) flags |= NSEventModifierFlagShift;
    if (mods & controlKey) flags |= NSEventModifierFlagControl;
    item.keyEquivalent = key;
    item.keyEquivalentModifierMask = flags;
}

- (NSDictionary *)shortcutState:(BOOL)ok error:(NSString *)error {
    NSString *code = [self savedCode];
    UInt32 mods = [self savedModifiers];
    NSMutableDictionary *state = [@{
        @"available": @YES, @"enabled": @(self.enabled), @"code": code, @"label": QAShortcutLabel(code, mods),
        @"alt": @((mods & optionKey) != 0), @"shift": @((mods & shiftKey) != 0), @"ctrl": @((mods & controlKey) != 0),
        @"meta": @((mods & cmdKey) != 0), @"ok": @(ok), @"registered": @(self.hotKey != NULL),
    } mutableCopy];
    if (error) state[@"error"] = error;
    return state;
}

- (NSString *)handleShortcutMessage:(NSDictionary *)message {
    NSString *action = [message[@"action"] isKindOfClass:[NSString class]] ? message[@"action"] : @"get";
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    BOOL ok = YES;
    NSString *error = nil;
    if ([action isEqual:@"enable"]) {
        [defaults setBool:[message[@"value"] boolValue] forKey:@"QuickAskEnabled"];
        ok = [self registerSavedShortcut];
        if (!ok) error = @"That shortcut is used by another app. Choose another.";
    } else if ([action isEqual:@"reset"]) {
        [defaults removeObjectForKey:@"QuickAskCode"];
        [defaults removeObjectForKey:@"QuickAskModifiers"];
        ok = [self registerSavedShortcut];
        if (!ok) error = @"That shortcut is used by another app. Choose another.";
    } else if ([action isEqual:@"set"]) {
        NSString *code = [message[@"code"] isKindOfClass:[NSString class]] ? message[@"code"] : @"";
        UInt32 mods = 0;
        if ([message[@"alt"] boolValue]) mods |= optionKey;
        if ([message[@"shift"] boolValue]) mods |= shiftKey;
        if ([message[@"ctrl"] boolValue]) mods |= controlKey;
        if ([message[@"meta"] boolValue]) mods |= cmdKey;
        if (!QAKeyTable()[code]) {
            ok = NO;
            error = @"Choose a letter, number, Space or function key.";
        } else if (!(mods & (cmdKey | optionKey | controlKey))) {
            ok = NO;
            error = @"Include ⌘, ⌥ or ⌃ in the shortcut.";
        } else if ((mods & cmdKey) && !(mods & (optionKey | controlKey | shiftKey))) {
            ok = NO;
            error = @"⌘ with one key is used by apps. Add ⌥, ⌃ or ⇧.";
        } else if (self.enabled && ![self registerCode:code modifiers:mods]) {
            ok = NO;
            error = @"That shortcut is used by another app. Choose another.";
            [self registerSavedShortcut];
        } else {
            [defaults setObject:code forKey:@"QuickAskCode"];
            [defaults setInteger:mods forKey:@"QuickAskModifiers"];
            [self syncMenuItem];
        }
    } else if (self.enabled && !self.hotKey) {
        ok = [self registerSavedShortcut];
        if (!ok) error = @"That shortcut is used by another app. Choose another.";
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:[self shortcutState:ok error:error] options:0 error:nil];
    NSString *text = json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : @"null";
    return [NSString stringWithFormat:@"window.PipkinShell && PipkinShell.quickAskShortcut && PipkinShell.quickAskShortcut(%@)", text];
}

#pragma mark Server

- (NSString *)origin {
    return [NSString stringWithFormat:@"http://127.0.0.1:%ld", (long)[self.host quickAskPort]];
}

/// Blocking POST (call off the main thread). YES when the server answered 200.
- (BOOL)postAndCheck:(NSString *)path body:(NSDictionary *)body timeout:(NSTimeInterval)timeout {
    NSURL *url = [NSURL URLWithString:[[self origin] stringByAppendingString:path]];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:timeout];
    request.HTTPMethod = @"POST";
    request.HTTPBody = [NSJSONSerialization dataWithJSONObject:body ?: @{} options:0 error:nil];
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [request setValue:[self origin] forHTTPHeaderField:@"Origin"];
    NSURLSessionConfiguration *config = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    config.connectionProxyDictionary = @{};
    NSURLSession *session = [NSURLSession sessionWithConfiguration:config];
    dispatch_semaphore_t finished = dispatch_semaphore_create(0);
    __block BOOL ok = NO;
    [[session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        ok = !error && [response isKindOfClass:NSHTTPURLResponse.class] && ((NSHTTPURLResponse *)response).statusCode == 200;
        dispatch_semaphore_signal(finished);
    }] resume];
    [session finishTasksAndInvalidate];
    dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, (int64_t)((timeout + 1) * NSEC_PER_SEC)));
    return ok;
}

- (void)post:(NSString *)path body:(NSDictionary *)body wait:(NSTimeInterval)wait {
    NSURL *url = [NSURL URLWithString:[[self origin] stringByAppendingString:path]];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:wait > 0 ? wait : 5];
    request.HTTPMethod = @"POST";
    request.HTTPBody = [NSJSONSerialization dataWithJSONObject:body ?: @{} options:0 error:nil];
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [request setValue:[self origin] forHTTPHeaderField:@"Origin"];
    NSURLSessionConfiguration *config = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    config.connectionProxyDictionary = @{};
    NSURLSession *session = [NSURLSession sessionWithConfiguration:config];
    dispatch_semaphore_t finished = wait > 0 ? dispatch_semaphore_create(0) : nil;
    [[session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        if (finished) dispatch_semaphore_signal(finished);
    }] resume];
    [session finishTasksAndInvalidate];
    if (finished) dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)));
}

- (void)setHold:(BOOL)hold {
    if (self.holding == hold) return;
    self.holding = hold;
    __weak typeof(self) weak = self;
    // Serial and acknowledged: a release can't overtake its acquire, and a release is only sent for a hold the
    // server actually counted. A failed acquire clears `holding` so the next capture step can try again.
    dispatch_async(self.holdQueue, ^{
        typeof(self) strong = weak;
        if (!strong) return;
        if (hold) {
            if (strong.serverHeld) return;
            strong.serverHeld = [strong postAndCheck:@"/api/quickask/hold" body:@{@"hold": @YES} timeout:5];
            if (!strong.serverHeld) dispatch_async(dispatch_get_main_queue(), ^{ weak.holding = NO; });
        } else if (strong.serverHeld) {
            [strong postAndCheck:@"/api/quickask/hold" body:@{@"hold": @NO} timeout:5];
            strong.serverHeld = NO;
        }
    });
}

/// Keep the server up for this capture, whether or not the card page was already loaded. A late answer for a
/// capture that was cancelled in the meantime takes no hold.
- (void)holdServerForCapture:(NSUInteger)generation {
    __weak typeof(self) weak = self;
    [self.host quickAskEnsureServer:^(BOOL ok) {
        typeof(self) strong = weak;
        if (!strong || !ok || generation != strong.captureGeneration || !strong.active) return;
        [strong setHold:YES];
    }];
}

#pragma mark Card page

- (void)prewarm {
    if (self.webView && (self.pageReady || self.pageLoading) && self.loadedPort == [self.host quickAskPort]) return;
    if (!self.card) [self buildCard];
    self.pageReady = NO;
    self.pageLoading = YES;
    self.loadedPort = [self.host quickAskPort];
    NSURL *url = [NSURL URLWithString:[[self origin] stringByAppendingString:@"/quickask"]];
    [self.webView loadRequest:[NSURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:10]];
}

- (void)buildCard {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    WKUserContentController *content = [WKUserContentController new];
    [content addScriptMessageHandler:self name:@"pipkin"];
    config.userContentController = content;
    config.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    if (@available(macOS 14.0, *)) config.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
    @try { [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"]; } @catch (NSException *e) {}

    NSRect frame = NSMakeRect(0, 0, kCardWidth, 168);
    self.card = [[QAPanel alloc] initWithContentRect:frame
                                           styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                                             backing:NSBackingStoreBuffered defer:NO];
    self.card.floatingPanel = YES;
    self.card.hidesOnDeactivate = NO;
    self.card.becomesKeyOnlyIfNeeded = NO;
    self.card.releasedWhenClosed = NO;
    self.card.opaque = NO;
    self.card.backgroundColor = NSColor.clearColor;
    self.card.hasShadow = YES;
    self.card.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
    self.card.animationBehavior = NSWindowAnimationBehaviorNone;

    NSView *container = [[NSView alloc] initWithFrame:frame];
    container.wantsLayer = YES;
    container.layer.cornerRadius = 14;
    if (@available(macOS 11.0, *)) container.layer.cornerCurve = kCACornerCurveContinuous;
    container.layer.masksToBounds = YES;
    self.webView = [[QAWebView alloc] initWithFrame:container.bounds configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.webView.allowsMagnification = NO;
    if (@available(macOS 13.3, *)) self.webView.inspectable = YES;
    @try { [self.webView setValue:@NO forKey:@"drawsBackground"]; } @catch (NSException *e) {}
    [container addSubview:self.webView];
    self.card.contentView = container;
    __weak typeof(self) weak = self;
    self.card.onEscape = ^{ [weak runJS:@"window.QuickAsk && QuickAsk.escape()"]; };
}

- (void)runJS:(NSString *)script {
    [self.webView evaluateJavaScript:script completionHandler:nil];
}

- (void)callPage:(NSString *)function with:(NSDictionary *)argument {
    NSString *json = @"{}";
    if (argument) {
        NSData *data = [NSJSONSerialization dataWithJSONObject:argument options:0 error:nil];
        if (data) json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    }
    [self runJS:[NSString stringWithFormat:@"window.QuickAsk && QuickAsk.%@(%@)", function, json]];
}

/// Runs block once the server is up and the card page has loaded.
- (void)withPage:(void (^)(void))block {
    if (self.pageReady && self.loadedPort == [self.host quickAskPort]) {
        block();
        return;
    }
    [self.whenReady addObject:[block copy]];
    __weak typeof(self) weak = self;
    [self.host quickAskEnsureServer:^(BOOL ok) {
        if (!ok) {
            [weak.whenReady removeAllObjects];
            [weak abandonServer];
            return;
        }
        [weak prewarm];
    }];
}

- (void)abandonServer {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Quick Ask couldn't start";
    alert.informativeText = @"Pipkin's local server didn't start. Open Pipkin and try again.";
    [self cancel];
    [alert runModal];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    NSURL *url = message.frameInfo.request.URL;
    if (!message.frameInfo.isMainFrame || ![url.host isEqual:@"127.0.0.1"] || url.port.integerValue != self.loadedPort ||
        ![message.body isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *body = message.body;
    if (![body[@"type"] isEqual:@"quickask"]) return;
    NSString *action = body[@"action"];
    if ([action isEqual:@"ready"]) {
        self.pageReady = YES;
        self.pageLoading = NO;
        NSArray *blocks = [self.whenReady copy];
        [self.whenReady removeAllObjects];
        for (void (^block)(void) in blocks) block();
    } else if ([action isEqual:@"sent"]) {
        [self sentFromCard];
    } else if ([action isEqual:@"resize"] && [body[@"height"] isKindOfClass:[NSNumber class]]) {
        [self resizeCard:[body[@"height"] doubleValue] animate:![body[@"instant"] boolValue]];
    } else if ([action isEqual:@"drag"]) {
        NSEvent *press = self.webView.lastMouseDown;
        if (press && press.window == self.card && ([NSEvent pressedMouseButtons] & 1) &&
            NSProcessInfo.processInfo.systemUptime - press.timestamp < 2.0) [self.card performWindowDragWithEvent:press];
    } else if ([action isEqual:@"close"]) {
        [self closeAll];
    } else if ([action isEqual:@"open-settings"]) {
        [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"]];
    } else if ([action isEqual:@"recapture"]) {
        [self closeAll];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ [self trigger]; });
    } else if ([action isEqual:@"check-permission"]) {
        BOOL granted = NO;
        if (@available(macOS 14.0, *)) granted = CGPreflightScreenCaptureAccess();
        if (granted) {
            [self closeAll];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ [self trigger]; });
        } else [self callPage:@"permission" with:@{@"stillBlocked": @YES}];
    } else if ([action isEqual:@"relaunch"]) {
        [self relaunch];
    } else if ([action isEqual:@"history"]) {
        [self.host quickAskOpenHistory];
    }
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = action.request.URL;
    BOOL ours = [url.host isEqual:@"127.0.0.1"] && url.port.integerValue == [self.host quickAskPort];
    if (ours && action.navigationType != WKNavigationTypeLinkActivated) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    NSString *scheme = url.scheme.lowercaseString;
    if (action.navigationType == WKNavigationTypeLinkActivated && ([scheme isEqual:@"https"] || [scheme isEqual:@"http"]))
        [[NSWorkspace sharedWorkspace] openURL:url];
    decisionHandler(WKNavigationActionPolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    NSString *scheme = action.request.URL.scheme.lowercaseString;
    if ([scheme isEqual:@"https"] || [scheme isEqual:@"http"]) [[NSWorkspace sharedWorkspace] openURL:action.request.URL];
    return nil;
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    self.pageLoading = NO;
    self.pageReady = NO;
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    BOOL hadCard = self.cardShown || self.cardStarted || self.holding;
    self.pageReady = NO;
    self.pageLoading = NO;
    if (hadCard) {
        // The page can no longer close its thread, so do it here: close it on the server (which stops the reply and
        // unloads the model), then let go of the hold. Both go through holdQueue so the release can't overtake it.
        __weak typeof(self) weak = self;
        dispatch_async(self.holdQueue, ^{
            [weak postAndCheck:@"/api/quickask/close-all" body:@{} timeout:5];
        });
        [self removeOverlaysAnimated:NO];
        self.captureGeneration++;
        self.cardStarted = NO;
        self.sent = NO;
        [self setHold:NO];
    }
    [self hideCard:NO];
    [self prewarm];
}

#pragma mark Capture

- (BOOL)active { return self.overlays.count > 0 || self.cardShown || self.capturing; }

- (void)trigger {
    if (self.capturing) return;
    if (self.overlays.count) {
        [self cancel];
        return;
    }
    if (self.cardShown || self.cardStarted) {
        [self callPage:@"dismiss" with:nil];
        [self closeAll];
    }
    self.sent = NO;
    if (@available(macOS 14.0, *)) {
        if (!CGPreflightScreenCaptureAccess()) {
            CGRequestScreenCaptureAccess();
            [self showPermission];
            return;
        }
        self.capturing = YES;
        NSUInteger generation = ++self.captureGeneration;
        // Start the server (if Pipkin is tucked away) and load the card while the screen is being captured.
        [self holdServerForCapture:generation];
        [self withPage:^{}];
        __weak typeof(self) weak = self;
        [self captureDisplays:^(NSArray<NSDictionary *> *shots) {
            typeof(self) strong = weak;
            if (!strong || generation != strong.captureGeneration) return;
            strong.capturing = NO;
            if (!shots.count) [strong showPermission];
            else [strong showOverlays:shots];
        }];
    } else {
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"Quick Ask needs macOS 14 or later";
        [alert runModal];
    }
}

- (void)captureDisplays:(void (^)(NSArray<NSDictionary *> *shots))done API_AVAILABLE(macos(14.0)) {
    pid_t me = getpid();
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *content, NSError *error) {
        if (error || !content.displays.count) {
            dispatch_async(dispatch_get_main_queue(), ^{ done(@[]); });
            return;
        }
        // Leave out Pipkin's own floating panels (Sprig, a card); keep its normal windows, which may be the subject.
        NSMutableArray<SCWindow *> *excluded = [NSMutableArray array];
        for (SCWindow *window in content.windows) {
            if (window.owningApplication.processID == me && window.windowLayer > 0) [excluded addObject:window];
        }
        NSMutableArray *shots = [NSMutableArray array];
        dispatch_group_t group = dispatch_group_create();
        for (SCDisplay *display in content.displays) {
            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:excluded];
            SCStreamConfiguration *config = [SCStreamConfiguration new];
            CGFloat scale = filter.pointPixelScale ?: 1;
            config.width = (size_t)round(display.width * scale);
            config.height = (size_t)round(display.height * scale);
            config.showsCursor = NO;
            config.captureResolution = SCCaptureResolutionBest;
            dispatch_group_enter(group);
            [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef image, NSError *captureError) {
                if (image) {
                    @synchronized (shots) {
                        [shots addObject:@{@"display": @(display.displayID), @"image": (__bridge id)image, @"scale": @(scale)}];
                    }
                }
                dispatch_group_leave(group);
            }];
        }
        dispatch_group_notify(group, dispatch_get_main_queue(), ^{ done(shots); });
    }];
}

- (void)showOverlays:(NSArray<NSDictionary *> *)shots {
    NSPoint mouse = NSEvent.mouseLocation;
    BOOL reduce = QAReduceMotion();
    for (NSScreen *screen in NSScreen.screens) {
        CGDirectDisplayID displayID = [screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
        NSDictionary *shot = nil;
        for (NSDictionary *candidate in shots) if ([candidate[@"display"] unsignedIntValue] == displayID) shot = candidate;
        if (!shot) continue;
        QAPanel *panel = [[QAPanel alloc] initWithContentRect:screen.frame
                                                    styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                                                      backing:NSBackingStoreBuffered defer:NO];
        panel.level = NSScreenSaverWindowLevel;
        panel.opaque = NO;
        panel.backgroundColor = NSColor.clearColor;
        panel.hasShadow = NO;
        panel.hidesOnDeactivate = NO;
        panel.releasedWhenClosed = NO;
        panel.animationBehavior = NSWindowAnimationBehaviorNone;
        panel.acceptsMouseMovedEvents = YES;
        panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary |
            NSWindowCollectionBehaviorStationary | NSWindowCollectionBehaviorIgnoresCycle;
        __weak typeof(self) weak = self;
        panel.onEscape = ^{ [weak cancel]; };
        BOOL underMouse = NSPointInRect(mouse, screen.frame);
        QAOverlayView *view = [[QAOverlayView alloc] initWithFrame:NSMakeRect(0, 0, NSWidth(screen.frame), NSHeight(screen.frame))
                                                            image:(__bridge CGImageRef)shot[@"image"]
                                                            scale:[shot[@"scale"] doubleValue] showHint:underMouse];
        view.owner = self;
        panel.contentView = view;
        panel.alphaValue = 0;
        [panel setFrame:screen.frame display:NO];
        [panel orderFrontRegardless];
        if (underMouse) {
            [panel makeKeyWindow];
            [panel makeFirstResponder:view];
        }
        [self.overlays addObject:panel];
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
            context.duration = reduce ? 0.1 : 0.14;
            context.timingFunction = QAEase();
            panel.animator.alphaValue = 1;
        }];
    }
    [[NSCursor crosshairCursor] set];
    if (!self.overlays.count) {
        [self showPermission];
        return;
    }
    NSAccessibilityPostNotificationWithUserInfo(NSApp.mainWindow ?: (id)self.overlays.firstObject, NSAccessibilityAnnouncementRequestedNotification, @{
        NSAccessibilityAnnouncementKey: @"Quick Ask. Drag to select an area, press Return for the whole screen, or Escape to cancel.",
        NSAccessibilityPriorityKey: @(NSAccessibilityPriorityHigh),
    });
}

- (void)removeOverlaysAnimated:(BOOL)animated {
    NSArray<QAPanel *> *panels = [self.overlays copy];
    [self.overlays removeAllObjects];
    self.selectionView = nil;
    if (!panels.count) return;
    if (!animated) {
        for (QAPanel *panel in panels) [panel orderOut:nil];
        return;
    }
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = 0.16;
        context.timingFunction = QAEase();
        for (QAPanel *panel in panels) panel.animator.alphaValue = 0;
    } completionHandler:^{
        for (QAPanel *panel in panels) [panel orderOut:nil];
    }];
}

- (void)overlayView:(QAOverlayView *)view beganSelectionAt:(NSPoint)point {
    self.selectionRevision++;
    if (self.selectionView && self.selectionView != view) [self.selectionView clearSelection];
    self.selectionView = view;
    if (self.cardShown) [self hideCard:YES];
}

- (void)overlayView:(QAOverlayView *)view beganAdjusting:(BOOL)adjusting {
    self.selectionRevision++;
    if (self.cardShown) [self hideCard:YES];
}

- (void)overlayViewCleared:(QAOverlayView *)view {
    self.selectionRevision++;
    if (self.selectionView == view) self.selectionView = nil;
}

- (void)overlayViewChanged:(QAOverlayView *)view {
    self.selectionView = view;
    NSRect local = view.selection;
    NSRect onScreen = [view.window convertRectToScreen:[view convertRect:local toView:nil]];
    self.selectionScreenRect = onScreen;
    CGImageRef crop = [view copySelectionImage];
    if (!crop) return;
    NSUInteger generation = self.captureGeneration;
    NSUInteger revision = ++self.selectionRevision;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSDictionary *encoded = QAEncode(crop);
        CGImageRelease(crop);
        dispatch_async(dispatch_get_main_queue(), ^{
            // Only the newest selection may move the card or replace the image Send will upload.
            BOOL current = generation == self.captureGeneration && revision == self.selectionRevision && self.overlays.count;
            if (!current) return;
            if (!encoded) {
                [self withPage:^{ [self callPage:@"error" with:@{@"message": @"Couldn't capture the screen. Try again."}]; }];
                return;
            }
            [self withPage:^{
                if (generation != self.captureGeneration || revision != self.selectionRevision || !self.overlays.count) return;
                BOOL update = self.cardStarted;
                [self callPage:update ? @"update" : @"start" with:encoded];
                self.cardStarted = YES;
                [self showCardBeside:onScreen];
            }];
        });
    });
}

- (void)cancel {
    self.captureGeneration++;
    self.cardStarted = NO;
    self.sent = NO;
    self.capturing = NO;
    [self removeOverlaysAnimated:YES];
    [self callPage:@"dismiss" with:nil];
    [self hideCard:YES];
    [self setHold:NO];
}

/// The card says it was closed (it already told the server, which unloads the model).
- (void)closeAll {
    self.captureGeneration++;
    self.cardStarted = NO;
    [self removeOverlaysAnimated:YES];
    [self hideCard:YES];
    self.sent = NO;
    [self setHold:NO];
}

- (void)sentFromCard {
    self.sent = YES;
    [self removeOverlaysAnimated:YES];
    self.card.level = NSFloatingWindowLevel;
}

#pragma mark Card window

- (NSRect)frameForCardHeight:(CGFloat)height beside:(NSRect)region {
    NSScreen *screen = NSScreen.mainScreen;
    for (NSScreen *candidate in NSScreen.screens) {
        if (NSPointInRect(NSMakePoint(NSMidX(region), NSMidY(region)), candidate.frame)) screen = candidate;
    }
    NSRect visible = NSInsetRect(screen.visibleFrame, kScreenMargin, kScreenMargin);
    height = MIN(height, NSHeight(visible));
    CGFloat top = MIN(NSMaxY(region), NSMaxY(visible));
    NSRect right = NSMakeRect(NSMaxX(region) + kCardGap, top - height, kCardWidth, height);
    NSRect left = NSMakeRect(NSMinX(region) - kCardGap - kCardWidth, top - height, kCardWidth, height);
    NSRect below = NSMakeRect(NSMinX(region), NSMinY(region) - kCardGap - height, kCardWidth, height);
    NSRect above = NSMakeRect(NSMinX(region), NSMaxY(region) + kCardGap, kCardWidth, height);
    NSRect chosen = NSMakeRect(NSMaxX(region) - kCardWidth - 20, NSMinY(region) + 20, kCardWidth, height);
    if (NSMaxX(right) <= NSMaxX(visible)) chosen = right;
    else if (NSMinX(left) >= NSMinX(visible)) chosen = left;
    else if (NSMinY(below) >= NSMinY(visible)) chosen = below;
    else if (NSMaxY(above) <= NSMaxY(visible)) chosen = above;
    chosen.origin.x = MAX(NSMinX(visible), MIN(NSMaxX(visible) - kCardWidth, chosen.origin.x));
    chosen.origin.y = MAX(NSMinY(visible), MIN(NSMaxY(visible) - height, chosen.origin.y));
    return NSIntegralRect(chosen);
}

- (void)showCardBeside:(NSRect)region {
    NSRect frame = [self frameForCardHeight:NSHeight(self.card.frame) beside:region];
    self.card.level = self.sent ? NSFloatingWindowLevel : NSScreenSaverWindowLevel + 1;
    if (self.cardShown && self.card.isVisible) {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
            context.duration = QAReduceMotion() ? 0 : 0.2;
            context.timingFunction = QAEase();
            [self.card.animator setFrame:frame display:YES];
        }];
    } else {
        [self.card setFrame:frame display:NO];
        self.card.alphaValue = 0;
        [self.card orderFrontRegardless];
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
            context.duration = 0.16;
            context.timingFunction = QAEase();
            self.card.animator.alphaValue = 1;
        }];
    }
    self.cardShown = YES;
    [self.card makeKeyWindow];
    [self.card makeFirstResponder:self.webView];
    [self callPage:@"focus" with:nil];
}

- (void)showPermission {
    [self removeOverlaysAnimated:NO];
    [self withPage:^{
        NSScreen *screen = NSScreen.mainScreen;
        NSPoint mouse = NSEvent.mouseLocation;
        for (NSScreen *candidate in NSScreen.screens) if (NSPointInRect(mouse, candidate.frame)) screen = candidate;
        NSRect visible = screen.visibleFrame;
        NSRect region = NSMakeRect(NSMidX(visible) - kCardWidth / 2 - kCardGap, NSMidY(visible), 0, 0);
        self.sent = YES;   // no overlay behind it: an ordinary floating card
        [self callPage:@"permission" with:nil];
        [self showCardBeside:region];
    }];
}

- (void)resizeCard:(CGFloat)height animate:(BOOL)animate {
    if (!self.card) return;
    height = MAX(80, MIN(640, round(height)));
    NSRect frame = self.card.frame;
    if (fabs(NSHeight(frame) - height) < 1) return;
    NSScreen *screen = self.card.screen ?: NSScreen.mainScreen;
    NSRect visible = NSInsetRect(screen.visibleFrame, kScreenMargin, kScreenMargin);
    CGFloat top = NSMaxY(frame);
    height = MIN(height, NSHeight(visible));
    NSRect target = NSMakeRect(NSMinX(frame), top - height, NSWidth(frame), height);
    if (NSMinY(target) < NSMinY(visible)) target.origin.y = NSMinY(visible);
    if (!self.card.isVisible || !animate || QAReduceMotion()) {
        [self.card setFrame:target display:YES];
        [self.card invalidateShadow];
        return;
    }
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = 0.2;
        context.timingFunction = QAEase();
        [self.card.animator setFrame:target display:YES];
    } completionHandler:^{ [self.card invalidateShadow]; }];
}

- (void)hideCard:(BOOL)animated {
    if (!self.card || !self.cardShown) return;
    self.cardShown = NO;
    QAPanel *card = self.card;
    if (!animated) {
        [card orderOut:nil];
        return;
    }
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = 0.14;
        context.timingFunction = QAEase();
        card.animator.alphaValue = 0;
    } completionHandler:^{
        if (!self.cardShown) [card orderOut:nil];
    }];
}

/// Quit and reopen Pipkin, which macOS needs before a new Screen Recording grant takes effect.
- (void)relaunch {
    NSString *bundle = NSBundle.mainBundle.bundlePath;
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/bin/sh"];
    task.arguments = @[@"-c", @"while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; /usr/bin/open \"$2\"", @"pipkin-relaunch",
                       [NSString stringWithFormat:@"%d", getpid()], bundle];
    task.standardInput = [NSFileHandle fileHandleWithNullDevice];
    task.standardOutput = [NSFileHandle fileHandleWithNullDevice];
    task.standardError = [NSFileHandle fileHandleWithNullDevice];
    if ([task launchAndReturnError:nil]) [NSApp terminate:nil];
}

- (void)shutdown {
    if (self.cardShown || self.holding) [self post:@"/api/quickask/close-all" body:@{} wait:2];
    [self removeOverlaysAnimated:NO];
    [self hideCard:NO];
    [self unregister];
}

@end
