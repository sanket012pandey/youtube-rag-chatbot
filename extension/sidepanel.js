const API_BASE = "http://127.0.0.1:8000";
const ASK_VIDEO_URL = `${API_BASE}/ask`;
const ASK_DOC_URL = `${API_BASE}/ask-doc`;
const UPLOAD_URL = `${API_BASE}/upload`;
const MAX_MB = 20;
const MAX_DOCS = 3;          // PDFs per chat

// [4:07] video timestamps and (p. 3) PDF page references
const CITE_SPLIT = /(\[\d{1,2}:\d{2}(?::\d{2})?\]|\((?:p\.|pp\.|page|pages)\s?\d+(?:\s?[-–]\s?\d+)?\))/gi;
const TS_EXACT = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]$/;
const PG_EXACT = /^\((?:p\.|pp\.|page|pages)\s?(\d+(?:\s?[-–]\s?\d+)?)\)$/i;

const ICONS = {
  copy: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  x: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  logo: '<img src="icons/varuna-logo.png" alt="" draggable="false">',
};

const $ = (id) => document.getElementById(id);
const els = {
  area: $("chat-area"),
  tray: $("tray"),
  trayLabel: $("tray-label"),
  trayToggle: $("tray-toggle"),
  chips: $("chips"),
  input: $("question"),
  hint: $("composer-hint"),
  send: $("send-btn"),
  plus: $("plus-btn"),
  menu: $("plus-menu"),
  menuUpload: $("menu-upload"),
  fileInput: $("file-input"),
  newChat: $("new-chat-btn"),
  theme: $("theme-btn"),
  close: $("close-btn"),
  toast: $("toast"),
};

let myWindowId = null;
let video = null;           // { id, title, tabId } for the active tab, or null
let busy = false;
let controller = null;
let activeThread = null;

// one chat per video (key "video:<id>"), plus one "general" chat when no video is open.
// active = which ONE source answers: "video" or a doc_id. The user picks it by tapping a chip.
const chats = new Map();    // key -> { active, docs: [{ id, tempId, name, status, progress, chunks, error }], thread }

/* ─────────── Theme ─────────── */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const next = theme === "dark" ? "light" : "dark";
  els.theme.setAttribute("aria-label", `Switch to ${next} theme`);
  els.theme.title = `Switch to ${next} theme`;
}

els.theme.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  chrome.storage.local.set({ theme: next }).catch(() => {});
});

/* ─────────── Saved state ─────────── */

let savedDocs = {};         // key -> [{ id, name, chunks }] ready PDFs, restored when a chat opens

async function loadState() {
  try {
    const s = await chrome.storage.local.get(["theme", "chatDocs", "seenPlus"]);
    const prefersLight = window.matchMedia?.("(prefers-color-scheme: light)").matches;
    applyTheme(s.theme || (prefersLight ? "light" : "dark"));
    savedDocs = s.chatDocs || {};
    if (!s.seenPlus) els.plus.classList.add("hint");
  } catch (err) {
    console.error("Could not load saved state:", err);
    applyTheme("dark");
  }
}

function saveDocs() {
  const out = {};
  for (const [key, chat] of chats) {
    const ready = chat.docs.filter((d) => d.status === "ready").map(({ id, name, chunks }) => ({ id, name, chunks }));
    if (ready.length) out[key] = ready;
  }
  // keep saved docs of chats that aren't open right now
  for (const [key, list] of Object.entries(savedDocs)) if (!chats.has(key)) out[key] = list;
  savedDocs = out;
  chrome.storage.local.set({ chatDocs: out }).catch(() => {});
}

/* ─────────── Current chat ─────────── */

const currentKey = () => (video ? `video:${video.id}` : "general");

function getChat(key) {
  let chat = chats.get(key);
  if (!chat) {
    const thread = document.createElement("div");
    thread.className = "thread";
    thread.dataset.key = key;
    thread.hidden = true;
    els.area.appendChild(thread);

    const docs = (savedDocs[key] || []).map((d) => ({ ...d, status: "ready" }));
    chat = { active: "video", docs, thread };
    chats.set(key, chat);
  }
  return chat;
}

