import type { AppSettings } from '../types';

export interface SummarizeInput {
  title: string;
  transcript: string;
  pagePngDataUrl?: string;
  settings: AppSettings;
}

export interface SummarizeOutput {
  summary: string;
  providerUsed: 'offline' | 'gemini' | 'openai' | 'ollama';
  usedHandwritingVision: boolean;
}

const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'as', 'is', 'was', 'are', 'were', 'be', 'been', 'being', 'have', 'has',
  'had', 'do', 'does', 'did', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'we',
  'you', 'they', 'he', 'she', 'my', 'our', 'your', 'their', 'so', 'if', 'then', 'just',
  'very', 'can', 'could', 'would', 'should', 'about', 'into', 'out', 'up', 'down', 'also',
  'like', 'um', 'uh', 'okay', 'yeah', 'yes', 'no', 'well', 'not', 'what', 'when', 'where',
]);

const AR_STOPWORDS = new Set([
  'في', 'من', 'على', 'إلى', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'أن',
  'إن', 'كان', 'كانت', 'هو', 'هي', 'هم', 'نحن', 'أنت', 'ما', 'لا', 'لم', 'لن', 'قد',
  'أو', 'و', 'ثم', 'لكن', 'بل', 'كل', 'بعض', 'جدا', 'هنا', 'هناك',
]);

const ACTION_PATTERN =
  /\b(todo|to-do|action|follow[\s-]?up|deadline|by friday|by monday|by tomorrow|next week|assign|owner|need to|needs to|must|should|will send|will prepare|will review|will share|let's|lets|decide|decided|agreed|deliver|schedule|ship|fix|update)\b|(المطلوب|لازم|سأقوم|سنقوم|اتفقنا|قرار|موعد|متابعة|خطوة)/i;

const DECISION_PATTERN =
  /\b(decided|agreed|approved|confirmed|finalized|conclusion|summary|key point|important|priority|blocker|risk)\b|(قرار|اتفقنا|مهم|الخلاصة|أولوية|تأكيد)/i;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !EN_STOPWORDS.has(w) && !AR_STOPWORDS.has(w));
}

function splitSentences(raw: string): string[] {
  const cleaned = raw
    .replace(/\r\n/g, '\n')
    .replace(/\[\d{2}:\d{2}\]\s*/g, '')
    .trim();
  if (!cleaned) return [];

  const blocks = cleaned.split(/\n+/).map((b) => b.trim()).filter(Boolean);
  const sentences: string[] = [];
  for (const block of blocks) {
    const parts = block
      .split(/(?<=[.!?؟])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 10);
    if (parts.length > 0) {
      sentences.push(...parts);
    } else if (block.length >= 10) {
      sentences.push(block);
    }
  }
  return sentences;
}

/**
 * Deterministic, 100% offline extractive + meeting-action summarizer.
 * Works immediately in any browser with zero network or model download requirements.
 */
export function summarizeOffline(transcript: string, title = 'Note'): string {
  const sentences = splitSentences(transcript);
  if (sentences.length === 0) {
    return [
      `## ${title || 'Meeting Summary'} (Offline)`,
      '',
      'Not enough transcript text to summarize yet. Record audio, transcribe, or type meeting notes first.',
    ].join('\n');
  }

  // Word frequency map
  const freq = new Map<string, number>();
  for (const sentence of sentences) {
    for (const token of tokenize(sentence)) {
      freq.set(token, (freq.get(token) ?? 0) + 1);
    }
  }

  const maxFreq = Math.max(1, ...freq.values());

  const scored = sentences.map((sentence, idx) => {
    const tokens = tokenize(sentence);
    const tfScore =
      tokens.length > 0
        ? tokens.reduce((acc, t) => acc + (freq.get(t) ?? 0) / maxFreq, 0) /
          Math.sqrt(tokens.length)
        : 0;
    const positionBoost = idx === 0 ? 0.35 : idx === sentences.length - 1 ? 0.2 : 0;
    const cueBoost = DECISION_PATTERN.test(sentence) ? 0.45 : 0;
    const actionBoost = ACTION_PATTERN.test(sentence) ? 0.3 : 0;
    return {
      sentence,
      idx,
      score: tfScore + positionBoost + cueBoost + actionBoost,
      isAction: ACTION_PATTERN.test(sentence),
    };
  });

  const takeawayCount = Math.min(5, Math.max(2, Math.ceil(sentences.length * 0.35)));
  const topTakeaways = [...scored]
    .sort((a, b) => b.score - a.score)
    .slice(0, takeawayCount)
    .sort((a, b) => a.idx - b.idx);

  const actionItems = scored
    .filter((s) => s.isAction)
    .slice(0, 6)
    .map((s) => s.sentence);

  const topTopics = [...freq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([word]) => word);

  const out: string[] = [`## Key Takeaways (${title || 'Note'})`, ''];
  for (const item of topTakeaways) {
    out.push(`- ${item.sentence}`);
  }

  if (actionItems.length > 0) {
    out.push('', '## Action Items & Decisions', '');
    for (const action of actionItems) {
      out.push(`- [ ] ${action}`);
    }
  }

  if (topTopics.length > 0) {
    out.push('', `**Topics:** ${topTopics.join(' · ')}`);
  }

  return out.join('\n');
}

