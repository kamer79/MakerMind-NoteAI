import './styles/main.css';
import { registerSW } from 'virtual:pwa-register';
import {
  DEFAULT_SETTINGS,
  createBlankNote,
  createBlankPage,
  createId,
  type AiProvider,
  type AppSettings,
  type AudioClip,
  type InkTool,
  type Note,
  type PaperTemplate,
  type WhisperModelId,
} from './types';
import {
  clearAllData,
  deleteAudioClip,
  deleteNote,
  getAudioClipsForNote,
  getNote,
  getSettings,
  getStorageStats,
  listNotes,
  migrateLegacyLocalStorage,
  saveAudioClip,
  saveNote,
  saveSettings,
} from './storage/db';
import {
  buildExportBundle,
  buildNoteMarkdown,
  parseImportedJson,
  triggerFileDownload,
} from './storage/exportImport';
import { InkEngine } from './ink/inkEngine';
import { MeetingRecorder, formatDuration } from './audio/recorder';
import { whisperClient } from './ai/whisperClient';
import { generateSummary } from './ai/summarizer';
import { icons } from './ui/icons';
import { attachLightDismissFallback, showConfirmDialog, showToast } from './ui/dialogs';

type ViewName = 'home' | 'editor' | 'settings';
type HomeFilter = 'all' | 'audio';
type SidebarTab = 'notes' | 'summary';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let settings: AppSettings = { ...DEFAULT_SETTINGS };
let currentNote: Note | null = null;
let currentClips: AudioClip[] = [];
let clipObjectUrls: string[] = [];
let activeView: ViewName = 'home';
let homeFilter: HomeFilter = 'all';
let activeSidebarTab: SidebarTab = 'notes';
let isSidebarOpen = false;
let currentInkColor = '#1A1F2E';
let currentInkSize = 4;
let autosaveTimer: number | null = null;
let isDirty = false;
let isTranscribing = false;
let isSummarizing = false;
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let applyPendingUpdate: ((reloadPage?: boolean) => Promise<void>) | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;
let updateAvailable = false;
let lastUpdateCheckAt = 0;

const recorder = new MeetingRecorder();
let inkEngine: InkEngine | null = null;

// ========== DOM HELPERS ==========
function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required DOM element #${id}`);
  return node as T;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRelativeDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function closePopover(id: string): void {
  const pop = document.getElementById(id) as (HTMLElement & { hidePopover?: () => void }) | null;
  if (!pop) return;
  if (typeof pop.hidePopover === 'function') {
    try {
      if (pop.matches(':popover-open')) pop.hidePopover();
    } catch {
      // ignore if already closed
    }
  } else {
    pop.classList.remove(':popover-open');
  }
}

function setupPopoverFallback(): void {
  if (Object.hasOwn(HTMLElement.prototype, 'popover')) return;
  document.querySelectorAll<HTMLButtonElement>('[popovertarget]').forEach((btn) => {
    const targetId = btn.getAttribute('popovertarget');
    if (!targetId) return;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const pop = document.getElementById(targetId);
      if (!pop) return;
      const willOpen = !pop.classList.contains(':popover-open');
      document.querySelectorAll('[popover]').forEach((p) => p.classList.remove(':popover-open'));
      if (willOpen) pop.classList.add(':popover-open');
    });
  });
  document.addEventListener('click', (ev) => {
    const target = ev.target as Node;
    document.querySelectorAll('[popover].\\:popover-open').forEach((pop) => {
      if (!pop.contains(target)) pop.classList.remove(':popover-open');
    });
  });
}

function applyTheme(): void {
  document.documentElement.dataset.theme = settings.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', settings.theme === 'light' ? '#ffffff' : '#14171c');
  }
  const themeBtn = el<HTMLButtonElement>('themeToggleBtn');
  themeBtn.innerHTML = settings.theme === 'dark' ? icons.sun : icons.moon;
}

function updateActiveInkPreview(): void {
  const dot = el('activeSizePreview');
  const px = Math.min(14, Math.max(4, Math.round(currentInkSize * 1.15 + 2)));
  dot.style.width = `${px}px`;
  dot.style.height = `${px}px`;
  dot.style.background = currentInkColor;
}

function mountStaticIcons(): void {
  el('installAppBtn').innerHTML = `${icons.download}<span class="hide-narrow">Install</span>`;
  el('importJsonBtn').innerHTML = icons.upload;
  el('openSettingsBtn').innerHTML = icons.settings;
  el('newNoteBtn').innerHTML = `${icons.plus}<span>New Note</span>`;
  el('searchIconSlot').innerHTML = icons.search;

  el('backToHomeBtn').innerHTML = icons.back;
  el('prevPageBtn').innerHTML = icons.chevronLeft;
  el('nextPageBtn').innerHTML = icons.chevronRight;
  el('addPageBtn').innerHTML = icons.plus;
  el('toggleSidebarBtn').innerHTML = `${icons.sparkles}<span class="hide-narrow">AI &amp; Notes</span>`;
  el('moreMenuBtn').innerHTML = icons.more;
  el('closeSidebarBtn').innerHTML = icons.close;

  el('menuExportBtn').innerHTML = `${icons.download}<span>Export Note…</span>`;
  el('clearPageBtn').innerHTML = `${icons.trash}<span>Clear Current Page</span>`;

  el('toolPenBtn').innerHTML = icons.pen;
  el('toolHighlighterBtn').innerHTML = icons.highlighter;
  el('toolEraserBtn').innerHTML = icons.eraser;
  el('undoBtn').innerHTML = icons.undo;
  el('redoBtn').innerHTML = icons.redo;
  el('stylusOnlyBtn').innerHTML = icons.stylus;

  el('zoomOutBtn').innerHTML = icons.zoomOut;
  el('zoomInBtn').innerHTML = icons.zoomIn;

  el('copyTranscriptBtn').innerHTML = `${icons.copy}<span>Copy</span>`;
  el('copySummaryBtn').innerHTML = `${icons.copy}<span>Copy</span>`;
  el('summarizeBtn').innerHTML = `${icons.sparkles}<span>Generate Summary</span>`;

  el('settingsBackBtn').innerHTML = icons.back;
  el('preloadWhisperBtn').innerHTML = `${icons.cloudDownload}<span>Download Model</span>`;
  el('exportAllBtn').innerHTML = `${icons.download}<span>Export All</span>`;
  el('settingsImportBtn').innerHTML = `${icons.upload}<span>Import</span>`;

  renderRecordButton(false, 0);
  updateActiveInkPreview();
}

