# MakerMind NoteAI

**Offline-first AI notebook** with pressure-sensitive stylus ink, meeting audio recording, local multilingual Whisper transcription, and multimodal AI summaries.  
Designed for **Huawei MatePad + M-Pencil** and modern tablets.

**Version:** v0.3.0

## Live Demo

https://kamer79.github.io/MakerMind-NoteAI/

> **GitHub Pages setup note:** In your repository **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions** so pushes to `main` automatically build and deploy the Vite + TypeScript PWA bundle.

## What's New in v0.3.0

- **Vector Stylus Ink Engine**:
  - True dynamic mid-stroke pressure sensitivity + coalesced high-frequency pointer sampling for M-Pencil
  - Lossless screen rotation & resizing (no more wiped drawings on rotate or keyboard open!)
  - Fixed highlighter rendering (single-pass multiply compositing—never muddies or turns opaque)
  - Separate ink and paper layers (eraser never erases paper lines)
  - **Stylus-Only Mode** (M-Pencil writes, finger pans) + two-finger pinch-to-zoom & palm rejection
  - Multi-page notebooks, Undo / Redo, and Ruled / Grid / Dot / Blank paper templates
- **Reliable IndexedDB Storage**:
  - Replaces 5 MB `localStorage` with `IndexedDB` (`idb`) for notes, vector strokes, thumbnails, and audio clips
  - Automatic migration of existing v0.2 `localStorage` notes on first load
  - Debounced autosave + background/tab-hide flush
  - Full backup Export & Import (`.json`), Markdown (`.md`), and high-res Page `.png` export
- **Non-Blocking Offline Speech & AI**:
  - Meeting audio clips are saved to IndexedDB immediately before transcription and support playback/retry
  - Microphone hardware tracks are released immediately on stop
  - Multilingual Whisper (`@huggingface/transformers` v3) runs inside a **Web Worker** with browser model caching and a pre-download button in Settings
  - Append-only timestamped transcripts (never overwrites existing notes)
  - Built-in **100% offline extractive + action-item summarizer**, plus optional **BYOK** Google Gemini (`gemini-helium` multimodal vision reading both handwriting + transcript), OpenAI-compatible, or local Ollama endpoints
- **Installable PWA**:
  - Workbox service worker via `vite-plugin-pwa`, valid 192/512/maskable PNG icons, light & dark themes, and portrait drawer layout

## How to Use on MatePad

1. Open the live URL in Huawei Browser / Chrome / Edge and tap **Add to Home Screen / Install**.
2. Open **Settings → Offline Speech Recognition** while on Wi-Fi and tap **Download Model for Offline Use** so Whisper is cached locally.
3. Create a note, toggle **Stylus** mode in the toolbar for palm-free M-Pencil writing, and tap **Record** during meetings.
4. Optionally add a Gemini or OpenAI/Ollama key in **Settings** to enable multimodal handwriting + transcript summaries.

## Local Development

```bash
npm install
npm run dev       # Start Vite dev server
npm run typecheck # Run strict TypeScript check
npm test          # Run Vitest unit tests
npm run build     # Build production PWA bundle to dist/
```

## Version History

- **v0.3.0** – Vite + TypeScript modular architecture, IndexedDB storage, vector M-Pencil ink engine (dynamic pressure, undo/redo, multi-page, templates, zoom/pan), Web Worker multilingual Whisper, offline + BYOK multimodal AI summarization, Workbox PWA & CI/CD
- **v0.2.0** – Home page, pen tools, Settings, autosave on close
- **v0.1.0** – Initial baseline (canvas + recording + basic save)

## License

[MIT](./LICENSE)