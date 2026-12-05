#import "PipkinBrowser.h"
#import <QuartzCore/QuartzCore.h>

static NSString *const kHome = @"https://www.google.com/";
static NSString *const kSearch = @"https://www.google.com/search";
static NSString *const kSafariUserAgent =
    @"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
static NSArray<NSString *> *ObservedKeys(void) {
    return @[@"title", @"URL", @"canGoBack", @"canGoForward", @"loading", @"estimatedProgress"];
}

static BOOL IsDarkAppearance(NSAppearance *appearance) {
    return [[appearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] isEqual:NSAppearanceNameDarkAqua];
}

static NSColor *RGBA(int hex, CGFloat alpha) {
    return [NSColor colorWithSRGBRed:((hex >> 16) & 0xff) / 255.0
                               green:((hex >> 8) & 0xff) / 255.0
                                blue:(hex & 0xff) / 255.0
                               alpha:alpha];
}

static NSColor *ThemeColor(NSDictionary<NSString *, NSColor *> *theme, NSString *key, NSColor *lightFallback, NSColor *darkFallback, BOOL dark) {
    NSColor *custom = theme[key];
    return custom ?: (dark ? darkFallback : lightFallback);
}

static NSColor *CanvasColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"canvas", RGBA(0xe4e7ec, 1.0), RGBA(0x08090b, 1.0), dark);
}

static NSColor *SheetColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"sheet", RGBA(0xf7f8fa, 1.0), RGBA(0x15181c, 1.0), dark);
}

static NSColor *RaisedColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"raised", RGBA(0xffffff, 1.0), RGBA(0x1e2227, 1.0), dark);
}

static NSColor *InsetColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"inset", RGBA(0xeff1f4, 1.0), RGBA(0x16191d, 1.0), dark);
}

static NSColor *HairlineColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"border", RGBA(0xdde1e7, 0.9), RGBA(0x2d323b, 0.95), dark);
}

static NSColor *AccentColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"accent", RGBA(0x2f7d5b, 1.0), RGBA(0x7cc4a0, 1.0), dark);
}

static NSColor *InkColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"ink", RGBA(0x12161d, 1.0), RGBA(0xeef1f6, 1.0), dark);
}

static NSColor *MutedColor(NSDictionary<NSString *, NSColor *> *theme, BOOL dark) {
    return ThemeColor(theme, @"muted", RGBA(0x5f6877, 1.0), RGBA(0x8a93a2, 1.0), dark);
}

#pragma mark - Hoverable icon button (matches Pipkin .icon-button)

@interface PipkinIconButton : NSButton
@property (strong, nonatomic) NSDictionary<NSString *, NSColor *> *theme;
@property (assign, nonatomic) BOOL hovering;
@property (assign, nonatomic) BOOL highlightedState;
@property (assign, nonatomic) CGFloat cornerRadius;
@end

@implementation PipkinIconButton

- (instancetype)initWithSymbol:(NSString *)symbol pointSize:(CGFloat)size tip:(NSString *)tip target:(id)target action:(SEL)action {
    NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:size weight:NSFontWeightMedium];
    NSImage *image = [[NSImage imageWithSystemSymbolName:symbol accessibilityDescription:tip] imageWithSymbolConfiguration:cfg];
    self = [super initWithFrame:NSZeroRect];
    if (!self) return nil;
    self.image = image;
    self.target = target;
    self.action = action;
    self.bordered = NO;
    self.bezelStyle = NSBezelStyleRegularSquare;
    self.imagePosition = NSImageOnly;
    self.toolTip = tip;
    self.cornerRadius = 8.0;
    self.translatesAutoresizingMaskIntoConstraints = NO;
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseEnteredAndExited | NSTrackingActiveInKeyWindow | NSTrackingInVisibleRect owner:self userInfo:nil]];
    [self refreshAppearance];
    return self;
}

- (void)setTheme:(NSDictionary<NSString *, NSColor *> *)theme {
    _theme = [theme copy];
    [self refreshAppearance];
}

- (void)setEnabled:(BOOL)enabled {
    [super setEnabled:enabled];
    [self refreshAppearance];
}

- (void)setHighlightedState:(BOOL)highlightedState {
    _highlightedState = highlightedState;
    [self refreshAppearance];
}

- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    [self refreshAppearance];
}

- (void)refreshAppearance {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    NSColor *tint = self.highlightedState ? AccentColor(self.theme, dark)
                  : (self.hovering && self.enabled ? InkColor(self.theme, dark) : MutedColor(self.theme, dark));
    self.contentTintColor = self.enabled ? tint : [tint colorWithAlphaComponent:0.35];
    self.needsDisplay = YES;
}

- (void)mouseEntered:(NSEvent *)event { self.hovering = YES; [self refreshAppearance]; }
- (void)mouseExited:(NSEvent *)event { self.hovering = NO; [self refreshAppearance]; }

- (void)drawRect:(NSRect)dirtyRect {
    if ((self.hovering && self.enabled) || self.highlightedState) {
        BOOL dark = IsDarkAppearance(self.effectiveAppearance);
        NSColor *fill = self.highlightedState
            ? [AccentColor(self.theme, dark) colorWithAlphaComponent:dark ? 0.16 : 0.12]
            : InsetColor(self.theme, dark);
        [fill setFill];
        [[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 1, 1) xRadius:self.cornerRadius yRadius:self.cornerRadius] fill];
    }
    [super drawRect:dirtyRect];
}

@end

#pragma mark - Tab button