function renderRecordButton(recording: boolean, elapsedMs: number): void {
  const btn = el<HTMLButtonElement>('recordBtn');
  btn.classList.toggle('recording', recording);
  if (recording) {
    btn.innerHTML = `<span class="rec-dot"></span>${icons.stop}<span class="rec-timer">${formatDuration(elapsedMs)}</span>`;
  } else {
    btn.innerHTML = `${icons.mic}<span class="hide-narrow">Record</span>`;
  }
}

// ========== VIEW NAVIGATION ==========
async function showView(view: ViewName): Promise<void> {
  activeView = view;
  el('homeView').classList.toggle('active', view === 'home');
  el('editorView').classList.toggle('active', view === 'editor');
  el('settingsView').classList.toggle('active', view === 'settings');

  if (view === 'home') {
    await renderHomeLibrary();
  } else if (view === 'settings') {
    await renderSettingsView();
  }
}

// ========== HOME LIBRARY ==========
async function renderHomeLibrary(): Promise<void> {
  const notes = await listNotes();
  const query = el<HTMLInputElement>('noteSearchInput').value.trim().toLowerCase();

  let filtered = notes;
  if (homeFilter === 'audio') {
    filtered = filtered.filter((n) => n.audioClipIds.length > 0);
  }
  if (query) {
    filtered = filtered.filter(
      (n) =>
        n.title.toLowerCase().includes(query) ||
        n.transcript.toLowerCase().includes(query) ||
        n.summary.toLowerCase().includes(query)
    );
  }

  el('libraryCountLabel').textContent = `${filtered.length} ${filtered.length === 1 ? 'note' : 'notes'}`;

  const grid = el('notesGrid');
  grid.textContent = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h2 = document.createElement('h2');
    h2.textContent = query
      ? 'No matching notes'
      : homeFilter === 'audio'
        ? 'No recorded meetings yet'
        : 'Ready for your first note';
    const p = document.createElement('p');
    p.textContent = query
      ? 'Try a different title or keyword.'
      : homeFilter === 'audio'
        ? 'Open any note and tap Record to capture audio with local Whisper transcription.'
        : 'Write naturally with your M-Pencil, record meetings offline, and summarize with AI.';
    empty.append(h2, p);

    if (!query && homeFilter === 'all') {
      const cta = document.createElement('button');
      cta.type = 'button';
      cta.className = 'btn btn-primary';
      cta.innerHTML = `${icons.plus}<span>New Note</span>`;
      cta.addEventListener('click', () => void openNewNote());
      empty.appendChild(cta);
    }

    grid.appendChild(empty);
    return;
  }

  for (const note of filtered) {
    const card = document.createElement('article');
    card.className = 'note-card';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'note-card-open';
    openBtn.setAttribute('aria-label', `Open note ${note.title || 'Untitled Note'}`);
    openBtn.addEventListener('click', () => void openExistingNote(note.id));

    const thumb = document.createElement('div');
    thumb.className = 'note-thumb';

    if (note.thumbnailDataUrl) {
      const img = document.createElement('img');
      img.src = note.thumbnailDataUrl;
      img.alt = '';
      img.loading = 'lazy';
      thumb.appendChild(img);
    } else {
      const placeholder = document.createElement('div');
      placeholder.className = 'note-thumb-placeholder';
      placeholder.textContent =
        note.transcript.trim().slice(0, 120) ||
        note.summary.trim().slice(0, 120) ||
        '';
      thumb.appendChild(placeholder);
    }

    const badges = document.createElement('div');
    badges.className = 'note-badges';
    if (note.pages.length > 1) {
      const pageBadge = document.createElement('span');
      pageBadge.className = 'badge-pill';
      pageBadge.textContent = `${note.pages.length}p`;
      badges.appendChild(pageBadge);
    }
    if (note.audioClipIds.length > 0) {
      const audioBadge = document.createElement('span');
      audioBadge.className = 'badge-pill';
      audioBadge.innerHTML = `${icons.audioWave}<span>${note.audioClipIds.length}</span>`;
      badges.appendChild(audioBadge);
    }
    if (badges.childElementCount > 0) {
      thumb.appendChild(badges);
    }

    const body = document.createElement('div');
    body.className = 'note-card-body';

    const title = document.createElement('div');
    title.className = 'note-card-title';
    title.textContent = note.title || 'Untitled Note';

    const snippet = document.createElement('div');
    snippet.className = 'note-card-snippet';
    const rawSnippet = note.summary.trim() || note.transcript.trim();
    snippet.textContent = rawSnippet
      ? rawSnippet.replace(/[#*_`>-]+/g, ' ').replace(/\s+/g, ' ').trim()
      : 'Handwritten note';

    body.append(title, snippet);
    openBtn.append(thumb, body);

    const footer = document.createElement('div');
    footer.className = 'note-card-footer';

    const dateEl = document.createElement('span');
    dateEl.className = 'note-card-date';
    dateEl.textContent = formatRelativeDate(note.updatedAt);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn icon-btn-sm';
    delBtn.innerHTML = icons.trash;
    delBtn.setAttribute('aria-label', `Delete ${note.title || 'Untitled Note'}`);
    delBtn.title = 'Delete note';
    delBtn.addEventListener('click', async () => {
      const confirmed = await showConfirmDialog({
        title: 'Delete Note',
        message: `Permanently delete "${note.title || 'Untitled Note'}" and its audio recordings?`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!confirmed) return;
      await deleteNote(note.id);
      showToast('Note deleted', 'info');
      await renderHomeLibrary();
    });

    footer.append(dateEl, delBtn);
    card.append(openBtn, footer);
    grid.appendChild(card);
  }
}

// ========== EDITOR WORKSPACE ==========
function setSaveState(state: 'saved' | 'saving'): void {
  const pill = el('saveStatePill');
  const label = el('saveStateLabel');
  pill.classList.toggle('saving', state === 'saving');
  pill.title = state === 'saving' ? 'Saving…' : 'Saved locally';
  label.textContent = state === 'saving' ? 'Saving' : 'Saved';
}

function scheduleAutosave(): void {
  if (!currentNote) return;
  isDirty = true;
  setSaveState('saving');
  if (autosaveTimer !== null) clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => {
    void flushCurrentNoteSave();
  }, 850);
}

async function flushCurrentNoteSave(): Promise<void> {
  if (autosaveTimer !== null) {
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }
  if (!currentNote) return;

  if (inkEngine) {
    const activePage = currentNote.pages[currentNote.activePageIndex];
    if (activePage) {
      activePage.strokes = inkEngine.getStrokes();
    }
    if (currentNote.activePageIndex === 0) {
      currentNote.thumbnailDataUrl = inkEngine.generateThumbnail(360);
    }
  }
  currentNote.title = el<HTMLInputElement>('noteTitleInput').value.trim() || 'Untitled Note';
  currentNote.transcript = el<HTMLTextAreaElement>('transcriptInput').value;
  currentNote.summary = el<HTMLTextAreaElement>('summaryInput').value;

  try {
    currentNote = await saveNote(currentNote);
    isDirty = false;
    setSaveState('saved');
  } catch (err) {
    showToast(
      err instanceof Error ? `Save failed: ${err.message}` : 'Failed to save note.',
      'error'
    );
  }
}

function updatePageNavigationUi(): void {
  if (!currentNote) return;
  const idx = currentNote.activePageIndex;
  const total = currentNote.pages.length;
  el('pageCounterLabel').textContent = `${idx + 1} / ${total}`;
  el<HTMLButtonElement>('prevPageBtn').disabled = idx <= 0;
  el<HTMLButtonElement>('nextPageBtn').disabled = idx >= total - 1;
}

function updateTemplateChipsUi(template: PaperTemplate): void {
  document.querySelectorAll<HTMLButtonElement>('[data-template]').forEach((chip) => {
    const active = chip.dataset.template === template;
    chip.classList.toggle('active', active);
    chip.setAttribute('aria-checked', String(active));
  });
}

function updateSidebarTabUi(): void {
  const isNotes = activeSidebarTab === 'notes';
  el('tabNotesBtn').classList.toggle('active', isNotes);
  el('tabNotesBtn').setAttribute('aria-selected', String(isNotes));
  el('tabSummaryBtn').classList.toggle('active', !isNotes);
  el('tabSummaryBtn').setAttribute('aria-selected', String(!isNotes));

  el('panelNotes').hidden = !isNotes;
  el('panelSummary').hidden = isNotes;
}

function updateSidebarUi(): void {
  const sidebar = el('editorSidebar') as HTMLElement & { inert: boolean };
  const backdrop = el('sidebarBackdrop');
  const toggleBtn = el<HTMLButtonElement>('toggleSidebarBtn');

  sidebar.classList.toggle('collapsed', !isSidebarOpen);
  sidebar.inert = !isSidebarOpen;
  toggleBtn.classList.toggle('active', isSidebarOpen);
  toggleBtn.setAttribute('aria-expanded', String(isSidebarOpen));
  backdrop.classList.toggle('visible', isSidebarOpen && window.innerWidth <= 960);
}

function updateProviderBadge(): void {
  const badge = el('aiProviderBadge');
  const labels: Record<AiProvider, string> = {
    offline: 'Offline Summarizer',
    gemini: settings.includeHandwritingInAi ? 'Gemini Vision' : 'Gemini',
    openai: 'OpenAI',
    ollama: 'Ollama',
  };
  badge.textContent = labels[settings.aiProvider];
}

function updateStylusToggleUi(): void {
  const btn = el<HTMLButtonElement>('stylusOnlyBtn');
  btn.classList.toggle('toggle-on', settings.stylusOnlyMode);
  btn.setAttribute('aria-pressed', String(settings.stylusOnlyMode));
  inkEngine?.setStylusOnlyMode(settings.stylusOnlyMode);
}

function ensureInkEngine(): InkEngine {
  if (!inkEngine) {
    inkEngine = new InkEngine(el('canvasStage'), el<HTMLCanvasElement>('inkCanvas'), {
      onStrokesChange: (strokes) => {
        if (!currentNote) return;
        const activePage = currentNote.pages[currentNote.activePageIndex];
        if (activePage) {
          activePage.strokes = strokes;
        }
        scheduleAutosave();
      },
      onHistoryChange: (canUndo, canRedo) => {
        el<HTMLButtonElement>('undoBtn').disabled = !canUndo;
        el<HTMLButtonElement>('redoBtn').disabled = !canRedo;
      },
      onZoomChange: (pct) => {
        el('zoomResetBtn').textContent = `${pct}%`;
      },
      getRecordingOffsetMs: () =>
        recorder.isRecording() ? recorder.getElapsedMs() : undefined,
    });
  }
  return inkEngine;
}

async function openNoteInEditor(note: Note): Promise<void> {
  currentNote = note;
  isDirty = false;
  setSaveState('saved');

  el<HTMLInputElement>('noteTitleInput').value = note.title;
  el<HTMLTextAreaElement>('transcriptInput').value = note.transcript;
  el<HTMLTextAreaElement>('summaryInput').value = note.summary;
  updateTemplateChipsUi(note.paperTemplate);

  // Distraction-free paper first on blank notes; open side panel automatically on wide screens when note has text/audio
  const hasSidebarContent =
    note.transcript.trim().length > 0 ||
    note.summary.trim().length > 0 ||
    note.audioClipIds.length > 0;
  isSidebarOpen = window.innerWidth > 1024 && hasSidebarContent;
  activeSidebarTab = 'notes';
  updateSidebarTabUi();
  updateSidebarUi();
  updateProviderBadge();
  updatePageNavigationUi();

  await showView('editor');

  const engine = ensureInkEngine();
  engine.setStylusOnlyMode(settings.stylusOnlyMode);
  engine.setColor(currentInkColor);
  engine.setSize(currentInkSize);
  updateStylusToggleUi();

  const page = note.pages[note.activePageIndex] ?? note.pages[0];
  engine.loadPage(page, note.paperTemplate);

  currentClips = await getAudioClipsForNote(note.id);
  renderAudioClipsList();
}

async function openNewNote(): Promise<void> {
  const note = createBlankNote(settings.defaultTemplate);
  const saved = await saveNote(note);
  await openNoteInEditor(saved);
}

async function openExistingNote(id: string): Promise<void> {
  const note = await getNote(id);
  if (!note) {
    showToast('Note not found.', 'error');
    return;
  }
  await openNoteInEditor(note);
}

async function switchPage(nextIndex: number): Promise<void> {
  if (!currentNote || !inkEngine) return;
  if (nextIndex < 0 || nextIndex >= currentNote.pages.length) return;
  await flushCurrentNoteSave();
  currentNote.activePageIndex = nextIndex;
  inkEngine.loadPage(currentNote.pages[nextIndex], currentNote.paperTemplate);
  updatePageNavigationUi();
  scheduleAutosave();
}

async function addNewPage(): Promise<void> {
  if (!currentNote || !inkEngine) return;
  await flushCurrentNoteSave();
  currentNote.pages.push(createBlankPage());
  currentNote.activePageIndex = currentNote.pages.length - 1;
  inkEngine.loadPage(currentNote.pages[currentNote.activePageIndex], currentNote.paperTemplate);
  updatePageNavigationUi();
  scheduleAutosave();
  showToast(`Page ${currentNote.pages.length} added`, 'info');
}

// ========== AUDIO CLIPS & TRANSCRIPTION ==========
function revokeClipUrls(): void {
  for (const url of clipObjectUrls) {
    URL.revokeObjectURL(url);
  }
  clipObjectUrls = [];
}

function renderAudioClipsList(): void {
  revokeClipUrls();
  const section = el('recordingsSection');
  const list = el('audioClipsList');
  list.textContent = '';

  const count = currentClips.length;
  el('clipsCountHint').textContent = `${count} ${count === 1 ? 'clip' : 'clips'}`;
  section.hidden = count === 0;
  if (count === 0) return;

  for (const [idx, clip] of currentClips.entries()) {
    const item = document.createElement('div');
    item.className = 'clip-item';

    const top = document.createElement('div');
    top.className = 'clip-top';
    top.textContent = `Recording #${idx + 1} · ${formatDuration(clip.durationMs)} · ${formatRelativeDate(clip.createdAt)}`;

    const audio = document.createElement('audio');
    audio.className = 'clip-audio';
    audio.controls = true;
    audio.preload = 'metadata';
    const url = URL.createObjectURL(clip.blob);
    clipObjectUrls.push(url);
    audio.src = url;

    const actions = document.createElement('div');
    actions.className = 'clip-actions';

    const transcribeBtn = document.createElement('button');
    transcribeBtn.type = 'button';
    transcribeBtn.className = 'btn btn-secondary btn-sm';
    transcribeBtn.disabled = isTranscribing;
    transcribeBtn.textContent = clip.transcribed ? 'Re-transcribe' : 'Transcribe';
    transcribeBtn.addEventListener('click', () => void transcribeAudioClip(clip));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn icon-btn-sm';
    delBtn.innerHTML = icons.trash;
    delBtn.setAttribute('aria-label', `Delete recording ${idx + 1}`);
    delBtn.addEventListener('click', async () => {
      await deleteAudioClip(clip.id);
      if (currentNote) {
        currentNote.audioClipIds = currentNote.audioClipIds.filter((cid) => cid !== clip.id);
        scheduleAutosave();
      }
      currentClips = currentClips.filter((c) => c.id !== clip.id);
      renderAudioClipsList();
      showToast('Recording removed', 'info');
    });

    actions.append(transcribeBtn, delBtn);
    item.append(top, audio, actions);
    list.appendChild(item);
  }
}

async function handleRecordToggle(): Promise<void> {
  if (!currentNote) return;

  if (!recorder.isRecording()) {
    try {
      await recorder.start({
        onTick: (elapsed) => renderRecordButton(true, elapsed),
      });
      renderRecordButton(true, 0);
      showToast('Recording meeting audio…', 'info');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Microphone permission is required.',
        'error'
      );
    }
    return;
  }

  try {
    const result = await recorder.stop();
    renderRecordButton(false, 0);

    const clip: AudioClip = {
      id: createId('clip'),
      noteId: currentNote.id,
      createdAt: new Date().toISOString(),
      durationMs: result.durationMs,
      mimeType: result.mimeType,
      blob: result.blob,
      transcribed: false,
    };

    await saveAudioClip(clip);
    currentNote.audioClipIds = [...currentNote.audioClipIds, clip.id];
    currentClips = [...currentClips, clip];
    renderAudioClipsList();
    await flushCurrentNoteSave();

    // Open Notes & Audio tab gently on wide screens so the clip + transcription progress are visible
    if (window.innerWidth > 960) {
      activeSidebarTab = 'notes';
      updateSidebarTabUi();
      isSidebarOpen = true;
      updateSidebarUi();
    }

    showToast('Recording saved — transcribing locally…', 'success');
    void transcribeAudioClip(clip);
  } catch (err) {
    renderRecordButton(false, 0);
    showToast(err instanceof Error ? err.message : 'Failed to stop recording.', 'error');
  }
}

