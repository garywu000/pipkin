Claude · Lumen

Principles
- Three glass planes (sidebar, sheet, canvas) float on a quiet near-black canvas lit by soft neutral light. Depth comes from a top-light rim and shadow, not colour.
- One cool accent (Ocean blue by default, swappable) used only for "now": the live chat, the current step and the spinner. Success and failure keep their own muted colours.
- Crisp geometry: radii of 6, 8 and 12px with hairlines. Your message is a slab with a left rule, not a bubble.
- Monospaced readouts for anything machine-like (model, time, paths, counts, tokens). Sentences only where a person reads.
- Motion is short and eased (200ms, cubic-bezier .2,.8,.2,1). Reduced motion keeps only fades.

Agent run formatting
- One ledger per run. A header strip of readouts (state · 0:42 · folder · permission · web · plan 2/4) replaces scattered badges.
- Every step is one aligned row: icon, verb, monospaced target, and the result on the right (3 matches · 80 lines · exit 1 · +3 −1). It scans like a log.
- Output and diffs open under their own step, indented to the text column, with line numbers and a hunk header.
- Approval is the single tinted card, with the exact command and keyboard hints (↩ approve, esc deny, Always allow).
- Notices sit in a quiet single line inside the ledger, so they don't read as answers.
- The answer reads like a document: no avatar block, a mono label, then prose, lists, a code block with a header, and a metadata row (files, tests, tokens, time).
