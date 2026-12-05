<p align="center">
  <img src="dist/favicon.png" alt="Pipkin" width="96" height="96">
</p>
<h1 align="center">Pipkin</h1>
<p align="center"><strong>Your local AI workbench.</strong><br>
Chat, build and automate with open models on your own Mac or PC.<br>An agent that plans, edits and checks its work, and asks before it touches anything.</p>
<p align="center">
  <a href="https://github.com/garywu000/pipkin/releases/latest"><img alt="Stable" src="https://img.shields.io/github/v/release/garywu000/pipkin?label=stable&color=2f7d5b"></a>
  <a href="https://github.com/garywu000/pipkin/releases/tag/v3.0.3"><img alt="Beta" src="https://img.shields.io/badge/beta-v3.0.3-4fae84"></a>
  <img alt="macOS 15+ and Windows 10/11" src="https://img.shields.io/badge/macOS%2015%2B%20%C2%B7%20Windows%2010%2F11-30363d">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/github/license/garywu000/pipkin?color=30363d"></a>
</p>
<p align="center">
  <a href="https://github.com/garywu000/pipkin/releases/latest/download/Pipkin-macos-arm64.dmg"><img src="docs/download-macos.svg" alt="Download Pipkin for Mac (macOS 15 or later, Apple Silicon)" width="264" height="76"></a>
  <a href="https://github.com/garywu000/pipkin/releases/latest/download/Pipkin-windows-x64-setup.exe"><img src="docs/download-windows.svg" alt="Download Pipkin for Windows (10 or 11, x64)" width="264" height="76"></a>
</p>
<p align="center">
  <a href="https://garywu000.github.io/pipkin/"><b>Website</b></a> ·
  <a href="docs/GUIDE.md">Guide</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <img src="docs/hero.png" alt="A Pipkin Agent run: a four-step plan, each finished, with the file changes waiting for approval" width="880">
</p>

## Why Pipkin

|  |  |
| --- | --- |
| **Private by default** | Models run through [Ollama](https://ollama.com) on your hardware. Prompts, files and voice stay there unless you turn on web search or a connector. No account, no tracking. |
| **An agent you can trust** | Every edit, command and outside write is approved against its exact contents, with checkpoints, undo and resumable runs. Choose **Read only**, **Ask first**, **Auto-edit** or **Turbo**. |
| **Built for real work** | Turn a folder into a website, report, deck or PDF. Work with GitHub and Google Drive through reviewed actions. Schedule tasks that run while you're away. |
| **Fast and native** | A small Python core and a dependency-free UI in WebKit on Mac and WebView2 on Windows. No Electron. Updates are Ed25519-signed and roll back if anything goes wrong. |

## Get started

1. **Install [Ollama](https://ollama.com/download)** and pull a model:
   ```sh
   ollama pull qwen3:4b-instruct
   ```
2. **Install Pipkin** with the buttons above.
   - **Mac** (macOS 15+, Apple Silicon): open the DMG and drag Pipkin into Applications. The first time, open **System Settings › Privacy & Security** and click **Open Anyway**.
   - **Windows** (10 22H2 or 11, x64): run the setup. No admin needed. If SmartScreen appears, click **More info › Run anyway**.
3. **Ask something in Chat**, or switch to **Agent**, pick a folder and start in **Ask first**.

Which model fits your machine? See [Choosing a model](docs/GUIDE.md#choosing-a-model-for-agent). Agent needs one that supports tool calls.

> [!TIP]
> **Try Pipkin 3 (beta).** A new graphite-and-sage look, calmer Agent runs, a native Mac window and one-step installers. [Download v3.0.3 beta](https://github.com/garywu000/pipkin/releases/tag/v3.0.3), or turn on **Settings › General › Beta updates**.

## What's inside

| | |
| --- | --- |
| **Chat** | Saved history and projects, attachments and long pastes, Markdown and LaTeX, citations, `/` skills |
| **Agent** | Plan → act → verify, payload-bound approvals, per-file undo, working notes, optional two-model runs |
| **Outputs** | Websites, Word, PowerPoint and PDF, study guides and checklists with cited sources |
| **Connectors** | GitHub (branches, commits, PRs, issues, releases) · Google Drive, Docs, Sheets and Slides |
| **Voice** | On-device dictation (whisper.cpp) and hands-free conversation with natural voices (Kokoro) |
| **Automation** | Scheduled background tasks, run history and a "Waiting for you" inbox |

Read the [guide](docs/GUIDE.md) for how each one works.

## Privacy and security

Inference, chats, settings and usage totals stay on your computer. Agent file tools are limited to the folder you choose, shell commands are off until you turn them on, and Mac commands run in a sandbox with no network. On launch, Pipkin asks GitHub only for the newest version number; you can turn that off. Details are in the [guide](docs/GUIDE.md#security-and-privacy-in-detail). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Build from source

```sh
git clone https://github.com/garywu000/pipkin.git && cd pipkin
sh shell/package.sh && open build/Pipkin.app
```

Run the tests with `python3 -m unittest discover -s tests`. For Windows builds, see the [Windows guide](windows/README.md); for the repository layout, see the [guide](docs/GUIDE.md#repository-layout).

## Contributing

Ideas, bugs and tasks Pipkin should handle are welcome as [issues](https://github.com/garywu000/pipkin/issues). On the roadmap: Developer ID signing and notarization, Calendar and Gmail connectors, and published model benchmarks.

## License

[MIT](LICENSE). Bundled libraries are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