async function transcribeAudioClip(clip: AudioClip): Promise<void> {
  if (isTranscribing || !currentNote) return;
  isTranscribing = true;
  renderAudioClipsList();

  const progressBox = el('whisperProgressBox');
  const progressLabel = el('whisperProgressLabel');
  const progressFill = el('whisperProgressFill');
  progressBox.hidden = false;
  progressLabel.textContent = 'Decoding audio…';
  progressFill.style.width = '12%';

  try {
    const result = await whisperClient.transcribeBlob(
      clip.blob,
      settings.whisperModel,
      settings.whisperLanguage,
      (ev) => {
        if (ev.status === 'decoding') {
          progressLabel.textContent = 'Decoding audio…';
          progressFill.style.width = '15%';
        } else if (ev.status === 'progress' && typeof ev.progress === 'number') {
          progressLabel.textContent = `Downloading model (${ev.file ?? 'weights'}): ${ev.progress}%`;
          progressFill.style.width = `${Math.max(15, Math.min(92, ev.progress))}%`;
        } else if (ev.status === 'transcribing') {
          progressLabel.textContent = 'Transcribing in background…';
          progressFill.style.width = '95%';
        }
      }
    );

    const text = result.text.trim();
    if (text) {
      const stamp = new Date(clip.createdAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      const transcriptEl = el<HTMLTextAreaElement>('transcriptInput');
      const existing = transcriptEl.value.trim();
      const entry = `[${stamp}] ${text}`;
      transcriptEl.value = existing ? `${existing}\n\n${entry}` : entry;
      clip.transcribed = true;
      await saveAudioClip(clip);
      scheduleAutosave();
      showToast('Transcription added to note', 'success');
    } else {
      showToast('No speech detected — audio clip stays saved.', 'info');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Whisper failed.';
    showToast(`Transcription error (${msg}). Audio saved for retry.`, 'error');
  } finally {
    isTranscribing = false;
    progressBox.hidden = true;
    progressFill.style.width = '0%';
    renderAudioClipsList();
  }
}

// ========== AI SUMMARIZATION ==========
async function handleSummarize(): Promise<void> {
  if (!currentNote || isSummarizing) return;

  const transcript = el<HTMLTextAreaElement>('transcriptInput').value.trim();
  const hasInk = inkEngine?.hasVisibleInk() ?? false;
  const canUseVision =
    settings.aiProvider !== 'offline' && settings.includeHandwritingInAi && hasInk;

  if (transcript.length < 15 && !canUseVision) {
    showToast('Add a short transcript first (or enable Vision AI in Settings).', 'info');
    return;
  }

  isSummarizing = true;
  const btn = el<HTMLButtonElement>('summarizeBtn');
  btn.disabled = true;
  btn.innerHTML = `${icons.sparkles}<span>Summarizing…</span>`;

  try {
    const pagePngDataUrl = canUseVision ? inkEngine?.exportPagePngDataUrl(1.0) : undefined;
    const result = await generateSummary({
      title: el<HTMLInputElement>('noteTitleInput').value.trim() || currentNote.title,
      transcript,
      pagePngDataUrl,
      settings,
    });

    el<HTMLTextAreaElement>('summaryInput').value = result.summary;
    scheduleAutosave();
    showToast(
      result.usedHandwritingVision
        ? `Summary ready (${result.providerUsed} + handwriting)`
        : `Summary ready (${result.providerUsed})`,
      'success'
    );
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Could not generate summary.', 'error');
  } finally {
    isSummarizing = false;
    btn.disabled = false;
    btn.innerHTML = `${icons.sparkles}<span>Generate Summary</span>`;
  }
}

// ========== EXPORT & IMPORT ==========
function sanitizeFilename(name: string): string {
  return (
    (name || 'MakerMind-Note')
      .replace(/[^a-zA-Z0-9\u0600-\u06FF _-]+/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 60) || 'MakerMind-Note'
  );
}

async function exportCurrentNoteAsJson(): Promise<void> {
  if (!currentNote) return;
  await flushCurrentNoteSave();
  const bundle = buildExportBundle([currentNote]);
  triggerFileDownload(
    `${sanitizeFilename(currentNote.title)}.json`,
    new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
  );
  showToast('Exported JSON backup', 'success');
}

async function exportCurrentNoteAsMarkdown(): Promise<void> {
  if (!currentNote) return;
  await flushCurrentNoteSave();
  const md = buildNoteMarkdown(currentNote);
  triggerFileDownload(
    `${sanitizeFilename(currentNote.title)}.md`,
    new Blob([md], { type: 'text/markdown;charset=utf-8' })
  );
  showToast('Exported Markdown', 'success');
}

function exportCurrentPageAsPng(): void {
  if (!currentNote || !inkEngine) return;
  const dataUrl = inkEngine.exportPagePngDataUrl(2);
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = `${sanitizeFilename(currentNote.title)}-p${currentNote.activePageIndex + 1}.png`;
  a.click();
  showToast('Exported PNG image', 'success');
}

async function exportAllNotesBackup(): Promise<void> {
  const all = await listNotes();
  if (all.length === 0) {
    showToast('No notes to export yet.', 'info');
    return;
  }
  const bundle = buildExportBundle(all);
  const stamp = new Date().toISOString().slice(0, 10);
  triggerFileDownload(
    `MakerMind-NoteAI-Backup-${stamp}.json`,
    new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
  );
  showToast(`Exported ${all.length} notes`, 'success');
}

async function handleImportFile(file: File): Promise<void> {
  try {
    const text = await file.text();
    const notes = parseImportedJson(text);
    for (const note of notes) {
      await saveNote(note);
    }
    showToast(`Imported ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`, 'success');
    if (activeView === 'home') await renderHomeLibrary();
    if (activeView === 'settings') await renderSettingsView();
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Invalid backup file.', 'error');
  }
}

// ========== SETTINGS VIEW ==========
function syncAiProviderFieldVisibility(): void {
  const provider = el<HTMLSelectElement>('settingAiProvider').value as AiProvider;
  el('geminiFields').hidden = provider !== 'gemini';
  el('openaiFields').hidden = provider !== 'openai' && provider !== 'ollama';
  el('handwritingVisionRow').hidden = provider === 'offline';
}

function isStandalonePwa(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

function updatePwaInstallUi(): void {
  const topBtn = el<HTMLButtonElement>('installAppBtn');
  const settingsBtn = el<HTMLButtonElement>('settingsInstallBtn');
  const statusEl = el('pwaInstallStatus');

  if (isStandalonePwa()) {
    topBtn.hidden = true;
    settingsBtn.hidden = true;
    statusEl.textContent = 'Running as installed standalone app.';
    return;
  }

  if (deferredInstallPrompt) {
    topBtn.hidden = false;
    settingsBtn.hidden = false;
    statusEl.textContent = 'Ready to install directly to your home screen.';
  } else {
    topBtn.hidden = true;
    settingsBtn.hidden = true;
    statusEl.textContent =
      'Use browser menu (⋮ → Install app / Add to Home screen) in a normal (non-private) tab.';
  }
}

async function triggerPwaInstall(): Promise<void> {
  if (!deferredInstallPrompt) return;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  await promptEvent.prompt();
  const choice = await promptEvent.userChoice;
  if (choice.outcome === 'accepted') {
    showToast('Installing MakerMind NoteAI…', 'success');
  }
  updatePwaInstallUi();
}

async function refreshAppServiceWorker(): Promise<void> {
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => !k.includes('whisper') && !k.includes('transformers'))
          .map((k) => caches.delete(k))
      );
    }
    showToast('App cache refreshed — reloading…', 'info');
    setTimeout(() => window.location.reload(), 400);
  } catch {
    window.location.reload();
  }
}

