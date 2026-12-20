/**
 * SCHOLIUM Audio / TTS Engine v5.2
 * - Cost-optimal OpenAI Neural TTS (`gpt-4o-mini-tts` default with native DE/KO academic instructions)
 * - Persistent on-device IndexedDB MP3 cache (`scholium_audio_cache_v1`):
 *   Repeat listens are $0, instant (0ms), and work offline even across app updates!
 * - Local pitch-preserving playbackRate control so changing speed never triggers new API charges
 * - Pre-unlocked shared <audio> element for reliable iOS/iPadOS Safari & macOS WKWebView playback
 * - Look-ahead prefetch during multi-sentence passage playback (`speakSentenceSequence`)
 * - Graceful fallback to Web Speech API with explicit error callback when OpenAI TTS fails
 */

const PREFERRED_VOICES = {
  de: ['Anna', 'Helena', 'Viktor', 'Petra', 'Markus', 'Yannick', 'Google Deutsch', 'Microsoft Katja', 'de-DE'],
  ko: ['Yuna', 'Sora', 'Min-seo', 'Google 한국의', 'Microsoft SunHi', 'ko-KR']
};

export const OPENAI_TTS_MODELS = [
  {
    id: 'gpt-4o-mini-tts',
    label: 'gpt-4o-mini-tts（推奨・最高コスパ＆最も自然な独韓発音）'
  },
  {
    id: 'tts-1',
    label: 'tts-1（標準・低遅延・$15/100万文字）'
  },
  {
    id: 'tts-1-hd',
    label: 'tts-1-hd（高音質・$30/100万文字）'
  }
];

export const OPENAI_TTS_VOICES = [
  { id: 'coral', label: 'coral（温かく明瞭・独韓どちらも自然）', legacyOk: true },
  { id: 'sage', label: 'sage（落ち着いた学術講義調・ドイツ語に最適）', legacyOk: true },
  { id: 'marin', label: 'marin（極めて自然・gpt-4o-mini-tts専用）', legacyOk: false },
  { id: 'cedar', label: 'cedar（高品位・gpt-4o-mini-tts専用）', legacyOk: false },
  { id: 'nova', label: 'nova（明るく聞き取りやすい・韓国語に好相性）', legacyOk: true },
  { id: 'alloy', label: 'alloy（中立・バランス型）', legacyOk: true },
  { id: 'shimmer', label: 'shimmer（柔らかく丁寧）', legacyOk: true },
  { id: 'onyx', label: 'onyx（低く重厚・落ち着いた朗読）', legacyOk: true },
  { id: 'ash', label: 'ash（クリアな語り口）', legacyOk: true },
  { id: 'echo', label: 'echo（男性・力強い発声）', legacyOk: true },
  { id: 'fable', label: 'fable（物語・解説調）', legacyOk: true },
  { id: 'verse', label: 'verse（表現豊か・gpt-4o-mini-tts専用）', legacyOk: false },
  { id: 'ballad', label: 'ballad（抑揚豊か・gpt-4o-mini-tts専用）', legacyOk: false }
];

const LEGACY_VOICE_SET = new Set(OPENAI_TTS_VOICES.filter((v) => v.legacyOk).map((v) => v.id));

const LANG_INSTRUCTIONS = {
  de: 'Speak in clear, natural standard German (Hochdeutsch) like a university musicology professor reading an academic text aloud. Crisp articulation, authentic German phonology, calm scholarly pacing, no English accent.',
  ko: 'Speak in clear, natural standard Seoul Korean (표준어) like a university professor reading an academic humanities paper aloud. Natural liaison (연음) and authentic Korean prosody, calm scholarly pacing, no English accent.'
};

const AUDIO_CACHE_DB = 'scholium_audio_cache_v1';
const AUDIO_CACHE_STORE = 'clips';
const MAX_CACHE_CLIPS = 2500;

let cachedVoices = [];
let activeUtterance = null;
let sharedAudioEl = null;
let activeBlobUrl = null;
let sequenceAborted = false;
const inflightFetches = new Map();
let audioDbPromise = null;

