const API_URL = "http://127.0.0.1:8000/ask";

let currentVideoId = null;

const statusEl = document.getElementById("video-status");
const chatEl = document.getElementById("chat");
const questionEl = document.getElementById("question");
const askBtn = document.getElementById("ask-btn");
const emptyHint = document.getElementById("empty-hint");

// Step 1: Detect the current tab's YouTube video ID
chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const url = tabs[0]?.url || "";
  const match = url.match(/[?&]v=([a-zA-Z0-9_-]{11})/);

  if (match) {
    currentVideoId = match[1];
    statusEl.textContent = `Connected · ${currentVideoId}`;
    statusEl.classList.add("connected");
  } else {
    statusEl.textContent = "Not a YouTube video page. Open a video first.";
    statusEl.classList.add("error");
    askBtn.disabled = true;
    questionEl.disabled = true;
  }
});

// Draw bot text inside a bubble, turning [4:07] into chips
function renderBotText(div, text) {
  div.textContent = "";                     // clear old content, then redraw
  const parts = text.split(/(\[\d{1,2}:\d{2}(?::\d{2})?\])/g);
  parts.forEach((part) => {
    if (/^\[\d{1,2}:\d{2}(?::\d{2})?\]$/.test(part)) {
      const chip = document.createElement("span");
      chip.className = "ts";
      chip.textContent = part.replace(/[\[\]]/g, "");
      div.appendChild(chip);
    } else if (part) {
      div.appendChild(document.createTextNode(part));
    }
  });
}

// Step 2: Add a message bubble to the chat area
function addMessage(text, type) {
  if (emptyHint && emptyHint.parentNode) emptyHint.remove();

  const div = document.createElement("div");
  div.className = `msg ${type}`;

  if (type === "bot") {
    renderBotText(div, text);
  } else {
    div.textContent = text;
  }

  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return div;
}

// Step 3: Ask the API (streaming with smooth typing)
async function askQuestion() {
  const question = questionEl.value.trim();
  if (!question || !currentVideoId) return;

  addMessage(question, "user");
  questionEl.value = "";
  askBtn.disabled = true;

  const loadingMsg = addMessage("Thinking", "loading");

  // 3a. Send the request
  let response;
  try {
    response = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        video_id: currentVideoId,
        question: question,
      }),
    });
  } catch (e) {
    // only real network failures land here
    console.error("Network error:", e);
    loadingMsg.remove();
    addMessage("Could not reach the API. Is the server running on port 8000?", "bot");
    askBtn.disabled = false;
    return;
  }

  // 3b. Server returned an error (e.g. 400 no transcript) -> still JSON
  if (!response.ok) {
    loadingMsg.remove();
    const err = await response.json().catch(() => ({}));
    addMessage(`Error: ${err.detail || response.statusText}`, "bot");
    askBtn.disabled = false;
    return;
  }

  // 3c. Stream the answer with a smooth typing effect
  let botMsg = null;      // bubble is created only when first text arrives
  let received = "";      // all text received from the server so far
  let shown = 0;          // how many characters are on screen
  let streamDone = false;

  // typing loop: reveals text gradually, however big the chunks are
  const typer = setInterval(() => {
    if (shown < received.length) {
      if (!botMsg) {                          // first text -> swap "Thinking" for bubble
        loadingMsg.remove();
        botMsg = addMessage("", "bot");
      }
      const behind = received.length - shown;
      shown += Math.max(2, Math.ceil(behind / 20));   // type faster if far behind
      renderBotText(botMsg, received.slice(0, shown));
      chatEl.scrollTop = chatEl.scrollHeight;
    } else if (streamDone) {
      clearInterval(typer);
      if (!botMsg) {                          // server sent nothing at all
        loadingMsg.remove();
        addMessage("No answer received. Please try again.", "bot");
      }
      askBtn.disabled = false;
      questionEl.focus();
    }
  }, 20);

  // read the stream in the background; the typer shows it
  try {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
  } catch (e) {
    console.error("Stream error:", e);
    received += "\n\n[The answer was interrupted. Please try again.]";
  } finally {
    streamDone = true;
  }
}

askBtn.addEventListener("click", askQuestion);
questionEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") askQuestion();
});