const readyDocs = (chat) => chat.docs.filter((d) => d.status === "ready");
const pendingDocs = (chat) => chat.docs.filter((d) => d.status === "uploading" || d.status === "indexing");
const hasVideo = (key) => Boolean(key.startsWith("video:") && video);

// the source that will answer the next question: { kind: "video" } or { kind: "doc", doc }
function activeSource(chat, key) {
  const ready = readyDocs(chat);
  if (chat.active !== "video") {
    const doc = ready.find((d) => d.id === chat.active);
    if (doc) return { kind: "doc", doc };
  }
  if (hasVideo(key)) return { kind: "video" };
  return ready.length ? { kind: "doc", doc: ready[ready.length - 1] } : null;
}

function selectSource(chat, active) {
  chat.active = active;
  refreshView();
  if (!els.input.disabled) els.input.focus();
}

function refreshView() {
  const key = currentKey();
  const chat = getChat(key);

  for (const c of chats.values()) c.thread.hidden = c !== chat;
  activeThread = chat.thread;

  if (!chat.thread.querySelector(".msg")) {
    chat.thread.textContent = "";
    chat.thread.appendChild(buildEmptyState(chat, key));
  }

  renderChips(chat, key);
  renderMenu(chat, key);
  updateControls();
  scrollToBottom(chat.thread);
}

/* ─────────── Video detection ─────────── */

function parseVideoId(url) {
  try {
    const u = new URL(url);
    if (!u.hostname.endsWith("youtube.com")) return null;
    if (u.pathname === "/watch") return u.searchParams.get("v");
    const shorts = u.pathname.match(/^\/shorts\/([\w-]{11})/);
    return shorts ? shorts[1] : null;
  } catch {
    return null;
  }
}

const cleanTitle = (t) => (t || "").replace(/^\(\d+\)\s*/, "").replace(/\s*-\s*YouTube$/, "").trim();

function setVideoFromTab(tab) {
  const id = tab ? parseVideoId(tab.url) : null;
  video = id ? { id, title: cleanTitle(tab.title) || "YouTube video", tabId: tab.id } : null;
  closeMenu();
  refreshView();
}

async function refreshActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId: myWindowId });
  setVideoFromTab(tab);
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (windowId !== myWindowId) return;
  chrome.tabs.get(tabId).then(setVideoFromTab).catch(() => setVideoFromTab(null));
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!tab.active || tab.windowId !== myWindowId) return;
  if (info.url || info.title) setVideoFromTab(tab);
});

/* ─────────── Source chips ─────────── */

function renderChips(chat, key) {
  els.chips.textContent = "";
  const source = activeSource(chat, key);

  if (hasVideo(key)) {
    const selected = source?.kind === "video";
    const chip = document.createElement("div");
    chip.className = `chip selectable${selected ? " selected" : ""}`;
    chip.tabIndex = 0;
    chip.setAttribute("role", "radio");
    chip.setAttribute("aria-checked", String(selected));

    const thumb = document.createElement("img");
    thumb.className = "chip-thumb";
    thumb.alt = "";
    thumb.src = `https://i.ytimg.com/vi/${video.id}/default.jpg`;
    thumb.addEventListener("error", () => {
      const yt = document.createElement("span");
      yt.className = "chip-yt";
      thumb.replaceWith(yt);
    });

    const text = document.createElement("span");
    text.className = "chip-text";
    text.innerHTML = "<b></b><small></small>";
    text.querySelector("b").textContent = video.title;
    text.querySelector("small").textContent = selected ? "Answering from this video" : "Tap to ask about the video";

    const radio = document.createElement("span");
    radio.className = "radio";
    chip.append(thumb, text, radio);
    onSelect(chip, () => selectSource(chat, "video"));
    els.chips.appendChild(chip);
  }

  chat.docs.forEach((doc) => els.chips.appendChild(docChip(chat, doc, source)));

  els.tray.hidden = !hasVideo(key) && chat.docs.length === 0;
  const choices = (hasVideo(key) ? 1 : 0) + readyDocs(chat).length;
  els.trayLabel.textContent = choices > 1 ? "Answer from · tap to switch" : "Answering from";
}

