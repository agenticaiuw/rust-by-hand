#!/usr/bin/env python3
"""
Local interactive Rust learning server.
Serves static files, auto-discovers chapters/*.json, compiles/runs Rust code with local rustc,
and links up to the user's local Gemini CLI sign-in for on-demand Q&A.
"""

from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
import json
import os
import glob
import subprocess
import tempfile
import time
import shutil
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CHAPTERS_DIR = ROOT / "chapters"
CARGO_SANDBOX = ROOT / ".cargo_sandbox"
PORT = int(os.environ.get("PORT", "8787"))

RUSTC_BIN = shutil.which("rustc") or os.path.expanduser("~/.cargo/bin/rustc")
CARGO_BIN = shutil.which("cargo") or os.path.expanduser("~/.cargo/bin/cargo")
CARGO_LOCK = threading.Lock()


def get_rustc_version() -> str:
    try:
        res = subprocess.run(
            [RUSTC_BIN, "--version"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return res.stdout.strip() if res.returncode == 0 else "unknown"
    except Exception:
        return "not found"


# ---------------------------------------------------------------------------
# AI tutor: uses whichever coding CLI the user is already signed in to locally
# (Claude Code, Codex, or Antigravity) — no API keys needed.
# ---------------------------------------------------------------------------

AI_PROVIDERS = {
    "claude": {
        "label": "Claude Code",
        "bins": ["claude"],
        "extra": ["/opt/homebrew/bin/claude", "~/.claude/local/claude", "~/.local/bin/claude"],
        "login": "npm install -g @anthropic-ai/claude-code && claude",
    },
    "codex": {
        "label": "Codex",
        "bins": ["codex"],
        "extra": ["/opt/homebrew/bin/codex", "~/.local/bin/codex"],
        "login": "npm install -g @openai/codex && codex login",
    },
    "agy": {
        "label": "Antigravity",
        "bins": ["agy"],
        "extra": ["~/.local/bin/agy", "/opt/homebrew/bin/agy"],
        "login": "curl -fsSL https://antigravity.google/cli/install.sh | bash && agy",
    },
}


def _find_bin(provider: str):
    spec = AI_PROVIDERS[provider]
    candidates = [shutil.which(b) for b in spec["bins"]]
    candidates += [os.path.expanduser(p) for p in spec["extra"]]
    for b in spec["bins"]:
        candidates += sorted(glob.glob(os.path.expanduser(f"~/.nvm/versions/node/*/bin/{b}")), reverse=True)
    for path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def get_ai_status():
    providers = []
    for key, spec in AI_PROVIDERS.items():
        providers.append({
            "id": key,
            "label": spec["label"],
            "installed": bool(_find_bin(key)),
            "login": spec["login"],
        })
    default = next((p["id"] for p in providers if p["installed"]), None)
    return {"ready": default is not None, "default": default, "providers": providers}


def _build_prompt(payload: dict):
    question = (payload.get("question") or "").strip()
    highlighted = (payload.get("highlighted") or "").strip()
    if not question and highlighted:
        question = f'Explain "{highlighted}" simply in the context of this Rust lesson.'
    if not question:
        return None

    parts = [
        "You are a friendly, concise Rust tutor inside a hands-on beginner learning app.",
        "Answer directly in plain markdown. Do not use tools, run commands, or read or edit files.",
        "Keep answers short and practical (a few sentences or bullets, tiny code examples).",
        "Do NOT give the full exercise solution unless the student explicitly asks for it.",
    ]
    section = (payload.get("section") or "").strip()
    lesson_title = (payload.get("lessonTitle") or "").strip()
    if section or lesson_title:
        parts.append(f"\nCurrent lesson: {section} — {lesson_title}")
    lesson_text = (payload.get("lessonText") or "").strip()
    if lesson_text:
        parts.append(f"Lesson text:\n{lesson_text[:1500]}")
    if highlighted:
        parts.append(f'\nThe student highlighted: "{highlighted}"')
    code = payload.get("code") or ""
    if code.strip():
        parts.append(f"\nStudent's code:\n```rust\n{code[:4000]}\n```")
    out = (payload.get("compilerOutput") or "").strip()
    if out:
        parts.append(f"\nLatest compiler/program output:\n```\n{out[:1500]}\n```")
    history = payload.get("history") or []
    if history:
        lines = []
        for m in history[-6:]:
            role = "Student" if m.get("role") == "user" else "Tutor"
            lines.append(f"{role}: {str(m.get('text', ''))[:600]}")
        parts.append("\nRecent conversation:\n" + "\n".join(lines))
    parts.append(f"\nStudent's question:\n{question}")
    return "\n".join(parts)


def ask_ai(payload: dict):
    status = get_ai_status()
    provider = payload.get("provider") or status["default"]
    if provider not in AI_PROVIDERS:
        provider = status["default"]
    if not provider:
        return {
            "ok": False,
            "needs_install": True,
            "error": "No AI CLI found. Sign in to Claude Code, Codex, or Antigravity (see the setup box above).",
        }

    cli_bin = _find_bin(provider)
    label = AI_PROVIDERS[provider]["label"]
    if not cli_bin:
        return {"ok": False, "needs_install": True, "error": f"{label} CLI isn't installed on this machine."}

    prompt = _build_prompt(payload)
    if not prompt:
        return {"ok": False, "error": "Type a question or highlight a word first."}

    env = os.environ.copy()
    env["PATH"] = ":".join([
        os.path.dirname(cli_bin),
        os.path.expanduser("~/.local/bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        env.get("PATH", ""),
    ])

    out_file = None
    if provider == "claude":
        cmd = [cli_bin, "-p", prompt, "--output-format", "text"]
    elif provider == "codex":
        fd, out_file = tempfile.mkstemp(prefix="rbh_codex_", suffix=".txt")
        os.close(fd)
        cmd = [cli_bin, "exec", "--skip-git-repo-check", "--sandbox", "read-only",
               "--output-last-message", out_file, prompt]
    else:
        cmd = [cli_bin, "-p", prompt, "--output-format", "text", "--disable-slash-commands"]

    run_dir = tempfile.mkdtemp(prefix="rbh_ask_")
    t0 = time.perf_counter()
    try:
        proc = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True,
            timeout=120, env=env, cwd=run_dir,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": f"{label} timed out. Try a shorter question."}
    except Exception as e:
        return {"ok": False, "error": f"Couldn't run {label}: {e}"}
    finally:
        shutil.rmtree(run_dir, ignore_errors=True)

    ms = int((time.perf_counter() - t0) * 1000)
    answer = (proc.stdout or "").strip()
    if out_file:
        try:
            with open(out_file, "r", encoding="utf-8") as f:
                answer = f.read().strip() or answer
        except OSError:
            pass
        finally:
            try:
                os.remove(out_file)
            except OSError:
                pass

    if proc.returncode != 0 or not answer:
        err = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
        low = err.lower()
        needs_login = any(k in low for k in ["login", "log in", "sign in", "auth", "credential", "api key", "unauthorized"])
        msg = f"{label} needs you to sign in. Run it once in Terminal." if needs_login else (err[-800:] or f"{label} returned no answer.")
        return {"ok": False, "needs_login": needs_login, "error": msg, "ms": ms}

    return {"ok": True, "provider": provider, "answer": answer, "ms": ms}

def load_chapters():
    chapters = []
    if not CHAPTERS_DIR.exists():
        return chapters
    for path in sorted(glob.glob(str(CHAPTERS_DIR / "*.json"))):
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
                data["_file"] = os.path.basename(path)
                chapters.append(data)
        except Exception as e:
            print(f"[warn] Skipping invalid chapter file {path}: {e}")
    chapters.sort(key=lambda c: c.get("number", 999))
    return chapters


def _sanitize_rel_path(name: str):
    """Ensure submitted file paths stay strictly inside the sandbox directory."""
    if not name or "\\" in name or name.startswith("/"):
        return None
    parts = [p for p in Path(name).parts if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        return None
    return Path(*parts)


def compile_and_run_rust(code: str = "", files: dict = None, mode: str = "rustc"):
    # Normalize input into a dict of {rel_path: content}
    file_map = {}
    if isinstance(files, dict) and files:
        for fname, content in files.items():
            rel = _sanitize_rel_path(str(fname))
            if rel is not None and isinstance(content, str):
                file_map[str(rel)] = content
    elif code is not None:
        file_map["main.rs"] = code

    if not file_map or not any(v.strip() for k, v in file_map.items() if k.endswith(".rs")):
        return {
            "ok": False,
            "stage": "validate",
            "compile_stderr": "Editor is empty. Type some Rust code first!",
            "stdout": "",
            "stderr": "",
            "exit_code": None,
            "compile_ms": 0,
            "run_ms": 0,
        }

    mode = mode if mode in ("rustc", "test", "cargo") else "rustc"

    # Real Cargo mode (uses pre-warmed .cargo_sandbox with serde, serde_json, thiserror, tokio)
    if mode == "cargo":
        if not (CARGO_SANDBOX / "Cargo.toml").exists():
            return {
                "ok": False,
                "stage": "compile",
                "compile_stderr": "Cargo sandbox is not initialized at .cargo_sandbox/Cargo.toml.",
                "stdout": "",
                "stderr": "",
                "exit_code": None,
                "compile_ms": 0,
                "run_ms": 0,
            }

        with CARGO_LOCK:
            src_dir = CARGO_SANDBOX / "src"
            if src_dir.exists():
                shutil.rmtree(src_dir)
            src_dir.mkdir(parents=True, exist_ok=True)

            for rel_str, content in file_map.items():
                if rel_str == "Cargo.toml":
                    continue
                if rel_str.startswith("src/"):
                    dest = CARGO_SANDBOX / rel_str
                else:
                    dest = src_dir / rel_str
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(content, encoding="utf-8")

            env = os.environ.copy()
            env["PATH"] = f"{os.path.expanduser('~/.cargo/bin')}:{env.get('PATH', '')}"

            t0 = time.perf_counter()
            try:
                comp = subprocess.run(
                    [CARGO_BIN, "build", "--quiet", "--color", "never"],
                    capture_output=True,
                    text=True,
                    timeout=180,
                    cwd=str(CARGO_SANDBOX),
                    env=env,
                )
            except subprocess.TimeoutExpired:
                return {
                    "ok": False,
                    "stage": "compile",
                    "compile_stderr": "Cargo compilation timed out after 30 seconds.",
                    "stdout": "",
                    "stderr": "",
                    "exit_code": None,
                    "compile_ms": 30000,
                    "run_ms": 0,
                }

            compile_ms = int((time.perf_counter() - t0) * 1000)
            clean_comp_err = comp.stderr.replace(str(CARGO_SANDBOX) + "/", "")

            if comp.returncode != 0:
                return {
                    "ok": False,
                    "stage": "compile",
                    "compile_stderr": clean_comp_err,
                    "stdout": "",
                    "stderr": "",
                    "exit_code": comp.returncode,
                    "compile_ms": compile_ms,
                    "run_ms": 0,
                }

            bin_path = CARGO_SANDBOX / "target" / "debug" / "rust_by_hand_sandbox"
            t1 = time.perf_counter()
            try:
                run = subprocess.run(
                    [str(bin_path)],
                    capture_output=True,
                    text=True,
                    timeout=6,
                    cwd=str(CARGO_SANDBOX),
                )
            except subprocess.TimeoutExpired:
                return {
                    "ok": False,
                    "stage": "run",
                    "compile_stderr": clean_comp_err,
                    "stdout": "",
                    "stderr": "Program timed out after 6 seconds.",
                    "exit_code": -1,
                    "compile_ms": compile_ms,
                    "run_ms": 6000,
                }

            run_ms = int((time.perf_counter() - t1) * 1000)
            return {
                "ok": run.returncode == 0,
                "stage": "run",
                "compile_stderr": clean_comp_err,
                "stdout": run.stdout,
                "stderr": run.stderr,
                "exit_code": run.returncode,
                "compile_ms": compile_ms,
                "run_ms": run_ms,
            }

    # Direct rustc / rustc --test mode (supports both single-file and multi-file `mod`)
    with tempfile.TemporaryDirectory(prefix="learn_rust_") as tmpdir:
        tmp = Path(tmpdir)
        for rel_str, content in file_map.items():
            if rel_str == "Cargo.toml":
                continue
            dest = tmp / rel_str
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(content, encoding="utf-8")

        if (tmp / "src" / "main.rs").exists():
            entry = tmp / "src" / "main.rs"
        elif (tmp / "main.rs").exists():
            entry = tmp / "main.rs"
        else:
            rs_files = sorted(tmp.rglob("*.rs"))
            entry = rs_files[0]

        bin_path = tmp / "main_bin"
        cmd = [RUSTC_BIN, "--edition", "2021", "--color", "never"]
        if mode == "test":
            cmd.append("--test")
        cmd.extend([str(entry), "-o", str(bin_path)])

        t0 = time.perf_counter()
        try:
            comp = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=15,
                cwd=tmpdir,
            )
        except subprocess.TimeoutExpired:
            return {
                "ok": False,
                "stage": "compile",
                "compile_stderr": "Compilation timed out after 15 seconds.",
                "stdout": "",
                "stderr": "",
                "exit_code": None,
                "compile_ms": 15000,
                "run_ms": 0,
            }
        except FileNotFoundError:
            return {
                "ok": False,
                "stage": "compile",
                "compile_stderr": f"Could not find rustc at {RUSTC_BIN}.",
                "stdout": "",
                "stderr": "",
                "exit_code": None,
                "compile_ms": 0,
                "run_ms": 0,
            }

        compile_ms = int((time.perf_counter() - t0) * 1000)
        clean_comp_err = comp.stderr.replace(str(tmp) + "/", "")

        if comp.returncode != 0:
            return {
                "ok": False,
                "stage": "compile",
                "compile_stderr": clean_comp_err,
                "stdout": "",
                "stderr": "",
                "exit_code": comp.returncode,
                "compile_ms": compile_ms,
                "run_ms": 0,
            }

        t1 = time.perf_counter()
        run_cmd = [str(bin_path), "--color", "never"] if mode == "test" else [str(bin_path)]
        try:
            run = subprocess.run(
                run_cmd,
                capture_output=True,
                text=True,
                timeout=5,
                cwd=tmpdir,
            )
        except subprocess.TimeoutExpired:
            return {
                "ok": False,
                "stage": "run",
                "compile_stderr": clean_comp_err,
                "stdout": "",
                "stderr": "Program timed out after 5 seconds (check for an infinite loop!).",
                "exit_code": -1,
                "compile_ms": compile_ms,
                "run_ms": 5000,
            }

        run_ms = int((time.perf_counter() - t1) * 1000)
        return {
            "ok": run.returncode == 0,
            "stage": "run",
            "compile_stderr": clean_comp_err,
            "stdout": run.stdout,
            "stderr": run.stderr,
            "exit_code": run.returncode,
            "compile_ms": compile_ms,
            "run_ms": run_ms,
        }


class RustTutorHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _send_json(self, data, status=200):
        payload = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _read_json_body(self, max_bytes=300_000):
        length = int(self.headers.get("Content-Length", "0"))
        if length > max_bytes:
            self._send_json({"ok": False, "error": "Request body too large."}, status=413)
            return None
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json({"ok": False, "error": "Invalid JSON body."}, status=400)
            return None

    def do_GET(self):
        if self.path == "/api/chapters" or self.path.startswith("/api/chapters?"):
            self._send_json(
                {
                    "rustc": get_rustc_version(),
                    "chapters": load_chapters(),
                }
            )
            return
        if self.path == "/api/health":
            self._send_json({"ok": True, "rustc": get_rustc_version(), "ai": get_ai_status()})
            return
        if self.path in ("/api/ai/status", "/api/gemini/status"):
            self._send_json(get_ai_status())
            return
        super().do_GET()

    def do_POST(self):
        if self.path == "/api/run":
            body = self._read_json_body(300_000)
            if body is None:
                return
            result = compile_and_run_rust(
                code=body.get("code", ""),
                files=body.get("files"),
                mode=body.get("mode", "rustc"),
            )
            self._send_json(result)
            return
        if self.path == "/api/ask":
            body = self._read_json_body(300_000)
            if body is None:
                return
            result = ask_ai(body)
            self._send_json(result)
            return
        self.send_error(404, "Not found")

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), RustTutorHandler)
    print(f"Rust by Hand running at http://127.0.0.1:{PORT}")
    print(f"Using compiler: {get_rustc_version()} ({RUSTC_BIN})")
    print("AI tutor CLIs: " + ", ".join(f"{p['label']}={'yes' if p['installed'] else 'no'}" for p in get_ai_status()["providers"]))

    def _warm_cargo():
        # Pre-fetch and build crates (serde, tokio, ...) so Cargo lessons run fast.
        if not (CARGO_SANDBOX / "Cargo.toml").exists():
            return
        with CARGO_LOCK:
            try:
                subprocess.run(
                    [CARGO_BIN, "build", "--quiet"],
                    cwd=str(CARGO_SANDBOX),
                    capture_output=True,
                    timeout=600,
                )
                print("Cargo crates ready.")
            except Exception as e:
                print(f"[warn] Cargo warm-up skipped: {e}")

    threading.Thread(target=_warm_cargo, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