function updatePwaUpdateStatusUi(customMessage?: string): void {
  const versionPill = el('appVersionPill');
  versionPill.textContent = `v${__APP_VERSION__}`;

  const statusEl = el('appUpdateStatus');
  const settingsUpdateBtn = el<HTMLButtonElement>('settingsUpdateNowBtn');
  const banner = el('updateBanner');

  settingsUpdateBtn.hidden = !updateAvailable;
  if (updateAvailable) {
    banner.hidden = false;
    statusEl.textContent = `New version downloaded — tap Update Now (current: v${__APP_VERSION__}).`;
    return;
  }

  if (customMessage) {
    statusEl.textContent = customMessage;
    return;
  }

  const checkedText = lastUpdateCheckAt
    ? `Last checked ${new Date(lastUpdateCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : 'Auto-checks on launch & resume';
  statusEl.textContent = `v${__APP_VERSION__} (${__BUILD_TIME__}) · ${checkedText}`;
}

async function checkForAppUpdate(manual = false): Promise<void> {
  if (!swRegistration) {
    if (manual) {
      showToast('Service worker not active yet — try Refresh Cache.', 'info');
    }
    return;
  }
  const now = Date.now();
  // Throttle automatic background checks to once every 2 minutes
  if (!manual && now - lastUpdateCheckAt < 120_000) return;

  if (manual) {
    updatePwaUpdateStatusUi('Checking GitHub Pages for updates…');
  }
  try {
    await swRegistration.update();
    lastUpdateCheckAt = Date.now();
    // Brief wait so any newly found installing worker triggers onNeedRefresh
    if (manual) {
      await new Promise((r) => setTimeout(r, 700));
      if (!updateAvailable) {
        updatePwaUpdateStatusUi(`Up to date — v${__APP_VERSION__} (${__BUILD_TIME__})`);
        showToast(`You're on the latest version (v${__APP_VERSION__})`, 'success');
      }
    } else {
      updatePwaUpdateStatusUi();
    }
  } catch {
    if (manual) {
      updatePwaUpdateStatusUi('Offline — could not check for updates right now.');
      showToast('Offline — update check skipped', 'info');
    }
  }
}

