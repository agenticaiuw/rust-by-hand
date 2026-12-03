(() => {
  // Storage keys are unchanged so existing progress and code are preserved.
  const K_CODE = "rust_by_hand_code_v1";
  const K_DONE = "rust_by_hand_done_v1";
  const K_POS = "rust_by_hand_pos_v1";
  const MONACO_VS = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs";

  const $ = (id) => document.getElementById(id);
  const load = (k, f) => {
    try {
      const raw = localStorage.getItem(k);
      return raw ? JSON.parse(raw) : f;
    } catch {
      return f;
    }
  };
  const save = (k, v) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  };

  const state = {
    chapters: [],
    ch: 0,
    li: 0,
    scratch: false,
    activeFile: "main.rs",
    running: false,
    lastOutput: "",
    lastStderr: "",
    hintStep: 0,
    saved: load(K_CODE, {}),
    done: load(K_DONE, {}),
    gem: { open: false, asking: false, pending: "", sessions: [], current: null },
  };

  const el = {
    brand: $("brand"),
    select: $("chapter-select"),
    progressText: $("progress-text"),
    progressFill: $("progress-fill"),
    gemBtn: $("ask-gemini-btn"),
    pills: $("lesson-pills"),
    content: $("lesson-content"),
    prev: $("prev-btn"),
    next: $("next-btn"),
    workspace: $("workspace"),
    split: $("split-handle"),
    toggle: $("toggle-lesson-btn"),
    tabs: $("file-tabs"),
    reset: $("reset-btn"),
    run: $("run-btn"),
    editor: $("code-editor"),
    monacoBox: $("monaco-container"),
    banner: $("check-banner"),
    out: $("console-output"),
    toast: $("toast"),
    pop: $("selection-popover"),
    drawer: $("gemini-drawer"),
    setup: $("gemini-setup"),
    provider: $("ai-provider"),
    chatSelect: $("chat-session"),
    msgs: $("gemini-messages"),
    form: $("gemini-form"),
    input: $("gemini-input"),
    close: $("gemini-close-btn"),
  };

  let monaco = null;
  let suppress = false;

  // ---------- Utils ----------
  const esc = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const inline = (t) =>
    esc(t)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");

  function md(text) {
    const parts = String(text || "").split(/```\w*\n?([\s\S]*?)```/g);
    let html = "";
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        html += `<pre>${esc(part.trimEnd())}</pre>`;
      } else if (part.trim()) {
        html += part
          .trim()
          .split(/\n{2,}/)
          .map((p) => `<p>${inline(p).replace(/\n/g, "<br>")}</p>`)
          .join("");
      }
    });
    return html || `<p>${esc(text)}</p>`;
  }

  const norm = (s) => (s || "").replace(/\r\n/g, "\n").trim();

  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.remove("hidden");
    clearTimeout(toast.t);
    toast.t = setTimeout(() => el.toast.classList.add("hidden"), 3000);
  }

  function diag(text) {
    return text
      .split("\n")
      .map((line) => {
        const e = esc(line);
        if (/^error(\[E\d+\])?:/.test(line)) return `<span class="diag-err">${e}</span>`;
        if (/^warning(\[.*\])?:/.test(line)) return `<span class="diag-warn">${e}</span>`;
        if (/^\s*help:/.test(line)) return `<span class="diag-help">${e}</span>`;
        if (/^\s*note:/.test(line)) return `<span class="diag-note">${e}</span>`;
        return e;
      })
      .join("\n");
  }

  // ---------- Model ----------
  const chapter = () => state.chapters[state.ch] || null;
  const lesson = () => (chapter() && chapter().lessons ? chapter().lessons[state.li] : null) || null;
  const mode = () => (!state.scratch && lesson() && lesson().mode) || "rustc";
  const multi = () => !state.scratch && !!lesson() && Array.isArray(lesson().files) && lesson().files.length > 0;

  function files() {
    if (state.scratch) {
      return [{ name: "main.rs", starterCode: 'fn main() {\n    println!("Hello, Rust!");\n}\n' }];
    }
    const l = lesson();
    if (!l) return [{ name: "main.rs", starterCode: "" }];
    if (multi()) return l.files;
    return [{ name: "main.rs", starterCode: l.starterCode || "" }];
  }

  function keyFor(name) {
    if (state.scratch) return "__scratchpad__";
    const l = lesson();
    if (!l) return "__unknown__";
    return multi() ? `${l.id}::${name}` : l.id;
  }

  function fileText(f) {
    if (f.readOnly) return f.starterCode || "";
    const saved = state.saved[keyFor(f.name)];
    return saved !== undefined ? saved : f.starterCode || "";
  }

  function filesMap() {
    const m = {};
    for (const f of files()) m[f.name] = f.name === state.activeFile ? getCode() : fileText(f);
    return m;
  }

  // ---------- Editor ----------
  const getCode = () => (monaco ? monaco.getValue() : el.editor.value);

  function setCode(v) {
    el.editor.value = v;
    if (monaco && monaco.getValue() !== v) {
      suppress = true;
      monaco.setValue(v);
      suppress = false;
    }
  }

  function persistActive() {
    const f = files().find((x) => x.name === state.activeFile);
    if (f && !f.readOnly) {
      state.saved[keyFor(f.name)] = getCode();
      save(K_CODE, state.saved);
    }
  }

  function loadActive() {
    const fs = files();
    const f = fs.find((x) => x.name === state.activeFile) || fs[0];
    state.activeFile = f.name;
    setCode(fileText(f));
    el.editor.readOnly = !!f.readOnly;
    if (monaco && window.monaco) {
      monaco.updateOptions({ readOnly: !!f.readOnly });
      window.monaco.editor.setModelLanguage(monaco.getModel(), f.name.endsWith(".toml") ? "ini" : "rust");
    }
    setMarkers(state.lastStderr);
  }

  function renderTabs() {
    const fs = files();
    if (!fs.some((f) => f.name === state.activeFile)) state.activeFile = fs[0].name;
    el.tabs.innerHTML = fs
      .map(
        (f) =>
          `<button class="tab${f.name === state.activeFile ? " active" : ""}${f.readOnly ? " ro" : ""}" data-file="${esc(f.name)}" title="${esc(f.name)}">${esc(f.name.replace(/^src\//, ""))}</button>`
      )
      .join("");
    if (!state.running) el.run.textContent = mode() === "test" ? "▶ Test" : "▶ Run";
  }

  el.tabs.addEventListener("click", (e) => {
    const b = e.target.closest(".tab");
    if (!b || b.dataset.file === state.activeFile) return;
    persistActive();
    state.activeFile = b.dataset.file;
    renderTabs();
    loadActive();
  });

  function setMarkers(stderr) {
    state.lastStderr = stderr || "";
    if (!monaco || !window.monaco) return;
    const model = monaco.getModel();
    const markers = [];
    const re = /^(error(?:\[E\d+\])?|warning(?:\[[^\]]+\])?):\s*(.+)\n\s*-->\s*([^\s:]+):(\d+):(\d+)/gm;
    let m;
    while (stderr && (m = re.exec(stderr)) !== null) {
      const file = m[3];
      const active = state.activeFile;
      if (file !== active && !file.endsWith("/" + active) && !active.endsWith("/" + file)) continue;
      const line = Math.max(1, Math.min(Number(m[4]), model.getLineCount()));
      const maxCol = model.getLineMaxColumn(line);
      markers.push({
        severity: m[1].startsWith("error") ? window.monaco.MarkerSeverity.Error : window.monaco.MarkerSeverity.Warning,
        message: `${m[1]}: ${m[2].trim()}`,
        startLineNumber: line,
        startColumn: Math.min(Math.max(1, Number(m[5])), maxCol),
        endLineNumber: line,
        endColumn: maxCol,
      });
    }
    window.monaco.editor.setModelMarkers(model, "rustc", markers);
  }

  function initMonaco() {
    if (typeof window.require !== "function") return;
    window.MonacoEnvironment = {
      getWorkerUrl: () =>
        `data:text/javascript;charset=utf-8,${encodeURIComponent(
          `self.MonacoEnvironment={baseUrl:'${MONACO_VS}/'};importScripts('${MONACO_VS}/base/worker/workerMain.js');`
        )}`,
    };
    window.require.config({ paths: { vs: MONACO_VS } });
    window.require(["vs/editor/editor.main"], () => {
      window.monaco.editor.defineTheme("rbh", {
        base: "vs-dark",
        inherit: true,
        rules: [],
        colors: {
          "editor.background": "#0b0d12",
          "editorLineNumber.foreground": "#3a4152",
          "editorLineNumber.activeForeground": "#8a92a6",
          "editor.lineHighlightBackground": "#12151c",
          "editorCursor.foreground": "#f97316",
          "editor.selectionBackground": "#2a3554",
        },
      });

      el.editor.classList.add("hidden");
      el.monacoBox.classList.remove("hidden");

      monaco = window.monaco.editor.create(el.monacoBox, {
        value: el.editor.value,
        language: "rust",
        theme: "rbh",
        automaticLayout: true,
        fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace',
        fontSize: 14.5,
        lineHeight: 23,
        tabSize: 4,
        insertSpaces: true,
        detectIndentation: false,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        wordWrap: "on",
        wrappingIndent: "indent",
        glyphMargin: false,
        folding: false,
        lineNumbersMinChars: 3,
        lineDecorationsWidth: 8,
        padding: { top: 14, bottom: 14 },
        autoClosingBrackets: "always",
        autoClosingQuotes: "always",
        autoIndent: "full",
        bracketPairColorization: { enabled: true },
        quickSuggestions: false,
        suggestOnTriggerCharacters: false,
        wordBasedSuggestions: "off",
        renderLineHighlight: "line",
        overviewRulerLanes: 0,
        hideCursorInOverviewRuler: true,
        scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
      });

      monaco.onDidChangeModelContent(() => {
        if (suppress) return;
        el.editor.value = monaco.getValue();
        persistActive();
      });
      loadActive();
    });
  }

  el.editor.addEventListener("input", persistActive);
  el.editor.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const s = el.editor.selectionStart;
    el.editor.setRangeText("    ", s, el.editor.selectionEnd, "end");
    persistActive();
  });

  // ---------- Requirements ----------
  function reqItems(l) {
    const c = l && l.check;
    if (!c) return [];
    const match = (rule, txt) =>
      rule.regex ? new RegExp(rule.pattern, rule.flags || "").test(txt) : txt.includes(rule.pattern);
    const label = (rule, fallback) => (rule.message || fallback).replace(/\.$/, "");
    const items = [{ show: false, test: (_, r) => !!(r && r.ok), fail: "Fix the error first." }];

    if (c.expectedStdout !== undefined) {
      const exp = norm(c.expectedStdout);
      items.push({
        show: !!exp,
        label: "Prints exactly the expected output",
        test: (_, r) => r.ok && norm(r.stdout) === exp,
        fail: (r) => (exp ? `Output doesn't match yet. You printed:\n${norm(r.stdout) || "(nothing)"}` : "Program should print nothing."),
      });
    }
    for (const piece of c.expectedStdoutContains || []) {
      items.push({ show: false, test: (_, r) => r.ok && (r.stdout || "").includes(piece), fail: `Output should include “${piece}”.` });
    }
    if (c.minOutputLines) {
      items.push({
        show: true,
        label: `Print at least ${c.minOutputLines} lines`,
        test: (_, r) => r.ok && norm(r.stdout).split("\n").filter((x) => x.trim()).length >= c.minOutputLines,
        fail: `Print at least ${c.minOutputLines} lines.`,
      });
    }
    for (const rule of c.codeMustContain || []) {
      items.push({ show: true, label: label(rule, `Use \`${rule.pattern}\``), test: (code) => match(rule, code), fail: label(rule, `Use ${rule.pattern}`) });
    }
    for (const rule of c.codeMustNotContain || []) {
      items.push({ show: true, label: label(rule, `Don't use \`${rule.pattern}\``), test: (code) => !match(rule, code), fail: label(rule, `Don't use ${rule.pattern}`) });
    }
    for (const [fname, rules] of Object.entries(c.fileMustContain || {})) {
      for (const rule of rules) {
        items.push({
          show: true,
          label: label(rule, `\`${fname}\` uses \`${rule.pattern}\``),
          test: (_, __, fm) => match(rule, (fm && fm[fname]) || ""),
          fail: label(rule, `${fname} should use ${rule.pattern}`),
        });
      }
    }
    (c.variants || []).forEach((v, k) => {
      items.push({
        show: true,
        label: v.label,
        test: (_, __, ___, vr) => !!(vr && vr[k] && vr[k].ok),
        fail: (_, vr) => (vr && vr[k] && vr[k].reason) || v.label.replace(/`/g, ""),
      });
    });
    return items;
  }

  // Re-run the program with a different input value to verify every branch, not just one.
  async function runVariant(v, code) {
    const re = new RegExp(v.find);
    if (!re.test(code)) {
      return { ok: false, reason: v.missing || "Keep the starting variable as described so other values can be tested." };
    }
    const modified = code.replace(re, (_m, prefix) => prefix + v.value);
    try {
      const resp = await fetch("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: modified, mode: mode() }),
      });
      const r = await resp.json();
      const plain = v.label.replace(/`/g, "");
      if (!r.ok) return { ok: false, reason: `${plain}: your program failed to run.` };
      const got = norm(r.stdout);
      return got === norm(v.expectedStdout)
        ? { ok: true }
        : { ok: false, reason: `${plain} — but it printed:\n${got || "(nothing)"}` };
    } catch {
      return { ok: false, reason: "Can't reach the local server." };
    }
  }

  function evaluate(l, code, r, fm, vr) {
    const items = reqItems(l);
    const results = items.map((it) => it.test(code, r, fm, vr));
    document.querySelectorAll("#req-list li").forEach((li) => {
      li.className = results[Number(li.dataset.i)] ? "ok" : "bad";
    });
    const idx = results.findIndex((x) => !x);
    if (idx === -1) return { passed: true, reason: (l.check && l.check.successMessage) || "Passed" };
    const f = items[idx].fail;
    return { passed: false, reason: typeof f === "function" ? f(r, vr) : f };
  }

  // ---------- Rendering ----------
  function renderSelect() {
    el.select.innerHTML =
      state.chapters
        .map((c, i) => {
          const complete = c.lessons.every((l) => state.done[l.id]);
          return `<option value="${i}">${complete ? "✓ " : ""}${c.number}. ${esc(c.title)}</option>`;
        })
        .join("") + `<option value="scratch">Scratchpad</option>`;
    el.select.value = state.scratch ? "scratch" : String(state.ch);
  }

  function renderPills() {
    if (state.scratch) {
      el.pills.innerHTML = "";
      el.prev.disabled = el.next.disabled = true;
      return;
    }
    const c = chapter();
    if (!c) return;
    el.pills.innerHTML = c.lessons
      .map(
        (l, i) =>
          `<button class="pill${i === state.li ? " active" : ""}${state.done[l.id] ? " done" : ""}" data-i="${i}" title="${esc(l.title)}">${i + 1}</button>`
      )
      .join("");
    el.prev.disabled = state.li === 0 && state.ch === 0;
    el.next.disabled = state.li === c.lessons.length - 1 && state.ch === state.chapters.length - 1;
  }

  function renderLesson() {
    state.hintStep = 0;
    if (state.scratch) {
      el.content.innerHTML = `<h1>Scratchpad</h1><p class="muted">Write any Rust. ⌘↵ runs it.</p>`;
      return;
    }
    const l = lesson();
    if (!l) {
      el.content.innerHTML = "";
      return;
    }
    const body =
      (l.explanation || []).map((p) => `<p>${inline(p)}</p>`).join("") +
      (l.bullets && l.bullets.length ? `<ul>${l.bullets.map((b) => `<li>${inline(b)}</li>`).join("")}</ul>` : "");
    const reqs = reqItems(l)
      .map((it, i) => ({ ...it, i }))
      .filter((it) => it.show);
    const hasHelp = l.hint || l.solution;

    el.content.innerHTML = `
      <div class="kicker">${esc(l.shortId || "")}</div>
      <h1>${esc(l.title)}</h1>
      ${body}
      ${l.syntaxExample ? `<pre class="snippet">${esc(l.syntaxExample)}</pre>` : ""}
      <div class="task">
        <p>${inline(l.task || "")}</p>
        ${l.expectedDisplay ? `<pre class="expected">${esc(l.expectedDisplay)}</pre>` : ""}
        ${reqs.length ? `<ul id="req-list" class="reqs">${reqs.map((r) => `<li data-i="${r.i}">${inline(r.label)}</li>`).join("")}</ul>` : ""}
      </div>
      ${hasHelp ? `<button id="help-btn" class="link-btn">${l.hint ? "Hint" : "Show solution"}</button><div id="help-box" class="help-box hidden"></div>` : ""}
    `;
    const helpBtn = $("help-btn");
    if (helpBtn) helpBtn.addEventListener("click", showHelp);
  }

  function showHelp() {
    const l = lesson();
    const btn = $("help-btn");
    const box = $("help-box");
    box.classList.remove("hidden");
    if (state.hintStep === 0 && l.hint) {
      box.innerHTML = `<p>${inline(l.hint)}</p>`;
      state.hintStep = 1;
      if (l.solution) btn.textContent = "Show solution";
      else btn.remove();
      return;
    }
    const sol =
      typeof l.solution === "object"
        ? Object.entries(l.solution)
            .map(([f, c]) => `<div class="sol-file">${esc(f)}</div><pre>${esc(c)}</pre>`)
            .join("")
        : `<pre>${esc(l.solution || "")}</pre>`;
    box.innerHTML += sol;
    btn.remove();
  }

  function updateProgress() {
    let total = 0;
    let done = 0;
    for (const c of state.chapters) {
      for (const l of c.lessons) {
        total++;
        if (state.done[l.id]) done++;
      }
    }
    el.progressText.textContent = `${done}/${total}`;
    el.progressFill.style.width = total ? `${(done / total) * 100}%` : "0";
  }

  function resetConsole() {
    el.banner.className = "banner hidden";
    el.out.innerHTML = `<span class="muted">⌘↵ to run</span>`;
    el.out.title = "";
    state.lastOutput = "";
  }

  function renderAll() {
    renderSelect();
    renderPills();
    renderLesson();
    state.activeFile = files()[0].name;
    state.lastStderr = "";
    renderTabs();
    loadActive();
    updateProgress();
    resetConsole();
  }

  function setBanner(kind, text, withNext = false) {
    if (!kind) {
      el.banner.className = "banner hidden";
      return;
    }
    el.banner.className = `banner ${kind}`;
    const showNext = withNext && !el.next.disabled;
    el.banner.innerHTML = `<span>${kind === "pass" ? "✓" : "✗"} ${esc(text)}</span>${showNext ? '<button id="banner-next" class="link-btn">Next →</button>' : ""}`;
    const nb = $("banner-next");
    if (nb) nb.addEventListener("click", goNext);
  }

  // ---------- Navigation ----------
  function go(ch, li) {
    persistActive();
    state.scratch = false;
    state.ch = ch;
    state.li = li;
    save(K_POS, { chapterNumber: chapter() && chapter().number, lessonId: lesson() && lesson().id });
    renderAll();
    el.content.scrollTop = 0;
  }

  function goNext() {
    const c = chapter();
    if (!c) return;
    if (state.li < c.lessons.length - 1) go(state.ch, state.li + 1);
    else if (state.ch < state.chapters.length - 1) go(state.ch + 1, 0);
  }

  function goPrev() {
    if (state.li > 0) go(state.ch, state.li - 1);
    else if (state.ch > 0) go(state.ch - 1, state.chapters[state.ch - 1].lessons.length - 1);
  }

  function goSection(delta) {
    const target = Math.min(Math.max(state.ch + delta, 0), state.chapters.length - 1);
    if (target !== state.ch || state.scratch) go(target, 0);
    const c = chapter();
    if (c) toast(`${c.number}. ${c.title}`);
  }

  el.prev.addEventListener("click", goPrev);
  el.next.addEventListener("click", goNext);
  el.pills.addEventListener("click", (e) => {
    const b = e.target.closest(".pill");
    if (b) go(state.ch, Number(b.dataset.i));
  });

  el.select.addEventListener("change", () => {
    if (el.select.value === "scratch") {
      persistActive();
      state.scratch = true;
      renderAll();
    } else {
      go(Number(el.select.value), 0);
    }
    el.select.blur();
  });

  el.reset.addEventListener("click", () => {
    for (const f of files()) delete state.saved[keyFor(f.name)];
    save(K_CODE, state.saved);
    state.lastStderr = "";
    loadActive();
    resetConsole();
    toast("Reset to starter code");
  });

  // ---------- Run ----------
  async function run() {
    if (state.running) return;
    state.running = true;
    el.run.disabled = true;
    el.run.textContent = "Running…";
    persistActive();

    const fm = filesMap();
    const combined = Object.entries(fm)
      .filter(([n]) => n.endsWith(".rs"))
      .map(([, t]) => t)
      .join("\n\n");
    const payload = multi() ? { files: fm, mode: mode() } : { code: getCode(), mode: mode() };

    try {
      const resp = await fetch("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const r = await resp.json();
      state.lastOutput = [r.compile_stderr, r.stdout, r.stderr].filter(Boolean).join("\n").trim();
      setMarkers(r.compile_stderr || "");
      el.out.title = `compile ${r.compile_ms}ms · run ${r.run_ms}ms`;

      const compileFail = r.stage === "compile" || r.stage === "validate";
      let html;
      if (compileFail) {
        html = `<pre class="diag">${diag(r.compile_stderr || "Compilation failed.")}</pre>`;
      } else {
        html = `<pre>${r.stdout ? esc(r.stdout) : '<span class="muted">(no output)</span>'}</pre>`;
        if (r.stderr) html += `<pre class="diag">${diag(r.stderr)}</pre>`;
        if (r.compile_stderr && r.compile_stderr.trim()) html += `<pre class="diag dim">${diag(r.compile_stderr)}</pre>`;
      }
      el.out.innerHTML = html;

      const compileLabel = r.stage === "validate" ? "Editor is empty" : "Compile error";
      if (state.scratch) {
        setBanner(compileFail ? "fail" : null, compileLabel);
        return;
      }
      const l = lesson();
      let vr = [];
      const variants = (l && l.check && l.check.variants) || [];
      if (!compileFail && r.ok && variants.length && !multi()) {
        vr = await Promise.all(variants.map((v) => runVariant(v, payload.code)));
      }
      const v = evaluate(l, combined, r, fm, vr);
      if (v.passed) {
        setBanner("pass", v.reason, true);
        if (!state.done[l.id]) {
          state.done[l.id] = true;
          save(K_DONE, state.done);
          renderSelect();
          renderPills();
          updateProgress();
        }
      } else {
        setBanner("fail", compileFail ? compileLabel : v.reason);
      }
    } catch {
      setBanner("fail", "Can't reach the local server. Is server.py running?");
    } finally {
      state.running = false;
      el.run.disabled = false;
      renderTabs();
    }
  }

  el.run.addEventListener("click", run);

  // ---------- Layout ----------
  const relayout = () => setTimeout(() => monaco && monaco.layout(), 30);

  function toggleLesson() {
    const collapsed = el.workspace.classList.toggle("collapsed");
    el.toggle.classList.toggle("active", collapsed);
    relayout();
  }

  el.toggle.addEventListener("click", toggleLesson);

  let dragging = false;
  el.split.addEventListener("mousedown", (e) => {
    e.preventDefault();
    dragging = true;
    el.split.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const w = Math.min(Math.max(e.clientX, 240), Math.max(320, window.innerWidth - 360));
    el.workspace.style.setProperty("--left-width", `${w}px`);
    if (monaco) monaco.layout();
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    el.split.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });

  // Vertical drag: resize the output/compile-error panel
  const consoleHandle = $("console-handle");
  const consolePane = $("console-pane");
  const K_CONSOLE_H = "rust_by_hand_console_h";
  const savedH = load(K_CONSOLE_H, null);
  if (savedH) consolePane.style.height = `${savedH}px`;
  let draggingConsole = false;

  consoleHandle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    draggingConsole = true;
    consoleHandle.classList.add("dragging");
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  });
  consoleHandle.addEventListener("dblclick", () => {
    consolePane.style.height = "";
    save(K_CONSOLE_H, null);
    relayout();
  });
  window.addEventListener("mousemove", (e) => {
    if (!draggingConsole) return;
    const paneRect = consolePane.parentElement.getBoundingClientRect();
    const h = Math.min(Math.max(paneRect.bottom - e.clientY, 60), paneRect.height - 120);
    consolePane.style.height = `${h}px`;
    if (monaco) monaco.layout();
  });
  window.addEventListener("mouseup", () => {
    if (!draggingConsole) return;
    draggingConsole = false;
    consoleHandle.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    save(K_CONSOLE_H, parseInt(consolePane.style.height, 10) || null);
  });

  // ---------- AI tutor (Claude Code / Codex / Antigravity) ----------
  const K_AI = "rust_by_hand_ai_provider";
  let aiStatus = null;

  function renderProviders() {
    const provs = (aiStatus && aiStatus.providers) || [];
    const installed = provs.filter((p) => p.installed);
    let chosen = load(K_AI, null);
    if (!installed.some((p) => p.id === chosen)) chosen = aiStatus && aiStatus.default;
    el.provider.innerHTML = installed.length
      ? installed.map((p) => `<option value="${p.id}">✨ ${esc(p.label)}</option>`).join("")
      : `<option value="">✨ AI tutor</option>`;
    if (chosen) el.provider.value = chosen;

    if (installed.length) {
      el.setup.classList.add("hidden");
    } else {
      el.setup.innerHTML =
        "Sign in to any one of these once in Terminal:" +
        provs.map((p) => `<div class="sol-file">${esc(p.label)}</div><pre>${esc(p.login)}</pre>`).join("");
      el.setup.classList.remove("hidden");
    }
  }

  async function checkGem() {
    try {
      aiStatus = await (await fetch("/api/ai/status")).json();
      renderProviders();
    } catch {}
  }

  el.provider.addEventListener("change", () => save(K_AI, el.provider.value));

  function openGem() {
    state.gem.open = true;
    el.drawer.classList.remove("hidden");
    el.gemBtn.classList.add("active");
    checkGem();
    el.input.focus();
  }

  function closeGem() {
    state.gem.open = false;
    el.drawer.classList.add("hidden");
    el.gemBtn.classList.remove("active");
  }

  const toggleGem = () => (state.gem.open ? closeGem() : openGem());

  // ---------- Saved chat sessions (localStorage) ----------
  const K_CHATS = "rust_by_hand_chats_v1";
  const MAX_CHATS = 50;
  state.gem.sessions = load(K_CHATS, []);
  state.gem.current = state.gem.sessions.length ? state.gem.sessions[0].id : null;

  const currentSession = () => state.gem.sessions.find((s) => s.id === state.gem.current) || null;
  const saveSessions = () => save(K_CHATS, state.gem.sessions.slice(0, MAX_CHATS));

  function renderSessionSelect() {
    el.chatSelect.innerHTML =
      `<option value="">＋ New chat</option>` +
      state.gem.sessions
        .map((s) => `<option value="${s.id}">${esc(s.lesson ? `${s.lesson} · ` : "")}${esc(s.title)}</option>`)
        .join("");
    el.chatSelect.value = state.gem.current || "";
  }

  function renderSessionMessages() {
    el.msgs.innerHTML = "";
    const s = currentSession();
    if (!s || !s.messages.length) {
      el.msgs.innerHTML = `<div class="empty">Ask anything, or highlight text in the lesson.</div>`;
      return;
    }
    for (const m of s.messages) addMsg(m.role, m.text, { quote: m.quote, error: m.error });
  }

  function pushMessage(msg) {
    let s = currentSession();
    if (!s) {
      const l = lesson();
      s = {
        id: `c${Date.now().toString(36)}`,
        title: msg.text.replace(/\s+/g, " ").slice(0, 48),
        lesson: state.scratch || !l ? "Scratchpad" : l.shortId,
        messages: [],
      };
      state.gem.sessions.unshift(s);
      state.gem.current = s.id;
    }
    s.messages.push(msg);
    s.updated = Date.now();
    // Most recently used session first
    state.gem.sessions = [s, ...state.gem.sessions.filter((x) => x.id !== s.id)];
    saveSessions();
    renderSessionSelect();
  }

  el.chatSelect.addEventListener("change", () => {
    state.gem.current = el.chatSelect.value || null;
    renderSessionMessages();
    el.chatSelect.blur();
    el.input.focus();
  });

  function addMsg(role, text, { quote = "", error = false, thinking = false } = {}) {
    const empty = el.msgs.querySelector(".empty");
    if (empty) empty.remove();
    const div = document.createElement("div");
    div.className = `msg msg-${role}${error ? " msg-error" : ""}${thinking ? " msg-thinking" : ""}`;
    div.innerHTML =
      (quote ? `<div class="msg-quote">${esc(quote)}</div>` : "") +
      (role === "user" ? esc(text).replace(/\n/g, "<br>") : md(text));
    el.msgs.appendChild(div);
    el.msgs.scrollTop = el.msgs.scrollHeight;
    return div;
  }

  async function ask(question, highlighted = "") {
    const q = question.trim();
    if (state.gem.asking || !q) return;
    openGem();
    state.gem.asking = true;
    const prior = currentSession();
    const history = prior ? prior.messages.filter((m) => !m.error).slice(-6) : [];
    addMsg("user", q, { quote: highlighted });
    pushMessage({ role: "user", text: q, quote: highlighted });
    const sessionId = state.gem.current;
    const thinking = addMsg("assistant", "Thinking…", { thinking: true });

    const c = chapter();
    const l = lesson();
    const code = multi()
      ? Object.entries(filesMap())
          .map(([n, t]) => `// --- ${n} ---\n${t}`)
          .join("\n\n")
      : getCode();
    const body = {
      provider: el.provider.value || undefined,
      question: q,
      highlighted,
      section: state.scratch || !c ? "Scratchpad" : `Section ${c.number}: ${c.title}`,
      lessonTitle: state.scratch || !l ? "Scratchpad" : `${l.shortId} ${l.title}`,
      lessonText:
        state.scratch || !l
          ? ""
          : [...(l.explanation || []), ...(l.bullets || []), `Task: ${l.task || ""}`].join("\n"),
      code,
      compilerOutput: state.lastOutput,
      history,
    };

    // Save the reply into the session it was asked in, even if the user switched chats meanwhile.
    const reply = (msg) => {
      thinking.remove();
      const s = state.gem.sessions.find((x) => x.id === sessionId);
      if (s) {
        s.messages.push(msg);
        s.updated = Date.now();
        saveSessions();
      }
      if (state.gem.current === sessionId) addMsg(msg.role, msg.text, { error: msg.error });
    };

    try {
      const resp = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await resp.json();
      if (d.ok) {
        reply({ role: "assistant", text: d.answer });
      } else {
        if (d.needs_install) checkGem();
        reply({ role: "assistant", text: d.error || "No answer.", error: true });
      }
    } catch {
      reply({ role: "assistant", text: "Can't reach the local server.", error: true });
    } finally {
      state.gem.asking = false;
    }
  }

  renderSessionSelect();
  renderSessionMessages();

  el.gemBtn.addEventListener("click", toggleGem);
  el.close.addEventListener("click", closeGem);

  el.form.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = el.input.value;
    el.input.value = "";
    ask(q);
  });

  el.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      el.form.requestSubmit();
    }
  });

  // Highlight-to-explain
  document.addEventListener("mouseup", () =>
    setTimeout(() => {
      const sel = window.getSelection();
      const text = sel && !sel.isCollapsed ? sel.toString().trim().replace(/\s+/g, " ") : "";
      const inside = sel && sel.anchorNode && (el.content.contains(sel.anchorNode) || el.out.contains(sel.anchorNode));
      if (text.length < 2 || text.length > 220 || !inside) {
        el.pop.classList.add("hidden");
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      state.gem.pending = text;
      el.pop.style.left = `${Math.min(Math.max(rect.left + rect.width / 2, 60), window.innerWidth - 60)}px`;
      el.pop.style.top = `${Math.max(rect.top - 8, 60)}px`;
      el.pop.classList.remove("hidden");
    }, 10)
  );

  document.addEventListener("mousedown", (e) => {
    if (e.target !== el.pop) el.pop.classList.add("hidden");
  });

  el.pop.addEventListener("click", () => {
    const t = state.gem.pending;
    el.pop.classList.add("hidden");
    if (t) ask(`What does "${t}" mean here? Explain simply with a tiny example.`, t);
  });

  // ---------- Keyboard-first controls ----------
  const focusEditor = () => (monaco ? monaco.focus() : el.editor.focus());

  function switchFile(n) {
    const f = files()[n];
    if (!f || f.name === state.activeFile) return;
    persistActive();
    state.activeFile = f.name;
    renderTabs();
    loadActive();
    focusEditor();
  }

  function stepHelp() {
    const btn = $("help-btn");
    if (btn) btn.click();
    else toast("No more hints for this lesson");
  }

  function explainSelection() {
    let text = "";
    if (monaco && monaco.hasTextFocus()) {
      const sel = monaco.getSelection();
      if (sel && !sel.isEmpty()) text = monaco.getModel().getValueInRange(sel);
    }
    if (!text) text = (window.getSelection() || "").toString();
    text = text.trim();
    if (!text) return toast("Select some text first (⇧ + arrows)");
    const short = text.length > 220 ? `${text.slice(0, 220)}…` : text;
    ask(`What does this mean here? Explain simply:\n${text.slice(0, 2000)}`, short);
  }

  function newChat() {
    state.gem.current = null;
    renderSessionSelect();
    renderSessionMessages();
    openGem();
  }

  function cycleChat(delta) {
    const list = state.gem.sessions;
    if (!list.length) return toast("No saved chats yet");
    const i = list.findIndex((s) => s.id === state.gem.current);
    const next = list[(i + delta + list.length) % list.length];
    state.gem.current = next.id;
    renderSessionSelect();
    renderSessionMessages();
    openGem();
  }

  // ---------- Command palette (⌘K) ----------
  const palette = $("palette");
  const palInput = $("palette-input");
  const palList = $("palette-list");
  let palItems = [];
  let palSel = 0;

  function paletteActions() {
    return [
      { label: "Run & check", hint: "⌘↵", run: run },
      { label: "Next lesson", hint: "⌥]", run: goNext },
      { label: "Previous lesson", hint: "⌥[", run: goPrev },
      { label: "Next section", hint: "⌥⇧]", run: () => goSection(1) },
      { label: "Previous section", hint: "⌥⇧[", run: () => goSection(-1) },
      { label: "Show hint / solution", hint: "⌥H", run: stepHelp },
      { label: "Reset code to starter", hint: "", run: () => el.reset.click() },
      { label: "Toggle lesson panel", hint: "⌘B", run: toggleLesson },
      { label: "Scroll lesson down / up", hint: "⌥J / ⌥K", run: () => el.content.scrollBy({ top: 240 }) },
      { label: "Switch file tab", hint: "⌥1–9", run: () => switchFile((files().findIndex((f) => f.name === state.activeFile) + 1) % files().length) },
      { label: "Ask AI tutor", hint: "⌘I", run: openGem },
      { label: "Explain selected text", hint: "⌥E", run: explainSelection },
      { label: "New chat", hint: "⌥N", run: newChat },
      { label: "Next / previous saved chat", hint: "⌥. / ⌥,", run: () => cycleChat(1) },
      { label: "Scratchpad", hint: "", run: () => { el.select.value = "scratch"; el.select.dispatchEvent(new Event("change")); } },
      { label: "Focus editor", hint: "Esc", run: focusEditor },
    ].map((a) => ({ ...a, kind: "cmd" }));
  }

  function paletteEntries() {
    const lessons = [];
    state.chapters.forEach((c, ci) =>
      c.lessons.forEach((l, li) =>
        lessons.push({
          kind: "lesson",
          label: `${l.shortId}  ${l.title}`,
          hint: `${state.done[l.id] ? "✓ " : ""}${c.title}`,
          search: `${l.shortId} ${l.title} ${c.number} ${c.title}`,
          run: () => go(ci, li),
        })
      )
    );
    const chats = state.gem.sessions.map((s) => ({
      kind: "chat",
      label: `Chat: ${s.title}`,
      hint: s.lesson || "",
      run: () => {
        state.gem.current = s.id;
        renderSessionSelect();
        renderSessionMessages();
        openGem();
      },
    }));
    return [...paletteActions(), ...lessons, ...chats];
  }

  function renderPalette() {
    const q = palInput.value.trim().toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);
    const all = paletteEntries();
    palItems = (tokens.length
      ? all.filter((it) => {
          const hay = `${it.search || it.label} ${it.hint}`.toLowerCase();
          return tokens.every((t) => hay.includes(t));
        })
      : all.filter((it) => it.kind === "cmd")
    ).slice(0, 60);
    palSel = Math.min(palSel, Math.max(palItems.length - 1, 0));
    palList.innerHTML = palItems.length
      ? palItems
          .map(
            (it, i) =>
              `<li class="${i === palSel ? "sel" : ""}" data-i="${i}"><span>${esc(it.label)}</span><kbd>${esc(it.hint || "")}</kbd></li>`
          )
          .join("")
      : `<li class="none">No matches</li>`;
    const selEl = palList.querySelector("li.sel");
    if (selEl) selEl.scrollIntoView({ block: "nearest" });
  }

  function openPalette() {
    palette.classList.remove("hidden");
    palInput.value = "";
    palSel = 0;
    renderPalette();
    palInput.focus();
  }

  function closePalette(refocus = true) {
    palette.classList.add("hidden");
    if (refocus) focusEditor();
  }

  function runPaletteItem(i) {
    const it = palItems[i];
    if (!it) return;
    closePalette(false);
    it.run();
    if (it.kind === "lesson") focusEditor();
  }

  palInput.addEventListener("input", () => {
    palSel = 0;
    renderPalette();
  });
  palInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
      e.preventDefault();
      palSel = Math.min(palSel + 1, palItems.length - 1);
      renderPalette();
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
      e.preventDefault();
      palSel = Math.max(palSel - 1, 0);
      renderPalette();
    } else if (e.key === "Enter") {
      e.preventDefault();
      runPaletteItem(palSel);
    }
  });
  palList.addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[data-i]");
    if (li) {
      e.preventDefault();
      runPaletteItem(Number(li.dataset.i));
    }
  });
  palette.addEventListener("mousedown", (e) => {
    if (e.target === palette) closePalette();
  });

  $("palette-btn").addEventListener("click", () => openPalette());

  // ---------- Global shortcuts ----------
  document.addEventListener(
    "keydown",
    (e) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const alt = e.altKey && !mod;
      const stop = () => {
        e.preventDefault();
        e.stopPropagation();
      };

      if (key === "escape") {
        if (!palette.classList.contains("hidden")) {
          stop();
          closePalette();
        } else if (state.gem.open) {
          stop();
          closeGem();
          focusEditor();
        } else {
          focusEditor();
        }
        return;
      }
      if (mod && key === "k") {
        stop();
        palette.classList.contains("hidden") ? openPalette() : closePalette();
        return;
      }
      if (!palette.classList.contains("hidden")) return; // palette owns the keyboard while open

      if (mod && key === "enter") {
        stop();
        run();
      } else if (mod && key === "b") {
        stop();
        toggleLesson();
      } else if (mod && key === "i") {
        stop();
        if (state.gem.open && document.activeElement !== el.input) el.input.focus();
        else if (state.gem.open) {
          closeGem();
          focusEditor();
        } else openGem();
      } else if (alt && (e.code === "BracketRight" || e.code === "BracketLeft")) {
        stop();
        const fwd = e.code === "BracketRight";
        if (e.shiftKey) goSection(fwd ? 1 : -1);
        else if (fwd) goNext();
        else goPrev();
        focusEditor();
      } else if (alt && e.code === "KeyH") {
        stop();
        stepHelp();
      } else if (alt && e.code === "KeyE") {
        stop();
        explainSelection();
      } else if (alt && e.code === "KeyN") {
        stop();
        newChat();
      } else if (alt && (e.code === "Period" || e.code === "Comma")) {
        stop();
        cycleChat(e.code === "Period" ? 1 : -1);
      } else if (alt && (e.code === "KeyJ" || e.code === "KeyK")) {
        stop();
        el.content.scrollBy({ top: e.code === "KeyJ" ? 160 : -160, behavior: "smooth" });
      } else if (alt && /^Digit[1-9]$/.test(e.code)) {
        stop();
        switchFile(Number(e.code.slice(5)) - 1);
      }
    },
    true
  );

  // ---------- Chapters (live reload never touches code or progress) ----------
  async function fetchChapters(isPoll) {
    try {
      const data = await (await fetch("/api/chapters")).json();
      if (data.rustc) el.brand.title = data.rustc;
      const incoming = data.chapters || [];
      const sig = (list) => list.map((c) => `${c.number}:${c.lessons.length}`).join(",");
      if (isPoll && sig(incoming) === sig(state.chapters)) return;

      const prevCount = state.chapters.length;
      const curNum = chapter() && chapter().number;
      const curId = lesson() && lesson().id;
      state.chapters = incoming;

      if (!isPoll) {
        const pos = load(K_POS, null);
        if (pos) {
          const ci = incoming.findIndex((c) => c.number === pos.chapterNumber);
          if (ci >= 0) {
            state.ch = ci;
            const li = incoming[ci].lessons.findIndex((l) => l.id === pos.lessonId);
            state.li = li >= 0 ? li : 0;
          }
        }
        renderAll();
        return;
      }

      const ci = incoming.findIndex((c) => c.number === curNum);
      if (ci >= 0) {
        state.ch = ci;
        const li = incoming[ci].lessons.findIndex((l) => l.id === curId);
        if (li >= 0) state.li = li;
      }
      renderSelect();
      renderPills();
      updateProgress();
      if (incoming.length > prevCount) {
        const n = incoming[incoming.length - 1];
        toast(`New: ${n.number}. ${n.title}`);
      }
    } catch {}
  }

  initMonaco();
  fetchChapters(false);
  setInterval(() => fetchChapters(true), 4000);
})();