/* ================= Persistent IndexedDB Audio Cache ================= */
function openAudioCacheDB() {
  if (audioDbPromise) return audioDbPromise;
  audioDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    const req = indexedDB.open(AUDIO_CACHE_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
        const store = db.createObjectStore(AUDIO_CACHE_STORE, { keyPath: 'key' });
        store.createIndex('lastUsedAt', 'lastUsedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  return audioDbPromise;
}

async function getCachedClip(key) {
  const db = await openAudioCacheDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(AUDIO_CACHE_STORE);
      const req = store.get(key);
      req.onsuccess = () => {
        const rec = req.result;
        if (rec && rec.blob) {
          rec.lastUsedAt = Date.now();
          try {
            store.put(rec);
          } catch {
            // ignore touch error
          }
          resolve(rec.blob);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function putCachedClip(key, blob) {
  const db = await openAudioCacheDB();
  if (!db || !blob) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(AUDIO_CACHE_STORE);
      store.put({
        key,
        blob,
        size: blob.size || 0,
        createdAt: Date.now(),
        lastUsedAt: Date.now()
      });
      // Soft LRU pruning if cache ever exceeds MAX_CACHE_CLIPS
      const countReq = store.count();
      countReq.onsuccess = () => {
        if (countReq.result > MAX_CACHE_CLIPS) {
          const idx = store.index('lastUsedAt');
          const excess = countReq.result - MAX_CACHE_CLIPS;
          let removed = 0;
          idx.openCursor().onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (cursor && removed < excess) {
              cursor.delete();
              removed += 1;
              cursor.continue();
            }
          };
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getAudioCacheStats() {
  const db = await openAudioCacheDB();
  if (!db) return { count: 0, bytes: 0 };
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
      const store = tx.objectStore(AUDIO_CACHE_STORE);
      let count = 0;
      let bytes = 0;
      store.openCursor().onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (cursor) {
          count += 1;
          bytes += cursor.value?.size || cursor.value?.blob?.size || 0;
          cursor.continue();
        } else {
          resolve({ count, bytes });
        }
      };
      tx.onerror = () => resolve({ count: 0, bytes: 0 });
    } catch {
      resolve({ count: 0, bytes: 0 });
    }
  });
}

export async function clearAudioCache() {
  const db = await openAudioCacheDB();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
      tx.objectStore(AUDIO_CACHE_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* ================= Voice Initialization (Web Speech Fallback) ================= */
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

/* ================= Shared Audio Element (iOS/iPadOS & macOS WKWebView Safe) ================= */
function getSharedAudioEl() {
  if (!sharedAudioEl) {
    sharedAudioEl = new Audio();
    sharedAudioEl.preload = 'auto';
  }
  return sharedAudioEl;
}

// Call synchronously inside click handler before any await so iOS Safari unlocks playback
export function unlockAudioGesture() {
  try {
    const el = getSharedAudioEl();
    if (!el.src) {
      // Minimal valid silent WAV data URI (44 bytes)
      el.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
      const p = el.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          el.pause();
          el.currentTime = 0;
        }).catch(() => {});
      }
    }
  } catch {
    // ignore
  }
}

function cleanupBlobUrl() {
  if (activeBlobUrl) {
    try {
      URL.revokeObjectURL(activeBlobUrl);
    } catch {
      // ignore
    }
    activeBlobUrl = null;
  }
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
  if (sharedAudioEl) {
    try {
      sharedAudioEl.onended = null;
      sharedAudioEl.onerror = null;
      sharedAudioEl.pause();
      sharedAudioEl.currentTime = 0;
    } catch {
      // ignore
    }
  }
  cleanupBlobUrl();
  activeUtterance = null;
}

/* ================= OpenAI Neural TTS Engine ================= */
export function isOpenAITtsReady(settings = {}) {
  if (!settings.useOpenAITts) return false;
  const key = (settings.apiKey || '').trim();
  if (!key) return false;
  // Allow when provider is OpenAI, or whenever the user supplied an OpenAI sk- key
  return settings.provider === 'openai' || key.startsWith('sk-');
}

function resolveOpenAITtsParams(lang, settings = {}) {
  const model = (settings.openAITtsModel || 'gpt-4o-mini-tts').trim();
  const isGptTts = model.includes('4o') || model.includes('mini-tts');
  let voice =
    lang === 'ko'
      ? settings.openAITtsVoiceKo || settings.openAITtsVoice || 'coral'
      : settings.openAITtsVoiceDe || settings.openAITtsVoice || 'sage';

  // Legacy tts-1 / tts-1-hd only accept the 9 classic voices
  if (!isGptTts && !LEGACY_VOICE_SET.has(voice)) {
    voice = lang === 'ko' ? 'coral' : 'sage';
  }
  return { model, voice, isGptTts };
}

function buildCacheKey(model, voice, lang, text) {
  return `${model}::${voice}::${lang}::${text}`;
}

async function fetchOrLoadOpenAIBlob(text, lang, settings) {
  const { model, voice, isGptTts } = resolveOpenAITtsParams(lang, settings);
  const cacheKey = buildCacheKey(model, voice, lang, text);

  // 1. Check persistent IndexedDB cache first ($0 & instant!)
  const cached = await getCachedClip(cacheKey);
  if (cached) {
    return { blob: cached, fromCache: true, model, voice };
  }

  // 2. Deduplicate simultaneous in-flight requests for the same text
  if (inflightFetches.has(cacheKey)) {
    const blob = await inflightFetches.get(cacheKey);
    return { blob, fromCache: false, model, voice };
  }

  const reqPromise = (async () => {
    const payload = {
      model,
      voice,
      input: text,
      response_format: 'mp3',
      // Always synthesize at natural 1.0x and adjust playbackRate locally (saves API cost!)
      speed: 1.0
    };
    if (isGptTts && LANG_INSTRUCTIONS[lang]) {
      payload.instructions = LANG_INSTRUCTIONS[lang];
    }

    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey.trim()}`
      },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const err = await res.json();
        if (err?.error?.message) detail = err.error.message;
      } catch {
        // ignore
      }
      throw new Error(detail);
    }

    const rawBlob = await res.blob();
    const mp3Blob = rawBlob.type ? rawBlob : new Blob([rawBlob], { type: 'audio/mpeg' });
    await putCachedClip(cacheKey, mp3Blob);
    return mp3Blob;
  })();

  inflightFetches.set(cacheKey, reqPromise);
  try {
    const blob = await reqPromise;
    return { blob, fromCache: false, model, voice };
  } finally {
    inflightFetches.delete(cacheKey);
  }
}

async function playAudioBlob(blob, rate = 0.9) {
  const audio = getSharedAudioEl();
  cleanupBlobUrl();
  const blobUrl = URL.createObjectURL(blob);
  activeBlobUrl = blobUrl;

  return new Promise((resolve, reject) => {
    audio.onended = () => {
      audio.onended = null;
      audio.onerror = null;
      cleanupBlobUrl();
      resolve();
    };
    audio.onerror = (e) => {
      audio.onended = null;
      audio.onerror = null;
      cleanupBlobUrl();
      reject(new Error('音声の再生に失敗しました'));
    };
    audio.src = blobUrl;
    const clampedRate = Math.min(1.5, Math.max(0.55, Number(rate) || 0.9));
    audio.playbackRate = clampedRate;
    if ('preservesPitch' in audio) audio.preservesPitch = true;
    if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.catch((err) => {
        audio.onended = null;
        audio.onerror = null;
        cleanupBlobUrl();
        reject(err);
      });
    }
  });
}

async function speakWithOpenAI(text, lang, settings, { onSource } = {}) {
  const { blob, fromCache, model, voice } = await fetchOrLoadOpenAIBlob(text, lang, settings);
  if (sequenceAborted) return;
  if (onSource) onSource({ engine: 'openai', fromCache, model, voice });
  await playAudioBlob(blob, settings.ttsRate);
}

export function speakText(text, lang = 'de', settings = {}, { onStart, onEnd, onError, onSource, onFallback } = {}) {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return Promise.resolve();

  stopSpeaking();
  sequenceAborted = false;

  if (isOpenAITtsReady(settings)) {
    unlockAudioGesture();
    if (onStart) onStart();
    return speakWithOpenAI(clean, lang, settings, { onSource })
      .then(() => {
        if (onEnd) onEnd();
      })
      .catch((err) => {
        if (sequenceAborted) {
          if (onEnd) onEnd();
          return;
        }
        console.warn('OpenAI TTS failed, falling back to browser TTS:', err);
        if (onFallback) onFallback(err);
        return speakNative(clean, lang, settings, { onEnd, onError });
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

export async function speakSentenceSequence(
  sentences,
  lang,
  settings,
  { onSentenceStart, onFinish, onFallback } = {}
) {
  stopSpeaking();
  sequenceAborted = false;

  const useOpenAI = isOpenAITtsReady(settings);
  if (useOpenAI) unlockAudioGesture();

  let fallbackNotified = false;

  for (let i = 0; i < sentences.length; i++) {
    if (sequenceAborted) break;
    const s = sentences[i];
    const text = (typeof s === 'string' ? s : s.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    if (onSentenceStart) onSentenceStart(i);

    if (useOpenAI) {
      // Look-ahead prefetch next sentence into IndexedDB cache while current sentence plays!
      if (i + 1 < sentences.length) {
        const nextItem = sentences[i + 1];
        const nextText = (typeof nextItem === 'string' ? nextItem : nextItem.text || '').replace(/\s+/g, ' ').trim();
        if (nextText) {
          fetchOrLoadOpenAIBlob(nextText, lang, settings).catch(() => {});
        }
      }

      try {
        await speakWithOpenAI(text, lang, settings);
      } catch (err) {
        if (sequenceAborted) break;
        console.warn('OpenAI sequence TTS fallback:', err);
        if (!fallbackNotified && onFallback) {
          fallbackNotified = true;
          onFallback(err);
        }
        await new Promise((resolve) => {
          if (sequenceAborted) return resolve();
          speakNative(text, lang, settings, { onEnd: resolve, onError: resolve });
        });
      }
    } else {
      await new Promise((resolve) => {
        if (sequenceAborted) return resolve();
        speakNative(text, lang, settings, { onEnd: resolve, onError: resolve });
      });
    }

    if (sequenceAborted) break;
    await new Promise((r) => setTimeout(r, 240));
  }

  if (onFinish) onFinish();
}