async function applyAppUpdateNow(): Promise<void> {
  if (isDirty) {
    await flushCurrentNoteSave();
  }
  if (applyPendingUpdate) {
    showToast('Updating to latest version…', 'info');
    await applyPendingUpdate(true);
  } else {
    window.location.reload();
  }
}

async function renderSettingsView(): Promise<void> {
  updatePwaInstallUi();
  updatePwaUpdateStatusUi();
  el<HTMLInputElement>('settingStylusOnly').checked = settings.stylusOnlyMode;
  el<HTMLSelectElement>('settingDefaultTemplate').value = settings.defaultTemplate;
  el<HTMLSelectElement>('settingTheme').value = settings.theme;
  el<HTMLSelectElement>('settingWhisperModel').value = settings.whisperModel;
  el<HTMLSelectElement>('settingWhisperLang').value = settings.whisperLanguage;
  el<HTMLSelectElement>('settingAiProvider').value = settings.aiProvider;
  el<HTMLInputElement>('settingGeminiKey').value = settings.geminiApiKey;
  el<HTMLInputElement>('settingGeminiModel').value = settings.geminiModel;
  el<HTMLInputElement>('settingOpenAiBase').value = settings.openaiBaseUrl;
  el<HTMLInputElement>('settingOpenAiKey').value = settings.openaiApiKey;
  el<HTMLInputElement>('settingOpenAiModel').value = settings.openaiModel;
  el<HTMLInputElement>('settingIncludeHandwriting').checked = settings.includeHandwritingInAi;
  syncAiProviderFieldVisibility();

  const stats = await getStorageStats();
  const strip = el('storageStatsStrip');
  strip.textContent = '';

  const tiles: Array<[string, string]> = [
    [String(stats.noteCount), 'Notes'],
    [String(stats.audioClipCount), 'Audio Clips'],
    [formatBytes(stats.audioBytes), 'Audio Size'],
  ];
  if (typeof stats.usageBytes === 'number') {
    tiles.push([formatBytes(stats.usageBytes), 'Local Cache']);
  }

  for (const [val, lbl] of tiles) {
    const tile = document.createElement('div');
    tile.className = 'stat-tile';
    const v = document.createElement('div');
    v.className = 'stat-value';
    v.textContent = val;
    const l = document.createElement('div');
    l.className = 'stat-label';
    l.textContent = lbl;
    tile.append(v, l);
    strip.appendChild(tile);
  }
}

