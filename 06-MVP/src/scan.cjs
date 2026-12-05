const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const fs = require('node:fs/promises');
const run = promisify(execFile);
const OCR_TIMEOUT_MS = 5 * 60 * 1000;

// Write only the derived, searchable copy. An empty page may yield no text.
module.exports = async function recognize(input, output) {
  if (process.platform !== 'darwin') throw new Error('本版本的自动 OCR 需要 macOS');
  try {
    await run('swift', [path.join(__dirname, 'scan.swift'), input, output], { timeout: OCR_TIMEOUT_MS });
    return true;
  } catch (err) {
    await fs.rm(output, { force: true });
    if (err.code === 3) return false;
    if (err.killed) { const e = new Error('OCR 超时'); e.timeout = true; throw e; } // 单篇超时 5 分钟（AC-38 ④）
    throw new Error('本机 OCR 失败，请检查 Swift 与系统文字识别是否可用');
  }
};