@interface PipkinTabButton : NSView
@property (strong, nonatomic) NSDictionary<NSString *, NSColor *> *theme;
@property (strong) NSTextField *label;
@property (strong) PipkinIconButton *close;
@property (assign, nonatomic) BOOL selected;
@property (assign) BOOL hovering;
@property (copy) void (^onSelect)(void);
@property (copy) void (^onClose)(void);
@end

@implementation PipkinTabButton

- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    _label = [NSTextField labelWithString:@"New Tab"];
    _label.font = [NSFont systemFontOfSize:12 weight:NSFontWeightMedium];
    _label.lineBreakMode = NSLineBreakByTruncatingTail;
    [_label setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    _close = [[PipkinIconButton alloc] initWithSymbol:@"xmark" pointSize:9.0 tip:@"Close tab (⌘W)" target:self action:@selector(closeTab:)];
    _close.cornerRadius = 5.0;
    for (NSView *view in @[_label, _close]) {
        view.translatesAutoresizingMaskIntoConstraints = NO;
        [self addSubview:view];
    }
    [NSLayoutConstraint activateConstraints:@[
        [_label.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:21],
        [_label.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
        [_close.leadingAnchor constraintEqualToAnchor:_label.trailingAnchor constant:4],
        [_close.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:-6],
        [_close.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
        [_close.widthAnchor constraintEqualToConstant:18],
        [_close.heightAnchor constraintEqualToConstant:18],
    ]];
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseEnteredAndExited | NSTrackingActiveInKeyWindow | NSTrackingInVisibleRect owner:self userInfo:nil]];
    [self refreshColors];
    return self;
}

- (void)setTheme:(NSDictionary<NSString *, NSColor *> *)theme {
    _theme = [theme copy];
    self.close.theme = theme;
    [self refreshColors];
}

- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    [self refreshColors];
}

- (void)refreshColors {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    self.label.textColor = self.selected ? InkColor(self.theme, dark) : MutedColor(self.theme, dark);
    self.label.font = [NSFont systemFontOfSize:12 weight:self.selected ? NSFontWeightMedium : NSFontWeightRegular];
    [self updateClose];
    self.needsDisplay = YES;
}

- (void)setSelected:(BOOL)selected {
    _selected = selected;
    [self refreshColors];
}

- (void)updateClose {
    self.close.alphaValue = (self.selected || self.hovering) ? 1.0 : 0.0;
}

- (void)mouseEntered:(NSEvent *)event { self.hovering = YES; [self updateClose]; self.needsDisplay = YES; }
- (void)mouseExited:(NSEvent *)event { self.hovering = NO; [self updateClose]; self.needsDisplay = YES; }

- (void)mouseDown:(NSEvent *)event {
    if (event.buttonNumber == 2 || (event.modifierFlags & NSEventModifierFlagOption)) return;
    if (self.onSelect) self.onSelect();
}

- (void)otherMouseUp:(NSEvent *)event {
    if (event.buttonNumber == 2) [self closeTab:nil];  // middle-click closes, like Chrome
}

- (void)closeTab:(id)sender { if (self.onClose) self.onClose(); }

- (void)drawRect:(NSRect)dirtyRect {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    NSRect box = NSInsetRect(self.bounds, 1, 3);
    if (self.selected || self.hovering) {
        NSColor *fill = self.selected
            ? RaisedColor(self.theme, dark)
            : [InsetColor(self.theme, dark) colorWithAlphaComponent:dark ? 0.85 : 0.9];
        [fill setFill];
        NSBezierPath *pill = [NSBezierPath bezierPathWithRoundedRect:box xRadius:9.5 yRadius:9.5];
        [pill fill];
        if (self.selected) {
            [HairlineColor(self.theme, dark) setStroke];
            pill.lineWidth = 1.0;
            [pill stroke];
        }
    }
    if (self.selected) {
        [AccentColor(self.theme, dark) setFill];
        NSRect dot = NSMakeRect(NSMinX(box) + 9, NSMidY(box) - 3, 6, 6);
        [[NSBezierPath bezierPathWithOvalInRect:dot] fill];
    } else if (NSWidth(box) > 54) {
        [[MutedColor(self.theme, dark) colorWithAlphaComponent:0.42] setFill];
        NSRect dot = NSMakeRect(NSMinX(box) + 10, NSMidY(box) - 2, 4, 4);
        [[NSBezierPath bezierPathWithOvalInRect:dot] fill];
    }
}

@end

#pragma mark - Tab strip (lays tabs out like Chrome: equal widths, capped)

@interface PipkinTabStrip : NSView
@property (strong) NSMutableArray<PipkinTabButton *> *tabs;
@property (strong) PipkinIconButton *add;
@end

@implementation PipkinTabStrip

- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (self) _tabs = [NSMutableArray array];
    return self;
}

- (BOOL)isFlipped { return YES; }

- (void)layout {
    [super layout];
    CGFloat height = self.bounds.size.height, plus = 26, inset = 10, gap = 4;
    NSUInteger count = self.tabs.count;
    CGFloat available = self.bounds.size.width - plus - inset * 2 - (count > 0 ? gap * count : 0);
    CGFloat width = count ? MIN(204, MAX(56, available / count)) : 0;
    CGFloat x = inset;
    for (PipkinTabButton *tab in self.tabs) {
        tab.frame = NSMakeRect(x, 0, width, height);
        tab.label.hidden = width < 72;
        x += width + gap;
    }
    self.add.frame = NSMakeRect(MIN(x, self.bounds.size.width - plus - inset), (height - plus) / 2, plus, plus);
}