async function updateSetting<K extends keyof AppSettings>(
  key: K,
  value: AppSettings[K]
): Promise<void> {
  settings = await saveSettings({ [key]: value });
  applyTheme();
  updateProviderBadge();
  updateStylusToggleUi();
}

// ========== EVENT BINDING ==========
function bindEvents(): void {
  setupPopoverFallback();
  attachLightDismissFallback(el<HTMLDialogElement>('confirmDialog'));
  attachLightDismissFallback(el<HTMLDialogElement>('exportDialog'));

  // Home controls
  el('newNoteBtn').addEventListener('click', () => void openNewNote());
  el('openSettingsBtn').addEventListener('click', () => void showView('settings'));
  el('noteSearchInput').addEventListener('input', () => void renderHomeLibrary());

  document.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      homeFilter = btn.dataset.filter as HomeFilter;
      document.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      void renderHomeLibrary();
    });
  });

  el('themeToggleBtn').addEventListener('click', () => {
    const next = settings.theme === 'dark' ? 'light' : 'dark';
    void updateSetting('theme', next);
  });

  const importInput = el<HTMLInputElement>('importFileInput');
  el('importJsonBtn').addEventListener('click', () => importInput.click());
  el('settingsImportBtn').addEventListener('click', () => importInput.click());
  importInput.addEventListener('change', () => {
    const file = importInput.files?.[0];
    if (file) {
      void handleImportFile(file);
      importInput.value = '';
    }
  });

  // Editor topbar
  el('backToHomeBtn').addEventListener('click', async () => {
    if (recorder.isRecording()) {
      await handleRecordToggle();
    }
    await flushCurrentNoteSave();
    revokeClipUrls();
    currentNote = null;
    await showView('home');
  });

  el('noteTitleInput').addEventListener('input', scheduleAutosave);
  el('transcriptInput').addEventListener('input', scheduleAutosave);
  el('summaryInput').addEventListener('input', scheduleAutosave);
  el('recordBtn').addEventListener('click', () => void handleRecordToggle());

  el('prevPageBtn').addEventListener('click', () => {
    if (currentNote) void switchPage(currentNote.activePageIndex - 1);
  });
  el('nextPageBtn').addEventListener('click', () => {
    if (currentNote) void switchPage(currentNote.activePageIndex + 1);
  });
  el('addPageBtn').addEventListener('click', () => void addNewPage());

  // Side panel toggle & tabs
  el('toggleSidebarBtn').addEventListener('click', () => {
    isSidebarOpen = !isSidebarOpen;
    updateSidebarUi();
  });
  el('closeSidebarBtn').addEventListener('click', () => {
    isSidebarOpen = false;
    updateSidebarUi();
  });
  el('sidebarBackdrop').addEventListener('click', () => {
    isSidebarOpen = false;
    updateSidebarUi();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSidebarTab = btn.dataset.tab as SidebarTab;
      updateSidebarTabUi();
    });
  });

  el('summarizeBtn').addEventListener('click', () => void handleSummarize());

  // Auto-collapse sidebar when rotating to narrow portrait width
  let wasWide = window.innerWidth > 960;
  window.addEventListener('resize', () => {
    const isWide = window.innerWidth > 960;
    if (wasWide && !isWide && isSidebarOpen) {
      isSidebarOpen = false;
      updateSidebarUi();
    } else if (!wasWide && isWide) {
      updateSidebarUi();
    }
    wasWide = isWide;
  });

  // Floating Stylus Dock tools
  document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tool = btn.dataset.tool as InkTool;
      document
        .querySelectorAll('[data-tool]')
        .forEach((b) => b.classList.toggle('active', b === btn));
      inkEngine?.setTool(tool);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-size]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentInkSize = Number(btn.dataset.size) || 4;
      document
        .querySelectorAll('[data-size]')
        .forEach((b) => b.classList.toggle('active', b === btn));
      inkEngine?.setSize(currentInkSize);
      updateActiveInkPreview();
      closePopover('inkOptionsPopover');
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentInkColor = btn.dataset.color || '#1A1F2E';
      document
        .querySelectorAll<HTMLButtonElement>('[data-color]')
        .forEach((b) => b.classList.toggle('active', b.dataset.color === currentInkColor));
      inkEngine?.setColor(currentInkColor);
      updateActiveInkPreview();
      if (el('toolEraserBtn').classList.contains('active')) {
        el('toolPenBtn').click();
      }
      closePopover('inkOptionsPopover');
    });
  });

  el('undoBtn').addEventListener('click', () => inkEngine?.undo());
  el('redoBtn').addEventListener('click', () => inkEngine?.redo());
  el('stylusOnlyBtn').addEventListener('click', () => {
    const next = !settings.stylusOnlyMode;
    void updateSetting('stylusOnlyMode', next);
    showToast(
      next ? 'Stylus-only mode ON (finger pans)' : 'Touch + Stylus ink enabled',
      'info'
    );
  });

  // Editor overflow menu popover actions
  document.querySelectorAll<HTMLButtonElement>('[data-template]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const template = chip.dataset.template as PaperTemplate;
      if (currentNote) {
        currentNote.paperTemplate = template;
        inkEngine?.setTemplate(template);
        updateTemplateChipsUi(template);
        scheduleAutosave();
      }
      closePopover('editorMorePopover');
    });
  });

  const exportDialog = el<HTMLDialogElement>('exportDialog');
  el('menuExportBtn').addEventListener('click', () => {
    closePopover('editorMorePopover');
    exportDialog.showModal();
  });

  el('clearPageBtn').addEventListener('click', async () => {
    closePopover('editorMorePopover');
    const ok = await showConfirmDialog({
      title: 'Clear Current Page',
      message: 'Erase all ink strokes on this page? You can immediately undo if needed.',
      confirmLabel: 'Clear Page',
      danger: true,
    });
    if (ok) {
      inkEngine?.clearPage();
      showToast('Page cleared', 'info');
    }
  });

  el('zoomInBtn').addEventListener('click', () => inkEngine?.zoomBy(1.2));
  el('zoomOutBtn').addEventListener('click', () => inkEngine?.zoomBy(1 / 1.2));
  el('zoomResetBtn').addEventListener('click', () => inkEngine?.resetView());

  // Copy helpers
  el('copyTranscriptBtn').addEventListener('click', async () => {
    const text = el<HTMLTextAreaElement>('transcriptInput').value;
    if (!text.trim()) return;
    await navigator.clipboard?.writeText(text).catch(() => {});
    showToast('Transcript copied', 'success');
  });

  el('copySummaryBtn').addEventListener('click', async () => {
    const text = el<HTMLTextAreaElement>('summaryInput').value;
    if (!text.trim()) return;
    await navigator.clipboard?.writeText(text).catch(() => {});
    showToast('Summary copied', 'success');
  });

  // Export dialog
  el('exportDialogClose').addEventListener('click', () => exportDialog.close());
  el('exportJsonOption').addEventListener('click', () => {
    exportDialog.close();
    void exportCurrentNoteAsJson();
  });
  el('exportMdOption').addEventListener('click', () => {
    exportDialog.close();
    void exportCurrentNoteAsMarkdown();
  });
  el('exportPngOption').addEventListener('click', () => {
    exportDialog.close();
    exportCurrentPageAsPng();
  });

  // Settings controls
  el('settingsBackBtn').addEventListener('click', () => void showView('home'));
  el<HTMLInputElement>('settingStylusOnly').addEventListener('change', (e) => {
    void updateSetting('stylusOnlyMode', (e.target as HTMLInputElement).checked);
  });
  el<HTMLSelectElement>('settingDefaultTemplate').addEventListener('change', (e) => {
    void updateSetting('defaultTemplate', (e.target as HTMLSelectElement).value as PaperTemplate);
  });
  el<HTMLSelectElement>('settingTheme').addEventListener('change', (e) => {
    void updateSetting('theme', (e.target as HTMLSelectElement).value as 'dark' | 'light');
  });
  el<HTMLSelectElement>('settingWhisperModel').addEventListener('change', (e) => {
    void updateSetting('whisperModel', (e.target as HTMLSelectElement).value as WhisperModelId);
  });
  el<HTMLSelectElement>('settingWhisperLang').addEventListener('change', (e) => {
    void updateSetting('whisperLanguage', (e.target as HTMLSelectElement).value);
  });

  el('preloadWhisperBtn').addEventListener('click', async () => {
    const btn = el<HTMLButtonElement>('preloadWhisperBtn');
    const status = el('preloadWhisperStatus');
    const progWrap = el('settingsWhisperProgress');
    const fill = el('settingsWhisperFill');

    btn.disabled = true;
    progWrap.hidden = false;
    status.textContent = `Downloading ${settings.whisperModel}…`;
    fill.style.width = '8%';

    try {
      await whisperClient.preloadModel(settings.whisperModel, (ev) => {
        if (typeof ev.progress === 'number') {
          fill.style.width = `${Math.max(8, ev.progress)}%`;
          status.textContent = `Caching ${ev.file ?? 'model'} (${ev.progress}%)…`;
        }
      });
      fill.style.width = '100%';
      status.textContent = `Ready offline (${settings.whisperModel}).`;
      showToast('Whisper model cached for offline use', 'success');
    } catch (err) {
      status.textContent =
        err instanceof Error ? err.message : 'Download failed — check connection.';
      showToast('Could not download Whisper model.', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  el<HTMLSelectElement>('settingAiProvider').addEventListener('change', (e) => {
    const provider = (e.target as HTMLSelectElement).value as AiProvider;
    syncAiProviderFieldVisibility();
    if (provider === 'ollama' && !settings.openaiBaseUrl.includes('11434')) {
      el<HTMLInputElement>('settingOpenAiBase').value = 'http://localhost:11434/v1';
      el<HTMLInputElement>('settingOpenAiModel').value = 'llama3.2';
      void saveSettings({
        aiProvider: provider,
        openaiBaseUrl: 'http://localhost:11434/v1',
        openaiModel: 'llama3.2',
      }).then((updated) => {
        settings = updated;
        updateProviderBadge();
      });
      return;
    }
    void updateSetting('aiProvider', provider);
  });

  el<HTMLInputElement>('settingGeminiKey').addEventListener('change', (e) => {
    void updateSetting('geminiApiKey', (e.target as HTMLInputElement).value.trim());
  });
  el<HTMLInputElement>('settingGeminiModel').addEventListener('change', (e) => {
    void updateSetting('geminiModel', (e.target as HTMLInputElement).value.trim() || 'gemini-helium');
  });
  el<HTMLInputElement>('settingOpenAiBase').addEventListener('change', (e) => {
    void updateSetting('openaiBaseUrl', (e.target as HTMLInputElement).value.trim());
  });
  el<HTMLInputElement>('settingOpenAiKey').addEventListener('change', (e) => {
    void updateSetting('openaiApiKey', (e.target as HTMLInputElement).value.trim());
  });
  el<HTMLInputElement>('settingOpenAiModel').addEventListener('change', (e) => {
    void updateSetting('openaiModel', (e.target as HTMLInputElement).value.trim());
  });
  el<HTMLInputElement>('settingIncludeHandwriting').addEventListener('change', (e) => {
    void updateSetting('includeHandwritingInAi', (e.target as HTMLInputElement).checked);
  });

  el('installAppBtn').addEventListener('click', () => void triggerPwaInstall());
  el('settingsInstallBtn').addEventListener('click', () => void triggerPwaInstall());
  el('refreshSwBtn').addEventListener('click', () => void refreshAppServiceWorker());
  el('checkUpdateBtn').addEventListener('click', () => void checkForAppUpdate(true));
  el('settingsUpdateNowBtn').addEventListener('click', () => void applyAppUpdateNow());
  el('applyUpdateBannerBtn').addEventListener('click', () => void applyAppUpdateNow());
  el('dismissUpdateBannerBtn').addEventListener('click', () => {
    el('updateBanner').hidden = true;
  });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e as BeforeInstallPromptEvent;
    updatePwaInstallUi();
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    updatePwaInstallUi();
    showToast('MakerMind NoteAI installed!', 'success');
  });

  window.addEventListener('online', () => {
    void checkForAppUpdate(false);
  });

  el('exportAllBtn').addEventListener('click', () => void exportAllNotesBackup());
  el('clearAllDataBtn').addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: 'Clear All Notes & Audio',
      message: 'This permanently deletes every note and recording on this device.',
      confirmLabel: 'Delete Everything',
      danger: true,
    });
    if (!ok) return;
    await clearAllData();
    showToast('All local notes cleared', 'info');
    await renderSettingsView();
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (activeView !== 'editor') return;
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    const inTextField = tag === 'INPUT' || tag === 'TEXTAREA';

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void flushCurrentNoteSave().then(() => showToast('Saved', 'success'));
      return;
    }
    if (inTextField) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) inkEngine?.redo();
      else inkEngine?.undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      inkEngine?.redo();
    }
  });

  // Flush unsaved work when tab backgrounds, and auto-check for updates on resume
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && isDirty) {
      void flushCurrentNoteSave();
    } else if (document.visibilityState === 'visible') {
      void checkForAppUpdate(false);
    }
  });
  window.addEventListener('pagehide', () => {
    if (isDirty) void flushCurrentNoteSave();
    if (recorder.isRecording()) recorder.abort();
  });
}

// ========== BOOTSTRAP ==========
async function init(): Promise<void> {
  mountStaticIcons();
  bindEvents();

  settings = await getSettings();
  applyTheme();
  updatePwaUpdateStatusUi();

  const migratedCount = await migrateLegacyLocalStorage();
  if (migratedCount > 0) {
    showToast(
      `Migrated ${migratedCount} legacy ${migratedCount === 1 ? 'note' : 'notes'} to IndexedDB`,
      'success'
    );
  }

  await renderHomeLibrary();

  applyPendingUpdate = registerSW({
    immediate: true,
    onNeedRefresh() {
      updateAvailable = true;
      updatePwaUpdateStatusUi();
    },
    onOfflineReady() {
      showToast('Ready for offline use', 'success');
    },
    onRegisteredSW(_swUrl, registration) {
      if (!registration) return;
      swRegistration = registration;
      lastUpdateCheckAt = Date.now();
      updatePwaUpdateStatusUi();
      // Check automatically every 30 minutes while open on the tablet
      window.setInterval(() => {
        if (navigator.onLine) {
          void checkForAppUpdate(false);
        }
      }, 30 * 60 * 1000);
    },
  });
}

void init();
