Pipkin v3.0.2 beta brings **Lumen**, a new look for Pipkin 3, and calmer Agent runs. Your chats, projects and settings come with you. The official release follows as v3.0.3.

### Lumen
- **Graphite & sage.** A new default theme: near-black dark mode, cool neutral light mode, and a quieter Pipkin green that marks only what is happening now. The other palettes are still in **Settings › General › Palette**.
- **A clear conversation.** Your messages sit on the right in a quiet card; Pipkin works and answers on the left, reading like a document under a small label. Corners are tighter, and glass is kept for floating layers: the top bar, the composer, menus and dialogs.
- **Cleaner type.** Labels, counts and readouts use the system font with even-width figures; headings use SF Pro Display. Monospace is kept for code, commands and diffs. No downloaded fonts.
- **Smoother motion.** Short, eased entrances, smooth unfolding where the system supports it, and a thin moving line instead of a glow while Pipkin works. **Reduced** motion keeps gentle fades only.

### Agent runs
- **Plan first.** The run header shows folder, permission and web access in one quiet line, with a small progress bar. The plan stays open above the steps, and the current step is marked **In progress**.
- **One line per action.** Each step shows what it did and the result (3 matches, lines 1–80 of 120, +3 −1, exit 0). Output, commands and diffs appear only when you unfold a step.
- **Long runs stay short.** After eight actions, earlier ones fold behind **Show N earlier steps**. Finished runs collapse to a one-line summary; click to reopen.
- **Clear approvals.** The approval card shows the exact command or change. Press **Enter** to approve or **Esc** to deny. The action it holds back reads *waiting*, not running.

### Also in this beta
- **More at home on the Mac.** The window has no title strip: the sidebar is frosted glass that lets your desktop through, the traffic lights sit in the sidebar level with the top bar, and the chat fills the window edge to edge. Drag the window from any empty part of the top bar or sidebar; double-click to zoom.
- First-run setup now offers **Turbo** next to Ask first, Read only and Auto-edit.
- Studio's Plan tab is roomier: the folder name gets the full width, progress sits on its own row, long steps wrap, and **Now** is a clear card. The in-chat plan hides while that tab is open.
- Small models that write a tool call as text are recovered or asked again, so raw JSON never shows up as an answer.
- The top bar and side panel adapt so controls never overlap in smaller windows, and Studio's top bar stays on one row at common laptop widths.
- Sturdier updates: a dropped connection mid-download ends in **Try again** instead of a stuck download, and two first-launch snapshots in the same second no longer overwrite each other.
- A reply that shows tool JSON followed by an explanation is kept as an answer instead of being treated as a broken tool call.

Beta: turn on **Settings › General › Beta updates** to receive it.