function onSelect(chip, handler) {
  chip.addEventListener("click", (e) => { if (!e.target.closest(".chip-x")) handler(); });
  chip.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); handler(); }
  });
}

function chipButton(label, onClick) {
  const btn = document.createElement("button");
  btn.className = "chip-x";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.innerHTML = ICONS.x;
  btn.addEventListener("click", onClick);
  return btn;
}

function docChip(chat, doc, source) {
  const ready = doc.status === "ready";
  const selected = ready && source?.kind === "doc" && source.doc === doc;
  const chip = document.createElement("div");
  chip.className = `chip${ready ? " selectable" : ""}${selected ? " selected" : ""}`;
  chip.dataset.status = doc.status;
  if (ready) {
    chip.tabIndex = 0;
    chip.setAttribute("role", "radio");
    chip.setAttribute("aria-checked", String(selected));
    onSelect(chip, () => selectSource(chat, doc.id));
  }

  const badge = document.createElement("span");
  badge.className = "file-badge";
  const offset = 100.5 * (1 - (doc.progress || 0) / 100);
  badge.innerHTML = `
    <svg class="ring" viewBox="0 0 36 36"><circle class="track" cx="18" cy="18" r="16"/><circle class="bar" cx="18" cy="18" r="16" style="stroke-dashoffset:${doc.status === "uploading" ? offset : ""}"/></svg>
    <span class="core">PDF</span>`;

  const text = document.createElement("span");
  text.className = "chip-text";
  text.innerHTML = "<b></b><small></small>";
  text.querySelector("b").textContent = doc.name;
  text.querySelector("small").textContent = {
    uploading: `Uploading… ${doc.progress || 0}%`,
    indexing: "Reading & indexing…",
    ready: selected ? "Answering from this PDF" : `Tap to ask about this PDF · ${doc.chunks} sections`,
    error: doc.error || "Upload failed",
  }[doc.status];

  const canRemove = doc.status === "ready" || doc.status === "error";
  chip.append(badge, text);
  if (ready) {
    const radio = document.createElement("span");
    radio.className = "radio";
    chip.appendChild(radio);
  }
  if (canRemove) chip.appendChild(chipButton(`Remove ${doc.name}`, () => removeDoc(chat, doc)));
  return chip;
}

function removeDoc(chat, doc) {
  chat.docs = chat.docs.filter((d) => d !== doc);
  if (chat.active === doc.id) chat.active = "video";
  saveDocs();
  refreshView();
}

els.trayToggle.addEventListener("click", () => {
  const collapsed = els.tray.classList.toggle("collapsed");
  els.trayToggle.setAttribute("aria-expanded", String(!collapsed));
});

/* ─────────── ＋ menu ─────────── */

function renderMenu(chat, key) {
  const full = chat.docs.length >= MAX_DOCS;
  els.menuUpload.disabled = full;
  els.menuUpload.querySelector("small").textContent = full
    ? `Limit reached (${MAX_DOCS} PDFs per chat)`
    : "Then tap it to ask questions about it";
}

function openMenu() {
  els.menu.hidden = false;
  els.plus.setAttribute("aria-expanded", "true");
  if (els.plus.classList.contains("hint")) {
    els.plus.classList.remove("hint");
    chrome.storage.local.set({ seenPlus: true }).catch(() => {});
  }
  const first = els.menu.querySelector(".menu-item:not([hidden]):not(:disabled)");
  first?.focus();
}

function closeMenu() {
  els.menu.hidden = true;
  els.plus.setAttribute("aria-expanded", "false");
}

els.plus.addEventListener("click", (e) => {
  e.stopPropagation();
  els.menu.hidden ? openMenu() : closeMenu();
});

document.addEventListener("click", (e) => {
  if (!els.menu.hidden && !e.target.closest(".plus-wrap")) closeMenu();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.menu.hidden) {
    closeMenu();
    els.plus.focus();
  }
});

els.menuUpload.addEventListener("click", () => {
  closeMenu();
  els.fileInput.click();
});


/* ─────────── PDF upload ─────────── */