@end

#pragma mark - Chrome header, capsule address bar & accent progress hairline

@interface PipkinChromeHeader : NSView
@property (strong, nonatomic) NSDictionary<NSString *, NSColor *> *theme;
@end

@implementation PipkinChromeHeader
- (void)setTheme:(NSDictionary<NSString *, NSColor *> *)theme {
    _theme = [theme copy];
    self.needsDisplay = YES;
}
- (void)drawRect:(NSRect)dirtyRect {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    [SheetColor(self.theme, dark) setFill];
    NSRectFill(dirtyRect);
    [HairlineColor(self.theme, dark) setFill];
    NSRectFill(NSMakeRect(0, 0, NSWidth(self.bounds), 1));
}
@end

@interface PipkinAddressPill : NSView
@property (strong, nonatomic) NSDictionary<NSString *, NSColor *> *theme;
@property (assign, nonatomic) BOOL focused;
@end

@implementation PipkinAddressPill
- (void)setTheme:(NSDictionary<NSString *, NSColor *> *)theme {
    _theme = [theme copy];
    self.needsDisplay = YES;
}
- (void)setFocused:(BOOL)focused {
    if (_focused == focused) return;
    _focused = focused;
    self.needsDisplay = YES;
}
- (void)drawRect:(NSRect)dirtyRect {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    NSRect box = NSInsetRect(self.bounds, 1.5, 1.5);
    CGFloat radius = NSHeight(box) / 2.0;
    NSColor *fill = self.focused ? RaisedColor(self.theme, dark) : InsetColor(self.theme, dark);
    [fill setFill];
    NSBezierPath *pill = [NSBezierPath bezierPathWithRoundedRect:box xRadius:radius yRadius:radius];
    [pill fill];
    NSColor *border = self.focused
        ? [AccentColor(self.theme, dark) colorWithAlphaComponent:0.85]
        : HairlineColor(self.theme, dark);
    [border setStroke];
    pill.lineWidth = self.focused ? 1.5 : 1.0;
    [pill stroke];
}
@end

@interface PipkinProgressLine : NSView
@property (strong, nonatomic) NSDictionary<NSString *, NSColor *> *theme;
@property (assign, nonatomic) double progress;
@end

@implementation PipkinProgressLine
- (void)setTheme:(NSDictionary<NSString *, NSColor *> *)theme {
    _theme = [theme copy];
    self.needsDisplay = YES;
}
- (void)setProgress:(double)progress {
    _progress = MAX(0.0, MIN(1.0, progress));
    self.needsDisplay = YES;
}
- (void)drawRect:(NSRect)dirtyRect {
    if (self.progress <= 0.0) return;
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    [AccentColor(self.theme, dark) setFill];
    CGFloat w = MAX(18.0, NSWidth(self.bounds) * self.progress);
    NSRectFill(NSMakeRect(0, 0, w, NSHeight(self.bounds)));
}
@end

#pragma mark - Floating sheet container (matches Pipkin .workspace sheet)

@interface PipkinBrowserSheet : NSView
@property (strong, nonatomic) NSDictionary<NSString *, NSColor *> *theme;
@end

@implementation PipkinBrowserSheet
- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    self.wantsLayer = YES;
    // Flush with the window, like the chat beside it; the split view's divider is the only edge.
    self.layer.cornerRadius = 0.0;
    self.layer.masksToBounds = YES;
    self.layer.borderWidth = 0.0;
    [self refreshLayerColors];
    return self;
}
- (void)setTheme:(NSDictionary<NSString *, NSColor *> *)theme {
    _theme = [theme copy];
    [self refreshLayerColors];
}
- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    [self refreshLayerColors];
}
- (void)refreshLayerColors {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    self.layer.backgroundColor = SheetColor(self.theme, dark).CGColor;
    self.layer.borderColor = HairlineColor(self.theme, dark).CGColor;
}
@end

#pragma mark - Pane

@interface PipkinBrowserPane ()
@property (strong, nonatomic) NSDictionary<NSString *, NSColor *> *theme;
@property (strong) PipkinBrowserSheet *sheet;
@property (strong) PipkinChromeHeader *chrome;
@property (strong) NSMutableArray<WKWebView *> *pages;
@property (strong) PipkinTabStrip *strip;
@property (strong) PipkinAddressPill *addressPill;
@property (strong) NSImageView *addressIcon;
@property (strong) NSView *content;
@property (strong) NSTextField *address;
@property (strong) PipkinIconButton *back;
@property (strong) PipkinIconButton *forward;
@property (strong) PipkinIconButton *reload;
@property (strong) PipkinIconButton *linkButton;
@property (strong) PipkinIconButton *external;
@property (strong) PipkinIconButton *closeButton;
@property (strong) PipkinProgressLine *progress;
@property (assign) NSInteger current;
@end

@implementation PipkinBrowserPane

static PipkinIconButton *BrowserToolButton(NSString *symbol, NSString *tip, id target, SEL action) {
    PipkinIconButton *button = [[PipkinIconButton alloc] initWithSymbol:symbol pointSize:13.0 tip:tip target:target action:action];
    [button.widthAnchor constraintEqualToConstant:28].active = YES;
    [button.heightAnchor constraintEqualToConstant:28].active = YES;
    return button;
}

- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    _pages = [NSMutableArray array];
    _current = -1;

    _sheet = [PipkinBrowserSheet new];
    _sheet.translatesAutoresizingMaskIntoConstraints = NO;

    _chrome = [PipkinChromeHeader new];
    _chrome.translatesAutoresizingMaskIntoConstraints = NO;

    _strip = [[PipkinTabStrip alloc] initWithFrame:NSZeroRect];
    _strip.translatesAutoresizingMaskIntoConstraints = NO;
    _strip.add = [[PipkinIconButton alloc] initWithSymbol:@"plus" pointSize:12.5 tip:@"New tab (⌘T)" target:self action:@selector(newTab)];
    _strip.add.translatesAutoresizingMaskIntoConstraints = YES;
    [_strip addSubview:_strip.add];

    _back = BrowserToolButton(@"chevron.left", @"Back (⌘[)", self, @selector(goBack:));
    _forward = BrowserToolButton(@"chevron.right", @"Forward (⌘])", self, @selector(goForward:));
    _reload = BrowserToolButton(@"arrow.clockwise", @"Reload (⌘R)", self, @selector(reloadOrStop:));
    _linkButton = BrowserToolButton(@"link", @"Copy link", self, @selector(copyCurrentURL:));
    _external = BrowserToolButton(@"arrow.up.right.square", @"Open in your default browser", self, @selector(openExternally:));
    _closeButton = BrowserToolButton(@"sidebar.right", @"Hide browser (⌘⇧B)", self, @selector(closePane:));

    _addressPill = [PipkinAddressPill new];
    _addressPill.translatesAutoresizingMaskIntoConstraints = NO;

    NSImageSymbolConfiguration *iconCfg = [NSImageSymbolConfiguration configurationWithPointSize:11.5 weight:NSFontWeightMedium];
    _addressIcon = [NSImageView imageViewWithImage:[[NSImage imageWithSystemSymbolName:@"magnifyingglass" accessibilityDescription:nil] imageWithSymbolConfiguration:iconCfg]];
    _addressIcon.translatesAutoresizingMaskIntoConstraints = NO;

    _address = [NSTextField new];
    _address.placeholderString = @"Search or enter a URL";
    _address.bordered = NO;
    _address.drawsBackground = NO;
    _address.focusRingType = NSFocusRingTypeNone;
    _address.font = [NSFont systemFontOfSize:12.5];
    _address.lineBreakMode = NSLineBreakByTruncatingTail;
    _address.cell.scrollable = YES;
    _address.delegate = self;
    _address.target = self;
    _address.action = @selector(addressEntered:);
    _address.translatesAutoresizingMaskIntoConstraints = NO;

    [_addressPill addSubview:_addressIcon];
    [_addressPill addSubview:_address];
    [NSLayoutConstraint activateConstraints:@[
        [_addressPill.heightAnchor constraintEqualToConstant:32],
        [_addressIcon.leadingAnchor constraintEqualToAnchor:_addressPill.leadingAnchor constant:12],
        [_addressIcon.centerYAnchor constraintEqualToAnchor:_addressPill.centerYAnchor],
        [_addressIcon.widthAnchor constraintEqualToConstant:13],
        [_addressIcon.heightAnchor constraintEqualToConstant:13],
        [_address.leadingAnchor constraintEqualToAnchor:_addressIcon.trailingAnchor constant:7],
        [_address.trailingAnchor constraintEqualToAnchor:_addressPill.trailingAnchor constant:-12],
        [_address.centerYAnchor constraintEqualToAnchor:_addressPill.centerYAnchor],
    ]];

    _progress = [PipkinProgressLine new];
    _progress.hidden = YES;
    _progress.translatesAutoresizingMaskIntoConstraints = NO;

    NSStackView *navGroup = [NSStackView stackViewWithViews:@[_back, _forward, _reload]];
    navGroup.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    navGroup.spacing = 2;

    NSStackView *rightGroup = [NSStackView stackViewWithViews:@[_linkButton, _external, _closeButton]];
    rightGroup.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    rightGroup.spacing = 2;

    NSStackView *bar = [NSStackView stackViewWithViews:@[navGroup, _addressPill, rightGroup]];
    bar.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    bar.alignment = NSLayoutAttributeCenterY;
    bar.spacing = 8;
    bar.edgeInsets = NSEdgeInsetsMake(2, 10, 8, 10);
    bar.translatesAutoresizingMaskIntoConstraints = NO;
    [_addressPill setContentHuggingPriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];

    [_chrome addSubview:_strip];
    [_chrome addSubview:bar];

    _content = [NSView new];
    _content.translatesAutoresizingMaskIntoConstraints = NO;

    for (NSView *view in @[_chrome, _content, _progress]) [_sheet addSubview:view];
    [self addSubview:_sheet];
    [NSLayoutConstraint activateConstraints:@[
        // Fills the pane edge to edge, matching the chat (.workspace) in the Mac app.
        [_sheet.topAnchor constraintEqualToAnchor:self.topAnchor constant:0],
        [_sheet.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:0],
        [_sheet.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:0],
        [_sheet.bottomAnchor constraintEqualToAnchor:self.bottomAnchor constant:0],

        [_chrome.topAnchor constraintEqualToAnchor:_sheet.topAnchor],
        [_chrome.leadingAnchor constraintEqualToAnchor:_sheet.leadingAnchor],
        [_chrome.trailingAnchor constraintEqualToAnchor:_sheet.trailingAnchor],
        [_strip.topAnchor constraintEqualToAnchor:_chrome.topAnchor constant:6],
        [_strip.leadingAnchor constraintEqualToAnchor:_chrome.leadingAnchor],
        [_strip.trailingAnchor constraintEqualToAnchor:_chrome.trailingAnchor],
        [_strip.heightAnchor constraintEqualToConstant:34],
        [bar.topAnchor constraintEqualToAnchor:_strip.bottomAnchor constant:2],
        [bar.leadingAnchor constraintEqualToAnchor:_chrome.leadingAnchor],
        [bar.trailingAnchor constraintEqualToAnchor:_chrome.trailingAnchor],
        [bar.bottomAnchor constraintEqualToAnchor:_chrome.bottomAnchor],
        [_progress.topAnchor constraintEqualToAnchor:_chrome.bottomAnchor constant:-2],
        [_progress.leadingAnchor constraintEqualToAnchor:_sheet.leadingAnchor],
        [_progress.trailingAnchor constraintEqualToAnchor:_sheet.trailingAnchor],
        [_progress.heightAnchor constraintEqualToConstant:2],
        [_content.topAnchor constraintEqualToAnchor:_chrome.bottomAnchor],
        [_content.leadingAnchor constraintEqualToAnchor:_sheet.leadingAnchor],
        [_content.trailingAnchor constraintEqualToAnchor:_sheet.trailingAnchor],
        [_content.bottomAnchor constraintEqualToAnchor:_sheet.bottomAnchor],
    ]];
    [self refreshThemeAppearance];
    return self;
}

