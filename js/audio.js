/**
 * SCHOLIUM Audio / TTS Engine
 * - Native Web Speech API (de-DE, ko-KR) with smart macOS/iOS voice ranking
 * - Sentence-by-sentence passage playback with live highlight callbacks
 * - Optional OpenAI Neural TTS (tts-1) with in-memory blob caching
 */

const PREFERRED_VOICES = {
  de: ['Anna', 'Helena', 'Viktor', 'Petra', 'Markus', 'Yannick', 'Google Deutsch', 'Microsoft Katja', 'de-DE'],
  ko: ['Yuna', 'Sora', 'Min-seo', 'Google 한국의', 'Microsoft SunHi', 'ko-KR']
};

let cachedVoices = [];
let activeUtterance = null;
let activeAudioEl = null;
let sequenceAborted = false;
const openAiAudioCache = new Map();

export function initVoices(onChange) {
  if (!('speechSynthesis' in window)) return [];
  const load = () => {
    cachedVoices = window.speechSynthesis.getVoices() || [];
    if (onChange) onChange(cachedVoices);
  };
  load();
  if (typeof window.speechSynthesis.onvoiceschanged !== 'undefined') {
    window.speechSynthesis.onvoiceschanged = load;
  }
  return cachedVoices;
}

export function getVoicesForLang(lang) {
  const prefix = lang === 'ko' ? 'ko' : 'de';
  const all = cachedVoices.length ? cachedVoices : (window.speechSynthesis?.getVoices?.() || []);
  return all.filter((v) => (v.lang || '').toLowerCase().startsWith(prefix));
}

export function pickBestVoice(lang, preferredName = '') {
  const candidates = getVoicesForLang(lang);
  if (!candidates.length) return null;
  if (preferredName) {
    const exact = candidates.find((v) => v.name === preferredName);
    if (exact) return exact;
  }
  const prefs = PREFERRED_VOICES[lang] || [];
  for (const hint of prefs) {
    const match = candidates.find(
      (v) => v.name.toLowerCase().includes(hint.toLowerCase()) || v.lang.toLowerCase().includes(hint.toLowerCase())
    );
    if (match) return match;
  }
  return candidates[0];
}

export function stopSpeaking() {
  sequenceAborted = true;
  if ('speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
  if (activeAudioEl) {
    try {
      activeAudioEl.pause();
      activeAudioEl.currentTime = 0;
    } catch {
      // ignore
    }
    activeAudioEl = null;
  }
  activeUtterance = null;
}

async function speakWithOpenAI(text, settings) {
  const cacheKey = `${settings.openAITtsVoice || 'alloy'}::${text}`;
  let blobUrl = openAiAudioCache.get(cacheKey);
  if (!blobUrl) {
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey.trim()}`
      },
      body: JSON.stringify({
        model: 'tts-1',
        voice: settings.openAITtsVoice || 'alloy',
        input: text,
        speed: Math.min(1.5, Math.max(0.5, Number(settings.ttsRate) || 0.9))
      })
    });
    if (!res.ok) throw new Error(`OpenAI TTS error: ${res.status}`);
    const blob = await res.blob();
    blobUrl = URL.createObjectURL(blob);
    openAiAudioCache.set(cacheKey, blobUrl);
  }
  return new Promise((resolve, reject) => {
    const audio = new Audio(blobUrl);
    activeAudioEl = audio;
    audio.onended = () => {
      activeAudioEl = null;
      resolve();
    };
    audio.onerror = (e) => {
      activeAudioEl = null;
      reject(e);
    };
    audio.play().catch(reject);
  });
}

export function speakText(text, lang = 'de', settings = {}, { onStart, onEnd, onError } = {}) {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return Promise.resolve();

  stopSpeaking();
  sequenceAborted = false;

  // Optional OpenAI neural TTS
  if (settings.useOpenAITts && settings.provider === 'openai' && settings.apiKey) {
    if (onStart) onStart();
    return speakWithOpenAI(clean, settings)
      .then(() => {
        if (onEnd) onEnd();
      })
      .catch((err) => {
        console.warn('OpenAI TTS failed, falling back to browser TTS:', err);
        return speakNative(clean, lang, settings, { onStart, onEnd, onError });
      });
  }

  return speakNative(clean, lang, settings, { onStart, onEnd, onError });
}

function speakNative(clean, lang, settings, { onStart, onEnd, onError } = {}) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window)) {
      if (onError) onError(new Error('お使いのブラウザは音声合成に対応していません。'));
      resolve();
      return;
    }

    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = lang === 'ko' ? 'ko-KR' : 'de-DE';
    utter.rate = Math.min(1.3, Math.max(0.5, Number(settings.ttsRate) || 0.85));
    const prefName = lang === 'ko' ? settings.ttsVoiceKo : settings.ttsVoiceDe;
    const voice = pickBestVoice(lang, prefName);
    if (voice) utter.voice = voice;

    activeUtterance = utter;
    utter.onstart = () => {
      if (onStart) onStart();
    };
    utter.onend = () => {
      activeUtterance = null;
      if (onEnd) onEnd();
      resolve();
    };
    utter.onerror = (e) => {
      activeUtterance = null;
      if (onError && e.error !== 'interrupted' && e.error !== 'canceled') {
        onError(e);
      }
      resolve();
    };

    try {
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utter);
    } catch (e) {
      if (onError) onError(e);
      resolve();
    }
  });
}

export async function speakSentenceSequence(sentences, lang, settings, { onSentenceStart, onFinish } = {}) {
  stopSpeaking();
  sequenceAborted = false;

  for (let i = 0; i < sentences.length; i++) {
    if (sequenceAborted) break;
    const s = sentences[i];
    const text = typeof s === 'string' ? s : s.text;
    if (onSentenceStart) onSentenceStart(i);
    await new Promise((resolve) => {
      if (sequenceAborted) {
        resolve();
        return;
      }
      speakNative(text, lang, settings, { onEnd: resolve, onError: resolve });
    });
    if (sequenceAborted) break;
    await new Promise((r) => setTimeout(r, 280));
  }

  if (onFinish) onFinish();
}