function validateFile(file) {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (!isPdf) return `“${file.name}” isn't a PDF.`;
  if (file.size === 0) return `“${file.name}” is empty.`;
  const mb = file.size / (1024 * 1024);
  if (mb > MAX_MB) return `“${file.name}” is ${mb.toFixed(1)} MB. The limit is ${MAX_MB} MB.`;
  return null;
}

function uploadWithProgress(file, onProgress, onIndexing) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", UPLOAD_URL);
    xhr.timeout = 5 * 60 * 1000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.upload.onload = onIndexing;
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && data.doc_id) resolve(data);
      else reject(new Error(typeof data.detail === "string" ? data.detail : `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Can't reach the API on port 8000"));
    xhr.ontimeout = () => reject(new Error("Indexing took too long"));
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}

async function addFiles(fileList) {
  const key = currentKey();
  const chat = getChat(key);
  const files = [...fileList];
  const slots = MAX_DOCS - chat.docs.length;

  if (slots <= 0) return toast(`You can add up to ${MAX_DOCS} PDFs per chat.`, "error");
  if (files.length > slots) toast(`Only the first ${slots} file(s) were added (limit ${MAX_DOCS}).`, "error");

  await Promise.all(files.slice(0, slots).map((file) => uploadOne(chat, file)));
}

async function uploadOne(chat, file) {
  const problem = validateFile(file);
  if (problem) return toast(problem, "error");

  const doc = { tempId: crypto.randomUUID(), name: file.name, status: "uploading", progress: 0 };
  chat.docs.push(doc);
  refreshView();

  const update = (changes) => {
    Object.assign(doc, changes);
    if (chats.get(currentKey()) === chat) refreshView();
  };

  try {
    const data = await uploadWithProgress(
      file,
      (pct) => update({ progress: pct }),
      () => update({ status: "indexing" })
    );

    if (chat.docs.some((d) => d !== doc && d.id === data.doc_id)) {
      chat.docs = chat.docs.filter((d) => d !== doc);
      update({});
      return toast(`“${file.name}” is already in this chat.`);
    }

    doc.id = data.doc_id;
    chat.active = data.doc_id;   // the user just added it, so answer from it
    update({ status: "ready", chunks: data.chunks, name: data.filename || file.name });
    saveDocs();
    toast(hasVideo(chat.thread.dataset.key)
      ? `Now answering from “${doc.name}”. Tap the video chip to switch back.`
      : `“${doc.name}” is ready. Ask anything about it.`);
    if (!els.input.disabled) els.input.focus();
  } catch (err) {
    console.error("Upload error:", err);
    update({ status: "error", error: err.message });
  }
}

els.fileInput.addEventListener("change", () => {
  if (els.fileInput.files.length) addFiles(els.fileInput.files);
  els.fileInput.value = "";
});

// drag & drop anywhere on the panel
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");

document.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  document.body.classList.add("dragging");
});
document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove("dragging");
});
document.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  addFiles(e.dataTransfer.files);
});

/* ─────────── Toast ─────────── */

let toastTimer = null;
function toast(message, type = "info") {
  els.toast.textContent = message;
  els.toast.className = `toast show${type === "error" ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.className = "toast"), 3500);
}

/* ─────────── Empty state ─────────── */

let introDone = false;   // the logo spins once when the panel opens

function buildEmptyState(chat, key) {
  const source = activeSource(chat, key);

  let title, text, suggestions;
  if (source?.kind === "video") {
    title = "Ask this video anything";
    text = "Answers come from the transcript. Tap ＋ to add a PDF, like lecture notes or slides.";
    suggestions = ["Summarize this video in 5 points", "What are the key takeaways?", "Explain the main idea in simple words"];
  } else if (source?.kind === "doc") {
    title = "Ask your PDF anything";
    text = `Answers come only from “${source.doc.name}”, with page numbers.`;
    suggestions = ["Summarize this document in 5 points", "What are the key findings?", "Explain the main idea in simple words"];
  } else {
    title = "Your move";
    text = "Open a YouTube video, or tap ＋ to chat with a PDF.";
    suggestions = [];
  }

  const box = document.createElement("div");
  box.className = "empty";
  box.innerHTML = `<div class="spark${introDone ? "" : " intro"}">${ICONS.logo}</div><h2></h2><p></p><div class="suggestions"></div>`;
  introDone = true;
  box.querySelector("h2").textContent = title;
  box.querySelector("p").textContent = text;

  const list = box.querySelector(".suggestions");
  suggestions.forEach((s) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "suggestion";
    btn.textContent = s;
    btn.addEventListener("click", () => send(s));
    list.appendChild(btn);
  });
  return box;
}

