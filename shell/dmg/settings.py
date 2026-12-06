# dmgbuild settings for Pipkin-macos-arm64.dmg (same approach as Notch Island and Sonarc): writes the window layout
# straight into the image's .DS_Store, so building needs no Finder, no AppleScript and no window on screen.
import os

app = defines["app"]

format = "ULFO"
filesystem = "HFS+"
files = [app]
symlinks = {"Applications": "/Applications"}
icon = os.path.join(app, "Contents", "Resources", "LocalModel.icns")   # the volume icon
badge_icon = None
# Keep in sync with background.html.
icon_locations = {os.path.basename(app): (170, 205), "Applications": (490, 205)}
background = defines["background"]
# Finder counts the title bar in this size: 400 pt of content shows the whole background.
window_rect = ((200, 120), (660, 428))
default_view = "icon-view"
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
show_icon_preview = False
icon_size = 112
text_size = 12
arrange_by = None
# No hide_extensions: it writes com.apple.FinderInfo onto the bundle, which breaks its code signature
# (codesign --strict). Finder hides ".app" anyway.
