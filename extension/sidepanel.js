const API_URL = "http://127.0.0.1:8000/ask";

const SUGGESTIONS = [
  "Summarize this video in 5 points",
  "What are the key takeaways?",
  "Explain the main idea in simple words",
];

const TS_SPLIT = /(\[\d{1,2}:\d{2}(?::\d{2})?\])/g;
const TS_EXACT = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]$/;

const COPY_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';

const $ = (id) => document.getElementById(id);
const els = {
  card: $("video-card"),
  thumb: $("video-thumb"),
  title: $("video-title"),
  status: $("video-status"),
  area: $("chat-area"),
  noVideo: $("no-video"),
  input: $("question"),
  send: $("send-btn"),
  newChat: $("new-chat-btn"),
  close: $("close-btn"),
};

let myWindowId = null;      // the browser window this panel belongs to
let currentVideoId = null;  // video in the active tab
let currentTabId = null;    // tab that holds that video (for seeking)
let activeThread = null;    // chat shown on screen
let busy = false;           // an answer is streaming
let controller = null;      // lets the user stop the stream

// one chat per video, so switching tabs keeps each conversation
const threads = new Map();

/* ─────────── Detect the current video ─────────── */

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

function cleanTitle(title) {
  return (title || "")
    .replace(/^\(\d+\)\s*/, "")       // "(3) Title" notification count
    .replace(/\s*-\s*YouTube$/, "")
    .trim();
}

function setVideoFromTab(tab) {
  const id = tab ? parseVideoId(tab.url) : null;
  currentTabId = id ? tab.id : null;

  if (!id) {
    currentVideoId = null;
    els.card.classList.add("none");
    els.title.textContent = "No video in this tab";
    els.status.textContent = "Open a YouTube video to start";
    showThread(null);
    updateControls();
    return;
  }

  els.card.classList.remove("none");
  els.title.textContent = cleanTitle(tab.title) || "YouTube video";

  if (id !== currentVideoId) {
    currentVideoId = id;
    els.thumb.style.visibility = "visible";
    els.thumb.src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
    els.status.textContent = `Connected · ${id}`;
    showThread(getThread(id));
  }
  updateControls();
}

async function refreshActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId: myWindowId });
  setVideoFromTab(tab);
}

// user switches tabs
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (windowId !== myWindowId) return;
  chrome.tabs.get(tabId).then(setVideoFromTab).catch(() => setVideoFromTab(null));
});

// user opens another video in the same tab (YouTube changes the URL without reloading)
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!tab.active || tab.windowId !== myWindowId) return;
  if (info.url || info.title) setVideoFromTab(tab);
});

els.thumb.addEventListener("error", () => (els.thumb.style.visibility = "hidden"));

/* ─────────── Chat threads ─────────── */

function buildEmptyState() {
  const box = document.createElement("div");
  box.className = "empty";
  box.innerHTML = `
    <div class="empty-icon">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
    </div>
    <h2>Ask this video anything</h2>
    <p>Answers come only from the video's transcript. Click a timestamp to jump to that moment.</p>
    <div class="suggestions"></div>`;

  const list = box.querySelector(".suggestions");
  SUGGESTIONS.forEach((text) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "suggestion";
    btn.textContent = text;
    btn.addEventListener("click", () => send(text));
    list.appendChild(btn);
  });
  return box;
}

function getThread(videoId) {
  let thread = threads.get(videoId);
  if (!thread) {
    thread = document.createElement("div");
    thread.className = "thread";
    thread.dataset.videoId = videoId;
    thread.hidden = true;
    thread.appendChild(buildEmptyState());
    els.area.appendChild(thread);
    threads.set(videoId, thread);
  }
  return thread;
}

function showThread(thread) {
  for (const t of threads.values()) t.hidden = t !== thread;
  els.noVideo.hidden = Boolean(thread);
  activeThread = thread;
  scrollToBottom(thread);
}

function scrollToBottom(thread) {
  if (thread && thread === activeThread) els.area.scrollTop = els.area.scrollHeight;
}

/* ─────────── Messages ─────────── */

// draw bot text, turning [4:07] into clickable chips
function renderBotText(div, text) {
  div.textContent = "";
  text.split(TS_SPLIT).forEach((part) => {
    const m = part.match(TS_EXACT);
    if (m) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "ts";
      chip.textContent = m[1];
      chip.dataset.time = m[1];
      chip.title = `Jump to ${m[1]}`;
      div.appendChild(chip);
    } else if (part) {
      div.appendChild(document.createTextNode(part));
    }
  });
}

