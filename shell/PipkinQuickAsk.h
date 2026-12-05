// Quick Ask: a global shortcut freezes the screen, the user drags a region, and a small floating card asks a
// local vision model about it. The card is a page served by Pipkin's local server (dist/quickask.html).
#import <Cocoa/Cocoa.h>

@protocol PipkinQuickAskHost <NSObject>
/// Port of the local server the card talks to.
- (NSInteger)quickAskPort;
/// Make sure the local server is running (start it without the main window if Pipkin is tucked away).
- (void)quickAskEnsureServer:(void (^)(BOOL ok))done;
/// Opens Pipkin's main window on the Quick Ask history.
- (void)quickAskOpenHistory;
@end

@interface PipkinQuickAsk : NSObject
- (instancetype)initWithHost:(id<PipkinQuickAskHost>)host;
/// True while the overlay or a card is on screen.
@property (nonatomic, readonly) BOOL active;
/// The menu item kept in sync with the shortcut.
@property (nonatomic, weak) NSMenuItem *menuItem;
- (void)trigger;
/// Loads the card page in the background so the first Quick Ask opens without a blank flash.
- (void)prewarm;
/// Closes any card and asks the server to unload Quick Ask models. Blocks briefly; for quitting.
- (void)shutdown;
/// Handles {type: "quickask-shortcut", ...} messages from the main page; returns a JS call to answer with, or nil.
- (NSString *)handleShortcutMessage:(NSDictionary *)message;
@end
