<p align="center">
  <img src="docs/varuna-logo.png" alt="Varuna logo" width="96">
</p>

<h1 align="center">Varuna</h1>

<p align="center">
  <b>Chat with any YouTube video or PDF, with answers grounded only in its content.</b><br>
  A RAG system with streaming answers, a semantic cache and a Chrome side panel.
</p>

<p align="center">
  <img alt="Python" src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white">
  <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-streaming-009688?logo=fastapi&logoColor=white">
  <img alt="LangChain" src="https://img.shields.io/badge/LangChain-LCEL-1C3C3C?logo=langchain&logoColor=white">
  <img alt="Redis" src="https://img.shields.io/badge/Redis-semantic%20cache-DC382D?logo=redis&logoColor=white">
  <img alt="Chrome" src="https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white">
</p>

![Varuna side panel: welcome screen, add-source menu, PDF upload and a cited PDF answer](docs/varuna-overview.png)

> Varuna was previously called **AskTube** (v1: YouTube-only popup). v2 adds PDF chat, streaming, a semantic cache and a redesigned side panel.

---

## Features

**Two kinds of sources, one chat**
- **YouTube videos:** the panel detects the video in the current tab automatically.
- **PDFs:** click **＋ → Upload PDF** or drag a file onto the panel (up to 3 per chat, 20 MB each).
- **You choose the source.** Each source is a chip above the input; tap one to choose what answers the next question. Every answer is labeled with the source it came from.

**Grounded, cited answers**
- Video answers cite timestamps like `12:40`. **Click a timestamp to jump the video to that moment.**
- PDF answers cite pages like `p. 7`.
- If the answer isn't in the source, Varuna says *"I don't know based on the provided transcript"* instead of guessing.

**Fast**
- **Token streaming:** answers start appearing in about a second and type out smoothly.
- **Semantic cache:** repeated *or reworded* questions ("give me a 5 point summary" ≈ "summarize in 5 points") are answered from Redis without calling the LLM.
- **Index once:** each video or PDF is chunked and embedded only the first time it's used.

**Side-panel UX**
- Stays open while you browse (unlike a popup), follows tab and video changes, and keeps a separate chat per video.
- Stop button, copy button, suggested questions, upload progress rings, dark and light themes, and reduced-motion support.

<p align="center">
  <img src="docs/varuna-themes.png" alt="Dark and light themes" width="560">
</p>

---

## Architecture

```mermaid
flowchart LR
    subgraph EXT["Chrome extension (side panel)"]
        UI["sidepanel.js<br/>sources · chat · streaming UI"]
    end

    subgraph API["FastAPI backend"]
        ASK["POST /ask<br/>(video)"]
        UP["POST /upload<br/>(PDF)"]
        ASKDOC["POST /ask-doc<br/>(PDF)"]
    end

    subgraph RAG["RAG pipelines (LangChain LCEL)"]
        VID["rag_pipeline.py<br/>transcript → chunks"]
        DOC["rag_tool2.py<br/>PDF → chunks"]
        RET["Retriever<br/>(MMR / similarity)"]
        LLM["Gemini Flash-Lite"]
    end

    YT[("YouTube<br/>transcripts")]
    CH[("ChromaDB<br/>one collection per<br/>video / document")]
    RD[("Redis<br/>semantic cache")]
    EMB["all-MiniLM-L6-v2<br/>embeddings"]

    UI -- "question" --> ASK
    UI -- "PDF file" --> UP
    UI -- "question" --> ASKDOC
    ASK <--> RD
    ASKDOC <--> RD
    ASK --> VID
    UP --> DOC
    ASKDOC --> RET
    VID --> YT
    VID --> EMB --> CH
    DOC --> EMB
    ASK --> RET
    RET --> CH
    RET --> LLM
    LLM -- "streamed tokens" --> UI
```

### What happens when you ask a question

```mermaid
sequenceDiagram
    participant U as Side panel
    participant A as FastAPI /ask
    participant C as Redis cache
    participant V as Chroma
    participant L as LLM

    U->>A: { video_id, question }
    A->>C: exact key lookup (SHA-256 of normalized question)
    alt exact hit
        C-->>A: saved answer
    else miss
        A->>C: semantic lookup (cosine similarity ≥ 0.85, same video)
    end
    alt cache hit
        A-->>U: stream saved answer word by word
    else cache miss
        A->>V: index the video if new, then retrieve top chunks
        V-->>A: context with timestamps
        A->>L: prompt + context
        L-->>A: tokens
        A-->>U: stream tokens as they arrive
        A->>C: save the answer + question embedding (TTL)
    end
```

---

## How it works

1. **Ingestion:** video transcripts come from `youtube-transcript-api` (Hindi or English) with `[m:ss]` timestamps kept in the text; PDFs are read page by page with `PyPDFLoader`.
2. **Chunking:**
   - Video: LangChain's `SemanticChunker` splits where the topic changes (percentile breakpoints, `min_chunk_size=300`), then a `RecursiveCharacterTextSplitter` (1000 chars, 100 overlap) **caps the chunk size**. Without the cap, long videos produced huge chunks and requests far above the LLM provider's token limit.
   - PDF: `RecursiveCharacterTextSplitter` (1000 / 100), and each chunk keeps its page number.
3. **Embedding & storage:** `sentence-transformers/all-MiniLM-L6-v2` vectors in **ChromaDB, one collection per video or document**. PDFs are identified by a **SHA-256 hash of their content**, so re-uploading the same file reuses its existing index.
4. **Retrieval:** MMR for transcripts (spoken content repeats itself, so MMR picks relevant *and* diverse chunks), similarity search for PDFs. The context sent to the LLM is capped at 6,000 characters.
5. **Generation:** the LLM answers **only** from the retrieved context and cites timestamps or pages, with an explicit "I don't know" fallback.
6. **Streaming:** FastAPI `StreamingResponse` sends tokens as they're generated; the panel reads the stream and types it out smoothly, even when the provider sends large chunks.
7. **Caching:** answers are stored in Redis with the question's embedding. An exact hash match is tried first (fast), then a **semantic match** against saved questions for the same source. Empty and "I don't know" answers are never cached.

