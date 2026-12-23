import { callAi, type ExplainResult } from './ai-client.service';
import { assertConsent } from './consent.service';
import { articleSourceText, findArticle } from './patient-support-content.service';

// AI08: "Explain approved health information in understandable language." At the patient's request,
// the AI service rewrites ONE approved (or, in development, draft) health education item in simpler
// words, using only that text. The AI service checks its output first; this file checks it again:
//   - every sentence quotes the passage it rests on, and the quote must be in the item;
//   - numbers in a sentence must appear in the item;
//   - a sentence that diagnoses or gives treatment instructions is refused unless the approved item
//     itself says the same kind of thing (then the clinicians approved it).
// Any problem, a switched-off capability (AI16) or a missing AI consent means the patient reads the
// original text instead. The result is always labelled as AI-generated.

const normalise = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Same intent as isanomed-ai app/safety/filters.py, kept short: diagnosis as fact, treatment or dosing. */
export const UNSUPPORTED_PATTERNS: { id: string; regex: RegExp }[] = [
  { id: 'you-have', regex: /\byou(?:'ve| have| are suffering from| suffer from)\b(?! (?:said|reported|described|mentioned|told))/i },
  { id: 'diagnosis-word', regex: /\bdiagnos(?:is|ed|e|ing)\b/i },
  { id: 'consistent-with', regex: /\b(?:consistent with|indicative of|suggestive of|confirms?)\b/i },
  { id: 'take', regex: /\btake\b/i },
  { id: 'dose-unit', regex: /\b\d+(?:[.,]\d+)?\s?(?:mg|mcg|µg|ml|g|iu)\b/i },
  { id: 'dose-word', regex: /\b(?:dose|doses|dosage|dosing)\b/i },
  { id: 'tablets', regex: /\b(?:tablets?|capsules?|pills?)\b/i },
  { id: 'prescribe', regex: /\bprescri(?:be|bed|bing|ption)\b/i },
  { id: 'should-use', regex: /\b(?:should|must|needs? to|ought to) (?:use|take|start|stop|apply|drink|avoid)\b/i },
];

export const unsupportedIn = (text: string) => UNSUPPORTED_PATTERNS.filter((p) => p.regex.test(text)).map((p) => p.id);

/** Checks the AI's sentences against the source. Null (fall back to the original) on any problem. */
export const checkExplanation = (result: ExplainResult, sourceParagraphs: string[]): { result: ExplainResult; removed: number } | null => {
  const source = normalise(sourceParagraphs.join('\n'));
  const sourceNumbers = new Set(source.match(/\d+(?:[.,]\d+)?/g) ?? []);
  const sourcePatterns = new Set(unsupportedIn(sourceParagraphs.join('\n')));
  for (const sentence of result.sentences) {
    const quote = normalise(sentence.sourceQuote);
    if (!quote || !source.includes(quote)) return null;
    for (const n of normalise(sentence.text).match(/\d+(?:[.,]\d+)?/g) ?? []) if (!sourceNumbers.has(n)) return null;
    if (unsupportedIn(sentence.text).some((id) => !sourcePatterns.has(id))) return null;
  }
  return { result, removed: 0 };
};

const FALLBACK_REASON: Record<string, string> = {
  DISABLED: 'Simpler explanations are switched off at the moment.',
  DEGRADED: 'Simpler explanations are not available right now.',
  INVALID_OUTPUT: 'We could not make a simpler version that stays true to the article.',
};

export const explainArticle = async (patientUserId: string, itemId: string, language = 'en') => {
  const doc = findArticle(itemId);
  await assertConsent(patientUserId, 'ai_assistance', 'Simpler explanations use AI. Turn on "AI assistance" in your privacy choices to use them.');
  const source = articleSourceText(doc, language);
  const original = { itemId: doc.id, version: doc.version, title: source.title, paragraphs: source.paragraphs };
  const outcome = await callAi(
    'explain',
    { source: { id: doc.id, version: doc.version, title: source.title, paragraphs: source.paragraphs }, language: language === 'rw' ? 'rw' : 'en' },
    { intakeId: null, patientUserId, contentVersion: `${doc.id}@${doc.version}` },
    (result) => checkExplanation(result, [source.title, ...source.paragraphs]),
  );
  if (!outcome.ok) {
    return {
      status: 'original' as const,
      ...original,
      sentences: null,
      notice: null,
      runId: outcome.runId,
      message: FALLBACK_REASON[outcome.code] ?? 'A simpler version is not available right now. Here is the original article.',
    };
  }
  return {
    status: 'ai' as const,
    ...original,
    sentences: outcome.result.sentences.map((s) => s.text),
    notice: outcome.result.notice,
    runId: outcome.runId,
    message: null,
  };
};