function addMessage(thread, text, type) {
  const empty = thread.querySelector(".empty");
  if (empty) empty.remove();

  const div = document.createElement("div");
  div.className = `msg ${type}`;

  if (type === "bot") {
    renderBotText(div, text);
  } else if (type === "loading") {
    div.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>Thinking';
  } else {
    div.textContent = text;
  }

  thread.appendChild(div);
  scrollToBottom(thread);
  return div;
}

function addActions(bubble, text) {
  const row = document.createElement("div");
  row.className = "msg-actions";

  const copy = document.createElement("button");
  copy.type = "button";
  copy.innerHTML = `${COPY_ICON}<span>Copy</span>`;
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

/* ─────────── Click a timestamp → jump in the video ─────────── */

function toSeconds(label) {
  return label.split(":").map(Number).reduce((total, n) => total * 60 + n, 0);
}

els.area.addEventListener("click", async (e) => {
  const chip = e.target.closest(".ts");
  if (!chip) return;

  const thread = chip.closest(".thread");
  if (!thread || thread.dataset.videoId !== currentVideoId || currentTabId == null) return;

  try {
    await chrome.scripting.executeScript({
      target: { tabId: currentTabId },
      func: (secs) => {
        const video = document.querySelector("video");
        if (video) {
          video.currentTime = secs;
          video.play().catch(() => {});
        }
      },
      args: [toSeconds(chip.dataset.time)],
    });
  } catch (err) {
    console.error("Seek failed:", err);
  }
});

/* ─────────── Ask the API (streaming) ─────────── */

async function send(text) {
  const question = (text || "").trim();
  if (!question || busy || !currentVideoId) return;

  // lock the answer to this video, even if the user switches tabs meanwhile
  const videoId = currentVideoId;
  const thread = getThread(videoId);

  addMessage(thread, question, "user");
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

  // 1. send the request
  let response;
  try {
    response = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_id: videoId, question }),
      signal: controller.signal,
    });
  } catch (err) {
    loading.remove();
    if (err.name === "AbortError") {
      addMessage(thread, "Stopped", "note");
    } else {
      console.error("Network error:", err);
      addMessage(thread, "Could not reach the API. Is the server running on port 8000?", "error");
    }
    finish();
    return;
  }

  // 2. server error (e.g. 400 no transcript) comes back as JSON
  if (!response.ok) {
    loading.remove();
    const err = await response.json().catch(() => ({}));
    const detail = typeof err.detail === "string" ? err.detail : response.statusText || response.status;
    addMessage(thread, `Error: ${detail}`, "error");
    finish();
    return;
  }

  // 3. stream: reading and showing are separate so big chunks still type smoothly
  let bubble = null;
  let received = "";
  let shown = 0;
  let done = false;
  let stopped = false;
  let failed = false;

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
      received = received.slice(0, shown); // stop typing right where it is
    } else {
      console.error("Stream error:", err);
      failed = true;
    }
  } finally {
    done = true;
  }
}

/* ─────────── Input, buttons ─────────── */

function autosize() {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(els.input.scrollHeight, 140)}px`;
}

function updateControls() {
  const hasVideo = Boolean(currentVideoId);

  els.input.disabled = !hasVideo;
  els.input.placeholder = hasVideo ? "Ask about this video…" : "Open a YouTube video first";

  els.send.classList.toggle("stop", busy);
  els.send.title = busy ? "Stop" : "Send";
  els.send.setAttribute("aria-label", busy ? "Stop answering" : "Send");
  els.send.disabled = busy ? false : !hasVideo || !els.input.value.trim();

  els.newChat.disabled = busy || !hasVideo;
}

els.input.addEventListener("input", () => {
  autosize();
  updateControls();
});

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
  if (busy || !currentVideoId) return;
  threads.get(currentVideoId)?.remove();
  threads.delete(currentVideoId);
  showThread(getThread(currentVideoId));
  els.input.focus();
});

// the ONLY way the panel closes (besides the toolbar icon)
els.close.addEventListener("click", () => window.close());

/* ─────────── Start ─────────── */

chrome.windows.getCurrent().then((win) => {
  myWindowId = win.id;
  refreshActiveTab();
});
updateControls();