- (void)dealloc {
    for (WKWebView *page in _pages) {
        for (NSString *key in ObservedKeys()) [page removeObserver:self forKeyPath:key];
    }
}

- (void)drawRect:(NSRect)dirtyRect {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    // Same translucent canvas as the page, over the window's frosted backdrop.
    [[CanvasColor(self.theme, dark) colorWithAlphaComponent:0.68] setFill];
    NSRectFillUsingOperation(dirtyRect, NSCompositingOperationCopy);
}

- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    [self refreshThemeAppearance];
}

- (void)applyThemeColors:(NSDictionary<NSString *, NSColor *> *)colors {
    self.theme = [colors copy];
    [self refreshThemeAppearance];
}

- (void)refreshThemeAppearance {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    self.sheet.theme = self.theme;
    self.chrome.theme = self.theme;
    self.addressPill.theme = self.theme;
    self.progress.theme = self.theme;
    self.strip.add.theme = self.theme;
    for (PipkinIconButton *btn in @[self.back, self.forward, self.reload, self.linkButton, self.external, self.closeButton]) {
        btn.theme = self.theme;
    }
    for (PipkinTabButton *tab in self.strip.tabs) tab.theme = self.theme;
    self.address.textColor = InkColor(self.theme, dark);
    [self updateAddressIcon];
    self.needsDisplay = YES;
}

- (void)updateAddressIcon {
    BOOL dark = IsDarkAppearance(self.effectiveAppearance);
    BOOL editing = self.addressPill.focused;
    NSString *scheme = self.webView.URL.scheme.lowercaseString ?: @"";
    NSString *symbol = @"magnifyingglass";
    NSColor *tint = MutedColor(self.theme, dark);
    if (!editing && [scheme isEqualToString:@"https"]) {
        symbol = @"lock.fill";
        tint = [AccentColor(self.theme, dark) colorWithAlphaComponent:0.85];
    } else if (!editing && [scheme isEqualToString:@"http"]) {
        symbol = @"globe";
    }
    NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:11.0 weight:NSFontWeightMedium];
    self.addressIcon.image = [[NSImage imageWithSystemSymbolName:symbol accessibilityDescription:nil] imageWithSymbolConfiguration:cfg];
    self.addressIcon.contentTintColor = tint;
}

- (WKWebView *)webView {
    return self.current >= 0 && self.current < (NSInteger)self.pages.count ? self.pages[self.current] : nil;
}

#pragma mark Tabs

