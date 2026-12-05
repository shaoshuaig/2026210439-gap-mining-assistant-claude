// PDF 解析：逐页提取文字（pdfjs-dist，Node 端）。无文字层判定：每页平均少于 50 个字符（清单 I4）
const path = require('path');
const { pathToFileURL } = require('url');

const PDFJS_DIR = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')));
let pdfjsPromise = null;
function pdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import(pathToFileURL(path.join(PDFJS_DIR, 'legacy/build/pdf.mjs')).href);
  return pdfjsPromise;
}

const MIN_AVG_CHARS = 50;

async function parsePdf(buffer) {
  const lib = await pdfjs();
  let doc;
  try {
    doc = await lib.getDocument({
      data: new Uint8Array(buffer),
      cMapUrl: path.join(PDFJS_DIR, 'cmaps') + path.sep,
      cMapPacked: true,
      standardFontDataUrl: path.join(PDFJS_DIR, 'standard_fonts') + path.sep,
      verbosity: 0,
      isEvalSupported: false
    }).promise;
  } catch (e) {
    return { ok: false, reason: '文件损坏或已加密，无法打开', pages: [], numPages: 0, chars: 0 };
  }
  try {
    const pages = [];
    let chars = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const text = tc.items.map((it) => (it.str || '') + (it.hasEOL ? '\n' : '')).join('');
      pages.push(text);
      chars += text.replace(/\s+/g, '').length;
      page.cleanup();
    }
    const avg = doc.numPages ? chars / doc.numPages : 0;
    const cjk = pages.join('').match(/[㐀-鿿]/g);
    const lang = cjk && cjk.length > chars * 0.1 ? 'zh' : 'en';
    if (avg < MIN_AVG_CHARS) {
      return { ok: false, noText: true, reason: '没有文字层（可能是扫描版），默认不做文字识别（OCR），已跳过', pages, numPages: doc.numPages, chars, lang };
    }
    return { ok: true, reason: '', pages, numPages: doc.numPages, chars, lang };
  } catch (e) {
    return { ok: false, reason: '解析出错：' + (e && e.message ? e.message : '未知错误'), pages: [], numPages: 0, chars: 0 };
  } finally {
    try { await doc.destroy(); } catch (_) {}
  }
}

module.exports = { parsePdf, PDFJS_DIR };