/* ─────────── Messages ─────────── */

function scrollToBottom(thread) {
  if (thread && thread === activeThread) els.area.scrollTop = els.area.scrollHeight;
}

function renderBotText(div, text) {
  div.textContent = "";
  text.split(CITE_SPLIT).forEach((part) => {
    if (!part) return;
    const ts = part.match(TS_EXACT);
    const pg = part.match(PG_EXACT);
    if (ts) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "ts";
      chip.textContent = ts[1];
      chip.dataset.time = ts[1];
      chip.title = `Jump to ${ts[1]}`;
      div.appendChild(chip);
    } else if (pg) {
      const chip = document.createElement("span");
      chip.className = "pg";
      chip.textContent = `p. ${pg[1]}`;
      chip.title = `From page ${pg[1]} of your PDF`;
      div.appendChild(chip);
    } else {
      div.appendChild(document.createTextNode(part));
    }
  });
}

function addMessage(thread, text, type) {
  thread.querySelector(".empty")?.remove();
  const div = document.createElement("div");
  div.className = `msg ${type}`;
  if (type === "bot") renderBotText(div, text);
  else if (type === "loading") div.innerHTML = `<span class="think-logo">${ICONS.logo}</span>Thinking`;
  else div.textContent = text;
  thread.appendChild(div);
  scrollToBottom(thread);
  return div;
}

// small label showing which source answered: "▶ Video title" / "PDF · notes.pdf"
function addSourceTag(thread, name, kind) {
  const tag = document.createElement("div");
  tag.className = `source-tag ${kind}`;
  tag.textContent = `${kind === "video" ? "▶ " : "PDF · "}${name}`;
  thread.appendChild(tag);
}

function addActions(bubble, text) {
  const row = document.createElement("div");
  row.className = "msg-actions";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.innerHTML = `${ICONS.copy}<span>Copy</span>`;
  copy.addEventListener("click", async () => {
    const label = copy.querySelector("span");
    try {
      await navigator.clipboard.writeText(text);
      label.textContent = "Copied";
      setTimeout(() => (label.textContent = "Copy"), 1500);
    } catch (err) {
      console.error("Copy failed:", err);
    }
  });
  row.appendChild(copy);
  bubble.after(row);
}

/* ─────────── Timestamp → jump in the video ─────────── */

const toSeconds = (label) => label.split(":").map(Number).reduce((t, n) => t * 60 + n, 0);

els.area.addEventListener("click", async (e) => {
  const chip = e.target.closest(".ts");
  if (!chip) return;
  const thread = chip.closest(".thread");
  if (!video || thread?.dataset.key !== `video:${video.id}`) {
    toast("Open that video's tab to jump to the timestamp.");
    return;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: video.tabId },
      func: (secs) => {
        const v = document.querySelector("video");
        if (v) { v.currentTime = secs; v.play().catch(() => {}); }
      },
      args: [toSeconds(chip.dataset.time)],
    });
  } catch (err) {
    console.error("Seek failed:", err);
  }
});

/* ─────────── Ask (streaming) ─────────── */

