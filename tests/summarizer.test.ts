import { describe, expect, it } from 'vitest';
import { generateSummary, summarizeOffline } from '../src/ai/summarizer';
import { DEFAULT_SETTINGS } from '../src/types';

describe('Offline & hybrid summarizer', () => {
  it('extracts key takeaways, action items, and topics offline in English', () => {
    const transcript = [
      'Today we reviewed the Huawei MatePad stylus engine architecture.',
      'We decided to switch from localStorage PNG snapshots to IndexedDB vector strokes.',
      'The new vector ink engine fixes screen rotation wipes and highlighter opacity.',
      'Action item: Sara will test M-Pencil palm rejection on HarmonyOS by Friday.',
      'We also need to ship proper PWA icons and a GitHub Actions Pages workflow.',
      'Overall performance improved dramatically during long meeting recordings.',
    ].join(' ');

    const summary = summarizeOffline(transcript, 'MatePad Architecture');
    expect(summary).toContain('## Key Takeaways (MatePad Architecture)');
    expect(summary).toContain('## Action Items & Decisions');
    expect(summary).toContain('Sara will test M-Pencil palm rejection');
    expect(summary).toContain('IndexedDB vector strokes');
  });

  it('handles Arabic transcripts gracefully offline', () => {
    const transcript =
      'ناقشنا اليوم تحسين تجربة القلم على الجهاز اللوحي. اتفقنا على حفظ الملاحظات محلياً في المتصفح. المطلوب اختبار النسخة الجديدة يوم الخميس القادم.';
    const summary = summarizeOffline(transcript, 'اجتماع التصميم');
    expect(summary).toContain('## Key Takeaways (اجتماع التصميم)');
    expect(summary).toContain('## Action Items & Decisions');
    expect(summary).toContain('اتفقنا');
  });

  it('returns helpful guidance when transcript is empty', () => {
    const summary = summarizeOffline('', 'Empty');
    expect(summary).toContain('Not enough transcript text');
  });

  it('uses offline summarizer via generateSummary when aiProvider is offline', async () => {
    const res = await generateSummary({
      title: 'Weekly Sync',
      transcript:
        'We agreed to prioritize offline Whisper caching. Next step is to run verification tests before release.',
      settings: { ...DEFAULT_SETTINGS, aiProvider: 'offline' },
    });
    expect(res.providerUsed).toBe('offline');
    expect(res.usedHandwritingVision).toBe(false);
    expect(res.summary).toContain('Key Takeaways');
  });
});