const SYSTEM_PROMPT = `You are MakerMind NoteAI, a concise executive meeting and study note assistant.
Synthesize the user's spoken transcript and/or handwritten notebook page into clean, structured Markdown with:
1. ## Key Takeaways (concise bullet points)
2. ## Action Items & Decisions (checklist with owners/deadlines if mentioned)
3. ## Handwritten Highlights (only if a handwritten page image is attached and contains readable notes/diagrams)
Preserve the primary language of the user's notes (e.g., English, Arabic, or bilingual). Be factual and never invent details.`;

function extractBase64FromDataUrl(dataUrl: string): { mimeType: string; base64: string } | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1], base64: match[2] };
}

async function summarizeWithGemini(input: SummarizeInput): Promise<SummarizeOutput> {
  const apiKey = input.settings.geminiApiKey.trim();
  if (!apiKey) {
    throw new Error('Gemini API key is not configured in Settings.');
  }
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey });
  const model = input.settings.geminiModel.trim() || 'gemini-helium';

  const parts: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mime_type: string }
  > = [];

  const textPrompt = [
    `Note Title: ${input.title || 'Untitled Note'}`,
    input.transcript.trim()
      ? `\nMeeting Transcript / Typed Notes:\n${input.transcript.trim()}`
      : '\n(No audio transcript provided — read the attached handwritten notebook page.)',
  ].join('\n');

  parts.push({ type: 'text', text: textPrompt });

  let usedVision = false;
  if (input.settings.includeHandwritingInAi && input.pagePngDataUrl) {
    const parsed = extractBase64FromDataUrl(input.pagePngDataUrl);
    if (parsed) {
      parts.push({
        type: 'image',
        data: parsed.base64,
        mime_type: parsed.mimeType,
      });
      usedVision = true;
    }
  }

  const interaction = await ai.interactions.create({
    model,
    system_instruction: SYSTEM_PROMPT,
    input: parts,
    store: false,
  });

  const text = interaction.output_text?.trim();
  if (!text) {
    throw new Error('Gemini returned an empty summary.');
  }

  return {
    summary: text,
    providerUsed: 'gemini',
    usedHandwritingVision: usedVision,
  };
}

async function summarizeWithOpenAICompatible(
  input: SummarizeInput,
  provider: 'openai' | 'ollama'
): Promise<SummarizeOutput> {
  const baseUrl = (
    input.settings.openaiBaseUrl.trim() ||
    (provider === 'ollama' ? 'http://localhost:11434/v1' : 'https://api.openai.com/v1')
  ).replace(/\/+$/, '');
  const apiKey = input.settings.openaiApiKey.trim();
  const model =
    input.settings.openaiModel.trim() || (provider === 'ollama' ? 'llama3.2' : 'gpt-4o-mini');

  if (provider === 'openai' && !apiKey) {
    throw new Error('OpenAI API key is not configured in Settings.');
  }

  const userContent: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: `Note Title: ${input.title || 'Untitled Note'}\n\nTranscript / Notes:\n${input.transcript.trim() || '(No transcript — analyze handwritten image.)'}`,
    },
  ];

  let usedVision = false;
  if (input.settings.includeHandwritingInAi && input.pagePngDataUrl) {
    userContent.push({
      type: 'image_url',
      image_url: { url: input.pagePngDataUrl },
    });
    usedVision = true;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: usedVision ? userContent : (userContent[0].text as string) },
      ],
      temperature: 0.3,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`API error (${res.status}): ${errText.slice(0, 160) || res.statusText}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const summary = data.choices?.[0]?.message?.content?.trim();
  if (!summary) {
    throw new Error('AI endpoint returned an empty response.');
  }

  return {
    summary,
    providerUsed: provider,
    usedHandwritingVision: usedVision,
  };
}

export async function generateSummary(input: SummarizeInput): Promise<SummarizeOutput> {
  const provider = input.settings.aiProvider;
  if (provider === 'offline') {
    return {
      summary: summarizeOffline(input.transcript, input.title),
      providerUsed: 'offline',
      usedHandwritingVision: false,
    };
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine && provider !== 'ollama') {
    // Graceful offline degradation instead of failing completely
    return {
      summary:
        `${summarizeOffline(input.transcript, input.title)}\n\n` +
        `_Offline fallback used because the device has no internet connection._`,
      providerUsed: 'offline',
      usedHandwritingVision: false,
    };
  }

  if (provider === 'gemini') {
    return summarizeWithGemini(input);
  }
  return summarizeWithOpenAICompatible(input, provider);
}
