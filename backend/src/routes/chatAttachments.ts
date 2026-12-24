import express from 'express';
import { randomUUID } from 'node:crypto';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { requireAuth } from '../middleware/auth.js';
import { account } from './profile.js';

export const chatFiles = express.Router();
const chunk = 512 * 1024;
const limit = 14 * 1024 * 1024;
const types: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heif: 'image/heif',
  heic: 'image/heic',
  pdf: 'application/pdf',
  txt: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
function format(bytes: Buffer, name: string) {
  const ext = name.split('.').pop()!.toLowerCase();
  const head = bytes.subarray(0, 12).toString('latin1');
  const signatures: Record<string, boolean> = {
    jpg: head.startsWith('\xff\xd8\xff'),
    jpeg: head.startsWith('\xff\xd8\xff'),
    png: head.startsWith('\x89PNG\r\n\x1a\n'),
    gif: /^GIF8[79]a/.test(head),
    webp: head.startsWith('RIFF') && head.endsWith('WEBP'),
    heic: head.slice(4, 8) === 'ftyp',
    heif: head.slice(4, 8) === 'ftyp',
    doc: head.startsWith('\xd0\xcf\x11\xe0'),
    docx: head.startsWith('PK\x03\x04') && bytes.includes('word/'),
    pdf: head.startsWith('%PDF-'),
    txt: !bytes.includes(0),
  };
  if (signatures[ext] !== true)
    throw new Error('Vui lòng chọn ảnh, PDF, Word hoặc TXT đúng định dạng.');
  return types[ext];
}
async function member(uid: string, id: string, tx?: Transaction) {
  const get = (collection: string, key: string) => {
    const ref = db.collection(collection).doc(key);
    return tx ? tx.get(ref) : ref.get();
  };
  const c = (await get('learning_contracts', id)).data();
  if (
    c &&
    !c.simulation &&
    [
      'FIRST_SCHEDULED',
      'AWAIT_DECISION',
      'WAIT_BALANCE',
      'ACTIVE',
      'COMPLETED',
    ].includes(c.status)
  ) {
    if (uid === c.userId || uid === c.tutorId) return;
    if (c.learnerId) {
      const l = (await get('learners', c.learnerId)).data();
      if (
        l &&
        l.userId === c.userId &&
        l.status !== 'ARCHIVED' &&
        l.linkedStudentUid === uid
      )
        return;
    }
  }
  throw new Error('Bạn không có quyền truy cập hội thoại này.');
}
chatFiles.use('/:id', requireAuth, async (req, res, next) => {
  if (
    typeof req.params.id !== 'string' ||
    !/^[\w-]{1,160}$/.test(req.params.id)
  )
    return res.sendStatus(400);
  const uid = req.firebaseUser!.uid;
  await account(uid);
  await member(uid, req.params.id);
  next();
});
const part = (key: string, i: number) =>
  db.collection('chat_uploads/' + key + '/parts').doc(String(i));
chatFiles.post(
  '/:id',
  express.raw({
    type: 'multipart/form-data',
    limit: limit + 65536,
    inflate: false,
  }),
  async (req, res) => {
    const { id } = req.params;
    const uid = req.firebaseUser!.uid;
    if (!Buffer.isBuffer(req.body)) throw new Error('Thiếu tệp đính kèm.');
    const form = await new Request('http://localhost', {
      method: 'POST',
      headers: { 'content-type': req.get('content-type')! },
      body: new Uint8Array(req.body),
    }).formData();
    const file = form.get('file');
    const text = String(form.get('text') || '').trim();
    if (
      !file ||
      typeof file === 'string' ||
      !file.size ||
      file.size > limit ||
      text.length > 4000
    )
      throw new Error(
        'Tệp phải có nội dung, tối đa 14 MB và chú thích tối đa 4.000 ký tự.',
      );
    const name = String(form.get('name') || file.name)
      .replace(/[\\/\x00-\x1f\u202a-\u202e]/g, '_')
      .trim()
      .slice(-140);
    const bytes = Buffer.from(await file.arrayBuffer());
    const type = format(bytes, name);
    const key = randomUUID();
    const parts = Array.from(
      { length: Math.ceil(bytes.length / chunk) },
      (_, i) => part(key, i),
    );
    const attachment = {
      name,
      type,
      size: file.size,
      path: 'chats/' + id + '/' + uid + '/' + key,
      url: 'tc-file:' + key,
    };
    // Chunks stay private. Publish the message only after all writes succeed.
    const writes = await Promise.allSettled(
      parts.map((p, i) =>
        p.set({ bytes: bytes.subarray(i * chunk, (i + 1) * chunk) }),
      ),
    );
    if (writes.some(w => w.status === 'rejected')) {
      await Promise.allSettled(parts.map(p => p.delete()));
      throw new Error('Chưa lưu được tệp. Vui lòng thử lại.');
    }
    const metaRef = db.collection('chat_uploads').doc(key);
    try {
      await db.runTransaction(async tx => {
        await member(uid, id, tx);
        tx.create(metaRef, {
          contractId: id,
          senderId: uid,
          name,
          type,
          size: file.size,
          createdAt: FieldValue.serverTimestamp(),
        });
        tx.create(db.collection('chats/' + id + '/messages').doc(key), {
          senderId: uid,
          text,
          attachment,
          type: type.startsWith('image/') ? 'image' : 'file',
          createdAt: FieldValue.serverTimestamp(),
        });
      });
    } catch (error) {
      // A network timeout can hide a successful commit. Never remove published parts.
      const published = await metaRef.get();
      if (!published.exists) {
        await Promise.allSettled(parts.map(p => p.delete()));
        throw error;
      }
    }
    res.json({ id: key });
  },
);
chatFiles.get('/:id/:key', async (req, res) => {
  const { id, key } = req.params;
  if (!/^[a-f0-9-]{36}$/.test(key)) return res.sendStatus(404);
  const meta = (await db.collection('chat_uploads').doc(key).get()).data();
  if (!meta || meta.contractId !== id) return res.sendStatus(404);
  const parts = await Promise.all(
    Array.from({ length: Math.ceil(meta.size / chunk) }, (_, i) =>
      part(key, i).get(),
    ),
  );
  const bytes = Buffer.concat(parts.map(p => p.data()!.bytes));
  if (bytes.length !== meta.size) throw new Error('Tệp chưa đầy đủ.');
  res
    .set({
      'Cache-Control': 'private, no-store',
      'Content-Type': meta.type,
      'Content-Disposition':
        "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name),
    })
    .send(bytes);
});
