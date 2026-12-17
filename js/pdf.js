/**
 * SCHOLIUM Client-Side PDF Parser
 * Uses Mozilla PDF.js (loaded on demand from CDN) to extract text page-by-page,
 * plus Base64 encoder for Gemini Native Multimodal PDF ingestion.
 */

const PDFJS_SOURCES = [
  {
    lib: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.min.mjs',
    worker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.worker.min.mjs'
  },
  {
    lib: 'https://unpkg.com/pdfjs-dist@4.8.69/build/pdf.min.mjs',
    worker: 'https://unpkg.com/pdfjs-dist@4.8.69/build/pdf.worker.min.mjs'
  }
];

let pdfjsLibPromise = null;

async function loadPdfJs() {
  if (pdfjsLibPromise) return pdfjsLibPromise;
  pdfjsLibPromise = (async () => {
    let lastErr = null;
    for (const src of PDFJS_SOURCES) {
      try {
        const mod = await import(src.lib);
        if (mod && mod.GlobalWorkerOptions) {
          mod.GlobalWorkerOptions.workerSrc = src.worker;
        }
        return mod;
      } catch (err) {
        lastErr = err;
      }
    }
    pdfjsLibPromise = null;
    throw lastErr || new Error('PDF.js の読み込みに失敗しました（オフラインの可能性があります）。');
  })();
  return pdfjsLibPromise;
}

export function detectLanguageFromText(text) {
  const sample = (text || '').slice(0, 4000);
  const hangulMatches = sample.match(/[\uAC00-\uD7A3]/g) || [];
  if (hangulMatches.length >= 15) return 'ko';
  const germanSignals = sample.match(/[äöüÄÖÜß]|\b(der|die|das|und|ist|eine|einer|werden|wurde|Musik|nicht|auch|durch|sich)\b/g) || [];
  if (germanSignals.length >= 8) return 'de';
  return hangulMatches.length > 3 ? 'ko' : 'de';
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('PDFファイルの読み込みに失敗しました。'));
    reader.readAsDataURL(file);
  });
}

export async function extractPdfPages(file, onProgress) {
  const arrayBuffer = await file.arrayBuffer();
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({ data: arrayBuffer });
  const pdf = await loadingTask.promise;
  const numPages = pdf.numPages;
  const pages = [];

  for (let p = 1; p <= numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    let lastY = null;
    let pageText = '';
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const y = item.transform ? item.transform[5] : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 6) {
        pageText += '\n';
      } else if (pageText && !pageText.endsWith(' ') && !pageText.endsWith('\n') && !pageText.endsWith('-')) {
        pageText += ' ';
      }
      pageText += item.str;
      lastY = y;
    }
    // Fix German hyphenated line breaks like "Musik-\nwissenschaft"
    const cleaned = pageText
      .replace(/([a-zäöüßA-ZÄÖÜ])-\n([a-zäöüß])/g, '$1$2')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    pages.push({ pageNum: p, text: cleaned });
    if (onProgress) onProgress(p, numPages);
  }

  const fullText = pages.map((p) => p.text).join('\n\n');
  const detectedLanguage = detectLanguageFromText(fullText);

  return {
    fileName: file.name,
    fileSize: file.size,
    numPages,
    pages,
    detectedLanguage,
    totalChars: fullText.length
  };
}

export function slicePagesText(pages, startPage = 1, endPage = 5, maxChars = 18000) {
  const s = Math.max(1, Number(startPage) || 1);
  const e = Math.max(s, Number(endPage) || s);
  const selected = pages
    .filter((p) => p.pageNum >= s && p.pageNum <= e)
    .map((p) => `--- [Page ${p.pageNum}] ---\n${p.text}`)
    .join('\n\n');
  return selected.slice(0, maxChars);
}