async function send(text) {
  const question = (text || "").trim();
  const key = currentKey();
  const chat = getChat(key);
  if (!question || busy || !canAsk(chat, key)) return;

  const thread = chat.thread;
  const source = activeSource(chat, key);
  const url = source.kind === "video" ? ASK_VIDEO_URL : ASK_DOC_URL;
  const body = source.kind === "video" ? { video_id: video.id, question } : { doc_id: source.doc.id, question };

  addMessage(thread, question, "user");
  addSourceTag(thread, source.kind === "video" ? video.title : source.doc.name, source.kind);
  els.input.value = "";
  autosize();

  busy = true;
  controller = new AbortController();
  updateControls();

  const loading = addMessage(thread, "", "loading");
  const finish = () => {
    busy = false;
    controller = null;
    updateControls();
    if (!els.input.disabled) els.input.focus();
  };

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    loading.remove();
    if (err.name === "AbortError") addMessage(thread, "Stopped", "note");
    else {
      console.error("Network error:", err);
      addMessage(thread, "Could not reach the API. Is the server running on port 8000?", "error");
    }
    finish();
    return;
  }

  if (!response.ok) {
    loading.remove();
    const err = await response.json().catch(() => ({}));
    const detail = typeof err.detail === "string" ? err.detail : response.statusText || response.status;
    addMessage(thread, `Error: ${detail}`, "error");
    finish();
    return;
  }

  let bubble = null, received = "", shown = 0, done = false, stopped = false, failed = false;

  const typer = setInterval(() => {
    if (shown < received.length) {
      if (!bubble) {
        loading.remove();
        bubble = addMessage(thread, "", "bot");
        bubble.classList.add("streaming");
      }
      const behind = received.length - shown;
      shown = Math.min(received.length, shown + Math.max(2, Math.ceil(behind / 20)));
      renderBotText(bubble, received.slice(0, shown));
      scrollToBottom(thread);
      return;
    }
    if (!done) return;

    clearInterval(typer);
    loading.remove();
    if (bubble) {
      bubble.classList.remove("streaming");
      addActions(bubble, received);
    }
    if (stopped) addMessage(thread, "Stopped", "note");
    else if (failed) addMessage(thread, "The answer was interrupted. Please try again.", "error");
    else if (!bubble) addMessage(thread, "No answer received. Please try again.", "error");
    finish();
  }, 20);

  try {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done: end, value } = await reader.read();
      if (end) break;
      received += decoder.decode(value, { stream: true });
    }
    received += decoder.decode();
  } catch (err) {
    if (err.name === "AbortError") {
      stopped = true;
      received = received.slice(0, shown);
    } else {
      console.error("Stream error:", err);
      failed = true;
    }
  } finally {
    done = true;
  }
}

/* ─────────── Controls ─────────── */

const canAsk = (chat, key) => Boolean(activeSource(chat, key));

function autosize() {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(els.input.scrollHeight, 140)}px`;
}

function updateControls() {
  const key = currentKey();
  const chat = getChat(key);
  const source = activeSource(chat, key);
  const pending = pendingDocs(chat).length;

  els.input.disabled = !source;
  els.input.placeholder = !source
    ? (pending ? "Indexing your PDF…" : "Open a YouTube video or add a PDF")
    : source.kind === "video" ? "Ask about this video…" : `Ask about ${source.doc.name}…`;

  els.hint.textContent = pending
    ? `Indexing ${pending} PDF${pending > 1 ? "s" : ""}…`
    : source ? (source.kind === "video" ? "Answering from: Video" : "Answering from: PDF") : "";

  document.body.classList.toggle("busy", busy);   // header logo spins while answering
  els.send.classList.toggle("stop", busy);
  els.send.title = busy ? "Stop" : "Send";
  els.send.setAttribute("aria-label", busy ? "Stop answering" : "Send");
  els.send.disabled = busy ? false : !source || !els.input.value.trim();

  els.newChat.disabled = busy || !chat.thread.querySelector(".msg");
}

els.input.addEventListener("input", () => { autosize(); updateControls(); });
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send(els.input.value);
  }
});

els.send.addEventListener("click", () => {
  if (busy) controller?.abort();
  else send(els.input.value);
});

els.newChat.addEventListener("click", () => {
  if (busy) return;
  const chat = getChat(currentKey());
  chat.thread.textContent = "";   // keeps attached PDFs, clears messages
  refreshView();
  els.input.focus();
});

els.close.addEventListener("click", () => window.close());

/* ─────────── Start ─────────── */

(async () => {
  await loadState();
  const win = await chrome.windows.getCurrent();
  myWindowId = win.id;
  await refreshActiveTab();
})();