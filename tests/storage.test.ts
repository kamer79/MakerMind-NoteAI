import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearAllData,
  deleteNote,
  getAudioClipsForNote,
  getNote,
  getSettings,
  listNotes,
  migrateLegacyLocalStorage,
  resetDBConnectionForTests,
  saveAudioClip,
  saveNote,
  saveSettings,
} from '../src/storage/db';
import {
  buildExportBundle,
  buildNoteMarkdown,
  parseImportedJson,
} from '../src/storage/exportImport';
import { createBlankNote, type AudioClip } from '../src/types';

describe('IndexedDB storage & migration', () => {
  beforeEach(async () => {
    await clearAllData();
    await resetDBConnectionForTests();
    localStorage.clear();
  });

  it('creates, updates, lists, and deletes notes with cascading audio cleanup', async () => {
    const note = createBlankNote('grid');
    note.title = 'Q4 Architecture Review';
    note.transcript = 'We decided to migrate storage to IndexedDB.';
    await saveNote(note);

    const clip: AudioClip = {
      id: 'clip_1',
      noteId: note.id,
      createdAt: new Date().toISOString(),
      durationMs: 12000,
      mimeType: 'audio/webm',
      blob: new Blob(['fake-audio-bytes'], { type: 'audio/webm' }),
    };
    await saveAudioClip(clip);

    const loaded = await getNote(note.id);
    expect(loaded?.title).toBe('Q4 Architecture Review');
    expect(loaded?.paperTemplate).toBe('grid');

    const clips = await getAudioClipsForNote(note.id);
    expect(clips).toHaveLength(1);

    const all = await listNotes();
    expect(all).toHaveLength(1);

    await deleteNote(note.id);
    expect(await getNote(note.id)).toBeUndefined();
    expect(await getAudioClipsForNote(note.id)).toHaveLength(0);
  });

  it('persists and merges settings cleanly', async () => {
    const updated = await saveSettings({
      stylusOnlyMode: true,
      whisperLanguage: 'ar',
      aiProvider: 'gemini',
    });
    expect(updated.stylusOnlyMode).toBe(true);
    expect(updated.whisperLanguage).toBe('ar');
    expect(updated.aiProvider).toBe('gemini');
    expect(updated.geminiModel).toBe('gemini-helium');

    const loaded = await getSettings();
    expect(loaded.stylusOnlyMode).toBe(true);
  });

  it('migrates legacy v0.2 localStorage notes safely without data loss', async () => {
    localStorage.setItem(
      'mm_note_1710000000',
      JSON.stringify({
        id: '1710000000',
        date: '2026-01-10T10:00:00.000Z',
        transcript: 'Sprint planning notes from MatePad',
        summary: 'Ship v0.3',
        canvas: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
      })
    );

    const count = await migrateLegacyLocalStorage();
    expect(count).toBe(1);

    const migrated = await getNote('1710000000');
    expect(migrated).toBeDefined();
    expect(migrated?.title).toBe('Sprint planning notes from MatePad');
    expect(migrated?.pages[0].legacyRasterDataUrl).toContain('data:image/png');

    // Second run is idempotent
    expect(await migrateLegacyLocalStorage()).toBe(0);
  });

  it('exports and re-imports v0.3 bundles and legacy v0.2 JSON safely', () => {
    const note = createBlankNote('ruled');
    note.title = 'Design Sync';
    note.transcript = 'Action item: finalize icons.';
    note.pages[0].strokes.push({
      id: 's1',
      tool: 'pen',
      color: '#1D4ED8',
      size: 4,
      points: [
        { x: 10, y: 20, p: 0.5, t: 0 },
        { x: 50, y: 60, p: 0.8, t: 15 },
      ],
    });

    const bundle = buildExportBundle([note]);
    const imported = parseImportedJson(JSON.stringify(bundle));
    expect(imported).toHaveLength(1);
    expect(imported[0].title).toBe('Design Sync');
    expect(imported[0].pages[0].strokes).toHaveLength(1);
    expect(imported[0].id).not.toBe(note.id); // Fresh ID avoids accidental overwrite

    // Legacy v0.2 single-note JSON compatibility + XSS safety check
    const legacyImported = parseImportedJson(
      JSON.stringify({
        id: '999',
        date: '2026-02-01T12:00:00Z',
        transcript: '<script>alert(1)</script> Meeting notes',
        summary: '',
        canvas: 'javascript:alert(1)', // Should be stripped!
      })
    );
    expect(legacyImported).toHaveLength(1);
    expect(legacyImported[0].pages[0].legacyRasterDataUrl).toBeUndefined();

    const md = buildNoteMarkdown(note);
    expect(md).toContain('# Design Sync');
    expect(md).toContain('Action item: finalize icons.');
  });
});
