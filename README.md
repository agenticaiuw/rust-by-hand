# 🦀 Rust by Hand

An interactive, hands-on Rust course that runs in your browser and compiles your code with your **real local Rust toolchain**. Built by [Agentic AI UW](https://github.com/agenticaiuw).

**22 sections · 137 lessons** — from `fn main()` to lifetimes, fearless concurrency, typestate, macros, multi-file projects, `cargo test`, `serde`, `thiserror`, and async `tokio` services.

## Quick start

**1. Install Rust** (skip if `rustc --version` already works)

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

**2. Clone and run** (needs Python 3, no extra packages)

```bash
git clone https://github.com/agenticaiuw/rust-by-hand.git
cd rust-by-hand
python3 server.py
```

**3. Open** http://127.0.0.1:8787

The first launch downloads a few crates (`serde`, `tokio`, …) in the background for the later sections.

## How it works

- Read the lesson on the left, type the code by hand on the right, press **⌘↵ / Ctrl+↵**.
- Each lesson lists exactly what's required to pass. Lessons with branches re-run your code with other inputs to check every case.
- Progress and code save automatically in your browser.

Everything is keyboard-driven — press **`⌘K` / `Ctrl+K`** to jump to any lesson, chat, or command.

| Shortcut (Mac) | Windows/Linux | Action |
|---|---|---|
| `⌘K` | `Ctrl+K` | Command palette: search lessons, chats, commands |
| `⌘↵` | `Ctrl+↵` | Run & check |
| `⌥]` / `⌥[` | `Alt+]` / `Alt+[` | Next / previous lesson |
| `⌥⇧]` / `⌥⇧[` | `Alt+Shift+]` / `Alt+Shift+[` | Next / previous section |
| `⌥H` | `Alt+H` | Hint, then solution |
| `⌥1`–`⌥9` | `Alt+1`–`Alt+9` | Switch file tab |
| `⌥J` / `⌥K` | `Alt+J` / `Alt+K` | Scroll lesson text |
| `⌘B` | `Ctrl+B` | Toggle lesson panel |
| `⌘I` | `Ctrl+I` | Open / focus AI tutor |
| `⌥E` | `Alt+E` | Explain selected text or code |
| `⌥N` | `Alt+N` | New AI chat |
| `⌥.` / `⌥,` | `Alt+.` / `Alt+,` | Next / previous saved chat |
| `Esc` | `Esc` | Close panel, back to the editor |

## Optional: AI tutor ✨

Highlight any word in a lesson or compiler error to get an explanation, or press `⌘I` to ask anything. It uses whichever coding CLI you're already signed in to on your computer — no API keys. Pick it from the menu at the top of the tutor panel.

| CLI | Install & sign in once |
|---|---|
| Claude Code | `npm install -g @anthropic-ai/claude-code && claude` |
| Codex (ChatGPT) | `npm install -g @openai/codex && codex login` |
| Antigravity | `curl -fsSL https://antigravity.google/cli/install.sh \| bash && agy` |

Everything else works without it.

## Project layout

```
server.py          # local server: serves the UI, compiles/runs code, talks to the AI CLI
index.html         # UI
app.js             # editor (Monaco), lessons, grading
style.css
chapters/*.json    # one file per section — add a JSON file to add a section
.cargo_sandbox/    # Cargo project used by the crate-based lessons
```

## Contributing lessons

Add or edit a file in `chapters/`. The page picks up changes automatically within a few seconds. Each lesson has a `task`, `expectedDisplay`, `solution`, and a `check` block (`expectedStdout`, `codeMustContain`, `variants`, …) — copy an existing lesson as a template.

> ⚠️ The server runs whatever code is submitted on your machine. It only listens on `127.0.0.1` — don't expose it to the internet.
