// Large uploads cross the public proxy in small requests, then use the normal importer.
const { randomUUID } = require('node:crypto');
const express = require('express');

const CHUNK_SIZE = 4 * 1024 * 1024;
const IDLE_MS = 10 * 60 * 1000;

function chunkUploads({ maxZip, maxPdf, importFile }) {
  const router = express.Router();
  const uploads = new Map();
  let reserved = 0;

  function release(u) {
    if (u.parts) {
      reserved -= u.size;
      u.parts = null;
    }
  }
  function expire(u) {
    clearTimeout(u.timer);
    u.timer = setTimeout(() => {
      release(u);
      uploads.delete(u.id);
    }, IDLE_MS);
    u.timer.unref();
  }
  router.post('/', (req, res) => {
    const { name, size, batchId } = req.body || {};
    if (typeof name !== 'string' || name.length > 512 || !/\.(pdf|zip)$/i.test(name) ||
        !Number.isSafeInteger(size) || size <= 0 || size > (/\.zip$/i.test(name) ? maxZip : maxPdf) ||
        (batchId != null && !/^[a-f0-9]{32}$/.test(batchId))) {
      return res.status(400).json({ error: '文件名、大小或任务编号无效' });
    }
    if (uploads.size >= 64 || size + reserved > 2 * maxZip) {
      return res.status(429).json({ error: '上传队列已满，请稍后重试' });
    }
    const u = { id: randomUUID(), name, size, batchId, offset: 0, parts: [], status: 'uploading' };
    reserved += size;
    uploads.set(u.id, u);
    expire(u);
    res.json({ id: u.id, chunkSize: CHUNK_SIZE });
  });
  router.param('id', (req, res, next, id) => {
    const u = uploads.get(id);
    if (!u) return res.status(404).json({ error: '上传已过期，请重新选择文件' });
    req.upload = u;
    next();
  });
  router.put('/:id/:offset', express.raw({ type: 'application/octet-stream', limit: CHUNK_SIZE, inflate: false }), (req, res) => {
    const u = req.upload;
    const offset = Number(req.params.offset);
    const bytes = req.body;
    if (u.status !== 'uploading' || !Number.isSafeInteger(offset) || offset < 0 ||
        !Buffer.isBuffer(bytes) || !bytes.length || offset + bytes.length > u.size ||
        (bytes.length < 256 * 1024 && offset + bytes.length < u.size)) {
      return res.status(400).json({ error: '分片无效' });
    }
    // A repeated request after a lost response must not append the bytes twice.
    if (offset !== u.offset) return res.status(409).json({ offset: u.offset, error: '分片位置不一致' });
    u.parts.push(bytes);
    u.offset += bytes.length;
    expire(u);
    res.json({ offset: u.offset });
  });
  router.post('/:id/finish', (req, res) => {
    const u = req.upload;
    if (u.offset !== u.size) return res.status(400).json({ error: '文件尚未传完' });
    if (u.status === 'uploading') {
      u.status = 'processing';
      clearTimeout(u.timer);
      Promise.resolve().then(async () => {
        const buffer = Buffer.concat(u.parts, u.size);
        u.parts.length = 0;
        u.result = await importFile(u.batchId, u.name, buffer);
        u.status = 'done';
      }).catch(() => {
        u.result = { error: '导入文件失败，请重新选择文件' };
        u.status = 'done';
      }).finally(() => { release(u); expire(u); });
    }
    res.status(202).json({ status: u.status });
  });
  router.get('/:id', (req, res) => {
    const u = req.upload;
    res.set('Cache-Control', 'no-store').json({ status: u.status, result: u.result });
  });
  return router;
}
module.exports = chunkUploads;