- (WKWebView *)addTabWithConfiguration:(WKWebViewConfiguration *)given select:(BOOL)select {
    WKWebViewConfiguration *config = given;
    if (!config) {
        config = [WKWebViewConfiguration new];
        config.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
        config.applicationNameForUserAgent = @"Version/18.2 Safari/605.1.15";
        config.defaultWebpagePreferences.preferredContentMode = WKContentModeDesktop;
        config.defaultWebpagePreferences.allowsContentJavaScript = YES;
        config.preferences.javaScriptCanOpenWindowsAutomatically = YES;
        @try { [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"]; } @catch (NSException *e) {}
    }
    WKWebView *page = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:config];
    page.customUserAgent = kSafariUserAgent;
    page.navigationDelegate = self;
    page.UIDelegate = self;
    page.allowsBackForwardNavigationGestures = YES;
    page.allowsMagnification = YES;
    if (@available(macOS 13.3, *)) page.inspectable = YES;
    page.translatesAutoresizingMaskIntoConstraints = NO;
    page.hidden = YES;
    [self.content addSubview:page];
    [NSLayoutConstraint activateConstraints:@[
        [page.topAnchor constraintEqualToAnchor:self.content.topAnchor],
        [page.leadingAnchor constraintEqualToAnchor:self.content.leadingAnchor],
        [page.trailingAnchor constraintEqualToAnchor:self.content.trailingAnchor],
        [page.bottomAnchor constraintEqualToAnchor:self.content.bottomAnchor],
    ]];
    for (NSString *key in ObservedKeys()) [page addObserver:self forKeyPath:key options:0 context:nil];

    NSInteger insertAt = self.current >= 0 ? self.current + 1 : (NSInteger)self.pages.count;
    [self.pages insertObject:page atIndex:insertAt];
    PipkinTabButton *tab = [[PipkinTabButton alloc] initWithFrame:NSZeroRect];
    tab.theme = self.theme;
    __weak PipkinBrowserPane *weakSelf = self;
    __weak WKWebView *weakPage = page;
    tab.onSelect = ^{ [weakSelf selectPage:weakPage]; };
    tab.onClose = ^{ [weakSelf closePage:weakPage]; };
    [self.strip.tabs insertObject:tab atIndex:insertAt];
    [self.strip addSubview:tab];
    if (select || self.current < 0) [self selectIndex:insertAt];
    else if (insertAt <= self.current) self.current += 1;
    self.strip.needsLayout = YES;
    return page;
}

- (void)selectPage:(WKWebView *)page {
    NSUInteger index = [self.pages indexOfObject:page];
    if (index != NSNotFound) [self selectIndex:index];
}

- (void)selectIndex:(NSInteger)index {
    if (index < 0 || index >= (NSInteger)self.pages.count) return;
    self.current = index;
    for (NSInteger i = 0; i < (NSInteger)self.pages.count; i++) {
        self.pages[i].hidden = i != index;
        self.strip.tabs[i].selected = i == index;
    }
    [self refreshToolbar];
    if (self.window.firstResponder != self.address.currentEditor) {
        self.address.stringValue = self.webView.URL.absoluteString ?: @"";
    }
    [self updateAddressIcon];
}

- (void)closePage:(WKWebView *)page {
    NSUInteger index = [self.pages indexOfObject:page];
    if (index == NSNotFound) return;
    for (NSString *key in ObservedKeys()) [page removeObserver:self forKeyPath:key];
    [page stopLoading];
    [page removeFromSuperview];
    [self.pages removeObjectAtIndex:index];
    [self.strip.tabs[index] removeFromSuperview];
    [self.strip.tabs removeObjectAtIndex:index];
    self.strip.needsLayout = YES;
    if (!self.pages.count) {
        self.current = -1;
        if (self.onClose) self.onClose();
        return;
    }
    NSInteger next = (NSInteger)index <= self.current ? MAX(0, self.current - 1) : self.current;
    if ((NSInteger)index == self.current) next = MIN((NSInteger)index, (NSInteger)self.pages.count - 1);
    self.current = -1;
    [self selectIndex:next];
}

- (void)newTab {
    [self addTabWithConfiguration:nil select:YES];
    [self.webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:kHome]]];
    [self focusAddressBar];
}

- (void)closeCurrentTab {
    if (self.webView) [self closePage:self.webView];
}

- (void)openURL:(NSURL *)url {
    if (!url) return;
    if (!self.webView) [self addTabWithConfiguration:nil select:YES];
    [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
}

- (void)openURLInNewTab:(NSURL *)url {
    if (!url) return;
    [self addTabWithConfiguration:nil select:YES];
    [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
}

- (void)openInput:(NSString *)text {
    NSString *trimmed = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!trimmed.length) {
        [self loadHomeIfEmpty];
        [self focusAddressBar];
        return;
    }
    [self openURL:[self urlForInput:trimmed]];
}

- (void)loadHomeIfEmpty {
    if (!self.pages.count) [self openURL:[NSURL URLWithString:kHome]];
}

- (void)focusAddressBar {
    if (self.webView.URL.absoluteString.length) {
        self.address.stringValue = self.webView.URL.absoluteString;
    }
    [self.window makeFirstResponder:self.address];
    [self.address selectText:nil];
}

#pragma mark Toolbar state

- (void)refreshToolbar {
    WKWebView *page = self.webView;
    self.back.enabled = page.canGoBack;
    self.forward.enabled = page.canGoForward;
    BOOL hasWebURL = [@[@"http", @"https"] containsObject:page.URL.scheme.lowercaseString ?: @""];
    self.linkButton.enabled = hasWebURL;
    self.external.enabled = hasWebURL;
    BOOL loading = page.loading;
    NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:13.0 weight:NSFontWeightMedium];
    self.reload.image = [[NSImage imageWithSystemSymbolName:loading ? @"xmark" : @"arrow.clockwise" accessibilityDescription:loading ? @"Stop" : @"Reload"] imageWithSymbolConfiguration:cfg];
    self.reload.toolTip = loading ? @"Stop" : @"Reload (⌘R)";
    self.progress.hidden = !loading;
    self.progress.progress = page.estimatedProgress;
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    WKWebView *page = object;
    NSUInteger index = [self.pages indexOfObject:page];
    if (index == NSNotFound) return;
    if ([keyPath isEqual:@"title"] || [keyPath isEqual:@"URL"]) {
        NSString *title = page.title.length ? page.title : (page.URL.host ?: @"New Tab");
        self.strip.tabs[index].label.stringValue = title;
        self.strip.tabs[index].toolTip = title;
    }
    if (page != self.webView) return;
    [self refreshToolbar];
    if ([keyPath isEqual:@"URL"]) {
        if (self.window.firstResponder != self.address.currentEditor) {
            self.address.stringValue = page.URL.absoluteString ?: @"";
        }
        [self updateAddressIcon];
    }
}

#pragma mark Actions

