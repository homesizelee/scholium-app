/**
 * SCHOLIUM Audio / TTS Engine v5.3
 * - Cost-optimal OpenAI Neural TTS (`gpt-4o-mini-tts` default with native DE/KO academic instructions)
 * - Persistent on-device IndexedDB ArrayBuffer cache (`scholium_audio_cache_v2`):
 *   Stores raw ArrayBuffer bytes (immune to WebKit/WKWebView IndexedDB Blob handle bugs!).
 *   Repeat listens are $0, instant, and work offline even across app updates.
 * - Safe playbackRate handling (defaultPlaybackRate + post-loadedmetadata/playing apply,
 *   automatic self-healing retry & cache eviction if any clip fails to decode/play).
 * - Race-free audio gesture unlock for iOS/iPadOS Safari & macOS WKWebView.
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

// v2 stores pure ArrayBuffer bytes (NOT Blob) to prevent macOS WKWebView & Safari IDB Blob errors
const AUDIO_CACHE_DB = 'scholium_audio_cache_v2';
const AUDIO_CACHE_STORE = 'clips';
const MAX_CACHE_CLIPS = 2500;
const SILENT_WAV_URI = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

let cachedVoices = [];
let activeUtterance = null;
let sharedAudioEl = null;
let audioUnlocked = false;
let activeBlobUrl = null;
let sequenceAborted = false;
const inflightFetches = new Map();
let audioDbPromise = null;

// Web Audio API boost chain (GainNode + DynamicsCompressorNode) to fix low OpenAI TTS loudness
let audioCtx = null;
let gainNode = null;
let compressorNode = null;
let mediaSourceNode = null;
let wiredAudioEl = null;

function ensureAudioBoostContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctx();
      gainNode = audioCtx.createGain();
      gainNode.gain.value = 2.2;
      compressorNode = audioCtx.createDynamicsCompressor();
      compressorNode.threshold.value = -3;
      compressorNode.knee.value = 12;
      compressorNode.ratio.value = 6;
      compressorNode.attack.value = 0.005;
      compressorNode.release.value = 0.12;
      gainNode.connect(compressorNode);
      compressorNode.connect(audioCtx.destination);
    } catch {
      audioCtx = null;
      return null;
    }
  }
  return audioCtx;
}

async function attachAudioBoost(audio, volumeBoost = 2.2) {
  const boost = Math.min(3.5, Math.max(0.5, Number(volumeBoost) || 2.2));
  const ctx = ensureAudioBoostContext();
  if (!ctx || !gainNode) return;
  try {
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (ctx.state !== 'running') return;
    gainNode.gain.setValueAtTime(boost, ctx.currentTime);
    if (wiredAudioEl !== audio) {
      if (mediaSourceNode) {
        try {
          mediaSourceNode.disconnect();
        } catch {
          // ignore
        }
      }
      mediaSourceNode = ctx.createMediaElementSource(audio);
      mediaSourceNode.connect(gainNode);
      wiredAudioEl = audio;
    }
  } catch (err) {
    console.warn('Web Audio boost skipped, using standard audio output:', err);
  }
}

/* ================= Persistent IndexedDB ArrayBuffer Cache ================= */
function openAudioCacheDB() {
  if (audioDbPromise) return audioDbPromise;
  audioDbPromise = new Promise((resolve) => {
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

async function getCachedBuffer(key) {
  const db = await openAudioCacheDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(AUDIO_CACHE_STORE);
      const req = store.get(key);
      req.onsuccess = () => {
        const rec = req.result;
        if (rec && rec.buffer && rec.buffer.byteLength > 256) {
          rec.lastUsedAt = Date.now();
          try {
            store.put(rec);
          } catch {
            // ignore touch error
          }
          resolve(rec.buffer);
        } else {
          if (rec) {
            try {
              store.delete(key);
            } catch {
              // ignore
            }
          }
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function putCachedBuffer(key, buffer) {
  const db = await openAudioCacheDB();
  if (!db || !buffer || buffer.byteLength <= 256) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(AUDIO_CACHE_STORE);
      store.put({
        key,
        buffer,
        size: buffer.byteLength,
        createdAt: Date.now(),
        lastUsedAt: Date.now()
      });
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

async function deleteCachedBuffer(key) {
  const db = await openAudioCacheDB();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
      tx.objectStore(AUDIO_CACHE_STORE).delete(key);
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
          bytes += cursor.value?.size || cursor.value?.buffer?.byteLength || 0;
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

function resetSharedAudioEl() {
  if (sharedAudioEl) {
    try {
      sharedAudioEl.onended = null;
      sharedAudioEl.onerror = null;
      sharedAudioEl.onloadedmetadata = null;
      sharedAudioEl.onplaying = null;
      sharedAudioEl.pause();
      sharedAudioEl.removeAttribute('src');
      sharedAudioEl.load();
    } catch {
      // ignore
    }
  }
  if (mediaSourceNode) {
    try {
      mediaSourceNode.disconnect();
    } catch {
      // ignore
    }
    mediaSourceNode = null;
  }
  wiredAudioEl = null;
  sharedAudioEl = null;
  audioUnlocked = false;
}

// Race-free gesture unlock: unlocks BOTH <audio> and Web Audio AudioContext synchronously on tap
export function unlockAudioGesture() {
  const ctx = ensureAudioBoostContext();
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  if (audioUnlocked) return;
  try {
    const el = getSharedAudioEl();
    audioUnlocked = true;
    el.src = SILENT_WAV_URI;
    const p = el.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (el.src === SILENT_WAV_URI) {
          el.pause();
          el.currentTime = 0;
        }
      }).catch(() => {
        audioUnlocked = false;
      });
    }
  } catch {
    audioUnlocked = false;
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
      sharedAudioEl.onloadedmetadata = null;
      sharedAudioEl.onplaying = null;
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
  return settings.provider === 'openai' || key.startsWith('sk-');
}

function resolveOpenAITtsParams(lang, settings = {}) {
  const model = (settings.openAITtsModel || 'gpt-4o-mini-tts').trim();
  const isGptTts = model.includes('4o') || model.includes('mini-tts');
  let voice =
    lang === 'ko'
      ? settings.openAITtsVoiceKo || settings.openAITtsVoice || 'coral'
      : settings.openAITtsVoiceDe || settings.openAITtsVoice || 'sage';

  if (!isGptTts && !LEGACY_VOICE_SET.has(voice)) {
    voice = lang === 'ko' ? 'coral' : 'sage';
  }
  return { model, voice, isGptTts };
}

function buildCacheKey(model, voice, lang, text) {
  return `${model}::${voice}::${lang}::${text}`;
}

async function fetchOrLoadOpenAIBuffer(text, lang, settings, { bypassCache = false } = {}) {
  const { model, voice, isGptTts } = resolveOpenAITtsParams(lang, settings);
  const cacheKey = buildCacheKey(model, voice, lang, text);

  if (!bypassCache) {
    const cached = await getCachedBuffer(cacheKey);
    if (cached) {
      return { buffer: cached, fromCache: true, model, voice, cacheKey };
    }
  }

  if (inflightFetches.has(cacheKey)) {
    const buffer = await inflightFetches.get(cacheKey);
    return { buffer, fromCache: false, model, voice, cacheKey };
  }

  const reqPromise = (async () => {
    const payload = {
      model,
      voice,
      input: text,
      response_format: 'mp3',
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

    const buffer = await res.arrayBuffer();
    if (!buffer || buffer.byteLength <= 256) {
      throw new Error('OpenAI から空の音声データが返されました');
    }
    await putCachedBuffer(cacheKey, buffer);
    return buffer;
  })();

  inflightFetches.set(cacheKey, reqPromise);
  try {
    const buffer = await reqPromise;
    return { buffer, fromCache: false, model, voice, cacheKey };
  } finally {
    inflightFetches.delete(cacheKey);
  }
}

function arrayBufferToMp3DataUri(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return 'data:audio/mpeg;base64,' + btoa(binary);
}

function applySafePlaybackRate(audio, rate) {
  const clamped = Math.min(1.5, Math.max(0.55, Number(rate) || 0.9));
  try {
    if ('preservesPitch' in audio) audio.preservesPitch = true;
    if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
    audio.defaultPlaybackRate = clamped;
    audio.playbackRate = clamped;
  } catch {
    // ignore unsupported rate error
  }
}

async function playSourceOnAudio(srcUrl, rate, { isBlob = false, volumeBoost = 2.2 } = {}) {
  const audio = getSharedAudioEl();
  const clampedRate = Math.min(1.5, Math.max(0.55, Number(rate) || 0.9));
  audio.volume = 1.0;
  await attachAudioBoost(audio, volumeBoost);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err = null) => {
      if (settled) return;
      settled = true;
      audio.onended = null;
      audio.onerror = null;
      audio.onloadedmetadata = null;
      audio.onplaying = null;
      if (isBlob) cleanupBlobUrl();
      if (err) {
        resetSharedAudioEl();
        reject(err);
      } else {
        resolve();
      }
    };

    audio.onended = () => finish(null);
    audio.onerror = () => {
      const code = audio.error?.code;
      finish(new Error(`音声デコード/再生エラー (code ${code || '?'})`));
    };
    // Apply playbackRate ONLY once metadata is loaded & playback starts (prevents WebKit >=1.0x bug!)
    audio.onloadedmetadata = () => applySafePlaybackRate(audio, clampedRate);
    audio.onplaying = () => applySafePlaybackRate(audio, clampedRate);

    // Reset rate to 1.0 before switching src so WebKit initializes the audio pipeline cleanly
    try {
      audio.defaultPlaybackRate = 1.0;
      audio.playbackRate = 1.0;
    } catch {
      // ignore
    }

    audio.src = srcUrl;
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.catch((err) => {
        if (sequenceAborted) {
          finish(null);
        } else {
          finish(err);
        }
      });
    }
  });
}

async function playAudioBuffer(buffer, rate = 0.9, volumeBoost = 2.2) {
  // Primary path: fresh memory-backed Blob from ArrayBuffer (fast & zero copy overhead)
  cleanupBlobUrl();
  const freshBlob = new Blob([buffer], { type: 'audio/mpeg' });
  const blobUrl = URL.createObjectURL(freshBlob);
  activeBlobUrl = blobUrl;

  try {
    await playSourceOnAudio(blobUrl, rate, { isBlob: true, volumeBoost });
    return;
  } catch (blobErr) {
    if (sequenceAborted) return;
    console.warn('Blob playback failed, retrying via data URI:', blobErr);
  }

  // Fallback path 1: data:audio/mpeg;base64 URI (100% bypasses WKWebView blob: URL glitches!)
  const dataUri = arrayBufferToMp3DataUri(buffer);
  await playSourceOnAudio(dataUri, rate, { isBlob: false, volumeBoost });
}

async function speakWithOpenAI(text, lang, settings, { onSource } = {}) {
  const boost = settings.ttsVolumeBoost ?? 2.2;
  let clip = await fetchOrLoadOpenAIBuffer(text, lang, settings);
  if (sequenceAborted) return;

  try {
    if (onSource) onSource({ engine: 'openai', fromCache: clip.fromCache, model: clip.model, voice: clip.voice });
    await playAudioBuffer(clip.buffer, settings.ttsRate, boost);
  } catch (playErr) {
    if (sequenceAborted) return;
    // Self-healing: if a cached clip ever fails to play, evict it and re-fetch once cleanly!
    if (clip.fromCache) {
      console.warn('Cached clip failed to play; evicting & re-fetching once:', playErr);
      await deleteCachedBuffer(clip.cacheKey);
      clip = await fetchOrLoadOpenAIBuffer(text, lang, settings, { bypassCache: true });
      if (sequenceAborted) return;
      if (onSource) onSource({ engine: 'openai', fromCache: false, model: clip.model, voice: clip.voice });
      await playAudioBuffer(clip.buffer, settings.ttsRate, boost);
      return;
    }
    throw playErr;
  }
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
      if (i + 1 < sentences.length) {
        const nextItem = sentences[i + 1];
        const nextText = (typeof nextItem === 'string' ? nextItem : nextItem.text || '').replace(/\s+/g, ' ').trim();
        if (nextText) {
          fetchOrLoadOpenAIBuffer(nextText, lang, settings).catch(() => {});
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