---

## Performance

Latency was traced with **LangSmith** and split into *time to first token* and *generation time* to find the bottleneck.

| Stage | Finding |
|---|---|
| Retrieval + prompt building | ~0.5 s (not the bottleneck) |
| LLM, before | 15–29 s before the first token, and minutes in the worst case |
| Cause | Default model "thinking" before answering + silent client retries on rate limits |
| Fix | Gemini Flash-Lite (minimal thinking), `max_retries=1`, `timeout=30`, capped context |
| **LLM, after** | **~1.0–2.5 s end to end** |
| Cache hit | No LLM call at all |

---

## Evaluation

Measured with **RAGAS**, using an LLM as the judge (temperature 0, separate from the answer model), on a test set of transcript-grounded questions:

| Metric | Score |
|---|---|
| Faithfulness | 0.97 |
| Answer relevancy | 0.91 |

**Faithfulness** checks that answers are supported by the retrieved context (no hallucination). **Answer relevancy** checks that answers address the question.

*These scores were measured on the v1 pipeline (Groq `gpt-oss-120b`, video only). Re-running them on the v2 model and on PDF questions is a planned next step. The judge and generator come from the same model family, which can introduce mild self-evaluation bias.*

---

## Tech stack

| Layer | Tools |
|---|---|
| Orchestration | LangChain (LCEL / Runnables) |
| LLM | Google Gemini Flash-Lite (`langchain-google-genai`) |
| Embeddings | HuggingFace `sentence-transformers/all-MiniLM-L6-v2` |
| Chunking | `SemanticChunker` + `RecursiveCharacterTextSplitter` |
| Vector store | ChromaDB (per-video / per-document collections) |
| Cache | Redis (exact + semantic matching, TTL) |
| Backend | FastAPI, Pydantic, `StreamingResponse` |
| Observability | LangSmith tracing |
| Evaluation | RAGAS |
| Frontend | Chrome extension (Manifest V3 side panel, vanilla JS) |
| Infra | Docker (API image + Redis container) |

---

## Project structure

```
youtube-rag-chatbot/
├── main.py              # FastAPI app: /ask (video, streaming)
├── rag_pipeline.py      # Video RAG: transcript → chunks → Chroma → chain
├── rag_tool2.py         # PDF RAG: /upload, /ask-doc
├── cache_layer.py       # Redis cache: exact + semantic matching
├── schema.py            # Pydantic request/response models
├── chatbot_backend.py
├── evaluate.py          # RAGAS evaluation
├── Toolkit/
│   └── tools.py
├── Testing_scripts/     # latency and pipeline experiments
├── Dockerfile
├── requirements.txt
└── extension/
    ├── manifest.json
    ├── background.js    # opens the side panel from the toolbar icon
    ├── sidepanel.html   # UI + styles (dark / light)
    ├── sidepanel.js     # sources, streaming, uploads, citations
    └── icons/           # varuna-16/32/48/128.png, varuna-logo.png
```

---

## Setup

### 1. Backend

```bash
git clone https://github.com/sanket012pandey/youtube-rag-chatbot.git
cd youtube-rag-chatbot
pip install -r requirements.txt
```

Create a `.env` file:

```env
GOOGLE_API_KEY=your_gemini_key
HUGGINGFACEHUB_API_TOKEN=your_hf_token
# optional, for tracing
LANGSMITH_API_KEY=your_langsmith_key
LANGSMITH_TRACING=true
```

Start Redis and the API:

```bash
docker run -d --name redis -p 6379:6379 redis
uvicorn main:app --reload
```

API docs: `http://127.0.0.1:8000/docs`

### 2. Docker (API)

```bash
docker build -t varuna-api .
docker run -p 8000:8000 --env-file .env varuna-api
```

When the API runs in Docker, point it at Redis by host name (e.g. `host.docker.internal` on Windows/macOS) instead of `127.0.0.1`.

### 3. Chrome extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder.
3. Pin Varuna from the puzzle-piece menu, open any YouTube video, and click the Varuna icon.

---

## Design decisions

- **Side panel instead of a popup:** a popup closes whenever it loses focus; a side panel stays open while you watch and follows video changes.
- **One source per question, chosen by the user:** keeps answers and citations unambiguous and the backend simple (separate `/ask` and `/ask-doc`).
- **Semantic chunking with a size cap:** topic-based boundaries keep explanations intact, and the cap keeps every request within the LLM's token limits.
- **Two-step cache lookup:** an exact hash check costs one Redis read; the embedding-based check only runs on a miss.
- **Content-hash document IDs:** the same PDF is never indexed twice, whatever its file name.
- **Measure before optimizing:** LangSmith traces showed the delay was before the first token, not in retrieval or generation, which pointed to model thinking and retries rather than prompt size.

## Known limitations

- `youtube-transcript-api` is often blocked from cloud server IPs, so the backend works best on a local machine or behind a proxy.
- Scanned (image-only) PDFs have no extractable text and aren't supported yet.
- The semantic cache threshold (0.85) can match questions that differ in one detail (e.g. "3 points" vs "5 points"); raising it trades hit rate for precision.

---

## Author

**Sanket Pandey** · [LinkedIn](https://www.linkedin.com/in/sanket-pandey-821a6634b/) · [GitHub](https://github.com/sanket012pandey)