- (void)goBack:(id)sender { [self.webView goBack]; }
- (void)goForward:(id)sender { [self.webView goForward]; }
- (void)reloadOrStop:(id)sender {
    if (self.webView.loading) [self.webView stopLoading];
    else [self.webView reload];
}
- (void)copyCurrentURL:(id)sender {
    NSString *url = self.webView.URL.absoluteString;
    if (!url.length) return;
    NSPasteboard *pb = [NSPasteboard generalPasteboard];
    [pb clearContents];
    [pb setString:url forType:NSPasteboardTypeString];
    NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:12.5 weight:NSFontWeightSemibold];
    self.linkButton.image = [[NSImage imageWithSystemSymbolName:@"checkmark" accessibilityDescription:@"Copied"] imageWithSymbolConfiguration:cfg];
    self.linkButton.highlightedState = YES;
    __weak PipkinBrowserPane *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (!weakSelf) return;
        NSImageSymbolConfiguration *linkCfg = [NSImageSymbolConfiguration configurationWithPointSize:13.0 weight:NSFontWeightMedium];
        weakSelf.linkButton.image = [[NSImage imageWithSystemSymbolName:@"link" accessibilityDescription:@"Copy link"] imageWithSymbolConfiguration:linkCfg];
        weakSelf.linkButton.highlightedState = NO;
    });
}
- (void)openExternally:(id)sender {
    NSURL *url = self.webView.URL;
    NSString *scheme = url.scheme.lowercaseString ?: @"";
    if (url && [@[@"http", @"https"] containsObject:scheme]) {
        [[NSWorkspace sharedWorkspace] openURL:url];
    }
}
- (void)closePane:(id)sender { if (self.onClose) self.onClose(); }

/// Turns what was typed into a URL: an address if it looks like one, otherwise a Google search.
- (NSURL *)urlForInput:(NSString *)text {
    BOOL hasSpace = [text containsString:@" "];
    if (!hasSpace && ([text hasPrefix:@"localhost:"] || [text hasPrefix:@"127.0.0.1:"] ||
                      [text isEqualToString:@"localhost"] || [text hasPrefix:@"localhost/"] || [text hasPrefix:@"127.0.0.1/"])) {
        NSURL *localURL = [NSURL URLWithString:[@"http://" stringByAppendingString:text]];
        if (localURL) return localURL;
    }
    NSURLComponents *parts = [NSURLComponents componentsWithString:text];
    NSString *scheme = parts.scheme.lowercaseString ?: @"";
    BOOL hasScheme = [@[@"http", @"https"] containsObject:scheme];
    BOOL looksLikeHost = !scheme.length && !hasSpace && [text containsString:@"."];
    if (hasScheme) return parts.URL;
    if (looksLikeHost) {
        NSURL *url = [NSURL URLWithString:[@"https://" stringByAppendingString:text]];
        if (url) return url;
    }
    NSURLComponents *search = [NSURLComponents componentsWithString:kSearch];
    search.queryItems = @[[NSURLQueryItem queryItemWithName:@"q" value:text]];
    return search.URL;
}

- (void)addressEntered:(id)sender {
    NSString *text = [self.address.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!text.length) return;
    [self openURL:[self urlForInput:text]];
    [self.window makeFirstResponder:self.webView];
}

- (void)controlTextDidBeginEditing:(NSNotification *)notification {
    self.addressPill.focused = YES;
    [self updateAddressIcon];
}

- (void)controlTextDidEndEditing:(NSNotification *)notification {
    self.addressPill.focused = NO;
    [self updateAddressIcon];
}

- (BOOL)control:(NSControl *)control textView:(NSTextView *)textView doCommandBySelector:(SEL)command {
    if (command == @selector(cancelOperation:)) {
        self.address.stringValue = self.webView.URL.absoluteString ?: @"";
        [self.window makeFirstResponder:self.webView];
        return YES;
    }
    return NO;
}

/// Chrome-style shortcuts while focus is inside the browser.
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    NSResponder *responder = self.window.firstResponder;
    BOOL inside = [responder isKindOfClass:[NSView class]] && [(NSView *)responder isDescendantOf:self];
    if (!inside || self.hidden) return [super performKeyEquivalent:event];
    NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    NSString *key = event.charactersIgnoringModifiers.lowercaseString;
    BOOL cmd = flags == NSEventModifierFlagCommand;
    if (cmd && [key isEqual:@"t"]) { [self newTab]; return YES; }
    if (cmd && [key isEqual:@"w"]) { [self closeCurrentTab]; return YES; }
    if (cmd && [key isEqual:@"l"]) { [self focusAddressBar]; return YES; }
    if (cmd && [key isEqual:@"r"]) { [self.webView reload]; return YES; }
    if (cmd && [key isEqual:@"["]) { [self.webView goBack]; return YES; }
    if (cmd && [key isEqual:@"]"]) { [self.webView goForward]; return YES; }
    if (cmd && key.length == 1 && [key characterAtIndex:0] >= '1' && [key characterAtIndex:0] <= '9') {
        NSInteger n = [key characterAtIndex:0] - '1';
        [self selectIndex:n == 8 ? (NSInteger)self.pages.count - 1 : n];
        return YES;
    }
    if ((flags & NSEventModifierFlagControl) && event.keyCode == 48 && self.pages.count > 1) {  // ⌃Tab / ⌃⇧Tab
        NSInteger step = (flags & NSEventModifierFlagShift) ? -1 : 1;
        [self selectIndex:(self.current + step + (NSInteger)self.pages.count) % (NSInteger)self.pages.count];
        return YES;
    }
    return [super performKeyEquivalent:event];
}

#pragma mark Agent access

- (void)readPage:(WKWebView *)page attempt:(NSInteger)attempt completion:(void (^)(NSDictionary *))completion {
    if (!page.superview) {
        completion(@{@"error": @"That browser tab was closed."});
        return;
    }
    if ((page.loading || !page.URL) && attempt < 60) {
        __weak PipkinBrowserPane *weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.25 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            [weakSelf readPage:page attempt:attempt + 1 completion:completion];
        });
        return;
    }
    NSString *script = @"(() => { const main = document.querySelector('main, article, [role=main]') || document.body;"
                       @" const text = (main ? main.innerText : '') || (document.body ? document.body.innerText : '');"
                       @" return JSON.stringify({ title: document.title, url: location.href, text: text.slice(0, 40000) }); })()";
    [page evaluateJavaScript:script completionHandler:^(id value, NSError *error) {
        NSDictionary *result = nil;
        if ([value isKindOfClass:[NSString class]]) {
            result = [NSJSONSerialization JSONObjectWithData:[value dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
        }
        if (![result isKindOfClass:[NSDictionary class]]) {
            result = @{@"title": page.title ?: @"", @"url": page.URL.absoluteString ?: @"",
                       @"error": page.loading ? @"The page is still loading." : @"Could not read this page."};
        }
        completion(result);
    }];
}

- (void)agentRequest:(NSString *)op url:(NSURL *)url completion:(void (^)(NSDictionary *))completion {
    if ([op isEqual:@"open"]) {
        if (!url) {
            completion(@{@"error": @"Give a full http(s) URL."});
            return;
        }
        // Reuse a fresh home tab instead of leaving an empty Google tab behind.
        WKWebView *page = self.webView;
        BOOL fresh = page && !page.canGoBack && (!page.URL || [page.URL.absoluteString isEqual:kHome]);
        if (fresh) [self openURL:url];
        else [self openURLInNewTab:url];
        [self readPage:self.webView attempt:0 completion:completion];
    } else if (self.webView) {
        [self readPage:self.webView attempt:0 completion:completion];
    } else {
        completion(@{@"error": @"The browser has no open tab."});
    }
}

#pragma mark Web view

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSString *scheme = action.request.URL.scheme.lowercaseString ?: @"";
    if ([@[@"http", @"https", @"about", @"blob", @"data"] containsObject:scheme]) {
        // ⌘-click opens the link in a new background tab, like Chrome.
        if (action.navigationType == WKNavigationTypeLinkActivated && (action.modifierFlags & NSEventModifierFlagCommand) &&
            [@[@"http", @"https"] containsObject:scheme]) {
            [[self addTabWithConfiguration:nil select:NO] loadRequest:action.request];
            decisionHandler(WKNavigationActionPolicyCancel);
            return;
        }
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    // Only forward safe external link schemes (mailto/tel) to macOS; never file:// or smb://.
    if (action.navigationType == WKNavigationTypeLinkActivated && action.request.URL &&
        [@[@"mailto", @"tel"] containsObject:scheme]) {
        [[NSWorkspace sharedWorkspace] openURL:action.request.URL];
    }
    decisionHandler(WKNavigationActionPolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    // target=_blank links and pop-ups (sign-in windows included) open as a new tab that keeps its opener.
    return [self addTabWithConfiguration:configuration select:YES];
}

- (void)webViewDidClose:(WKWebView *)webView {
    [self closePage:webView];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (error.code == NSURLErrorCancelled) return;
    NSString *message = [[error.localizedDescription stringByReplacingOccurrencesOfString:@"&" withString:@"&amp;"]
                         stringByReplacingOccurrencesOfString:@"<" withString:@"&lt;"];
    NSString *html = [NSString stringWithFormat:
        @"<meta name=color-scheme content='light dark'><title>Can't open page</title><style>"
        @"body{margin:0;min-height:100vh;display:grid;place-items:center;padding:32px;font:14px -apple-system,BlinkMacSystemFont,sans-serif;background:#fbfaf7;color:#1a1c1a}"
        @"main{max-width:380px;padding:22px 24px;border-radius:16px;background:#ffffff;border:1px solid #e2dfd6;text-align:center}"
        @"h3{margin:0 0 8px;font:650 17px/1.3 ui-rounded,'SF Pro Rounded',-apple-system,sans-serif;letter-spacing:-.02em}"
        @"p{margin:0;color:#6f746b;line-height:1.55}"
        @"@media(prefers-color-scheme:dark){body{background:#151715;color:#ecefea}main{background:#1b1e1c;border-color:#272b28}p{color:#8d9389}}"
        @"</style><main><h3>Can't open this page</h3><p>%@</p></main>", message];
    [webView loadHTMLString:html baseURL:nil];
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completion {
    NSAlert *alert = [NSAlert new];
    alert.messageText = frame.request.URL.host ?: @"This page says";
    alert.informativeText = message;
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { completion(); }];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completion {
    NSAlert *alert = [NSAlert new];
    alert.messageText = frame.request.URL.host ?: @"This page asks";
    alert.informativeText = message;
    [alert addButtonWithTitle:@"OK"];
    [alert addButtonWithTitle:@"Cancel"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { completion(r == NSAlertFirstButtonReturn); }];
}

// Websites opened in Pipkin's browser never get the microphone or camera.
- (void)webView:(WKWebView *)webView requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame type:(WKMediaCaptureType)type decisionHandler:(void (^)(WKPermissionDecision))decisionHandler API_AVAILABLE(macos(12.0)) {
    decisionHandler(WKPermissionDecisionDeny);
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completion {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        completion(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

@end
