import { Router } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { developmentPackage } from '../domain/developmentPackage.js';
import { account } from './profile.js';

// Mounted behind requireAuth. A preview never grants access to the live chats collection.
export const previewChat = Router({ mergeParams: true });
previewChat.use(async (req, res, next) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid);
  const tutor = user.role === 'tutor';
  const preview = await developmentPackage(uid, undefined, tutor);
  const c = preview?.contract;
  if (
    !c?.simulation ||
    c.status !== 'ACTIVE' ||
    c.id !== req.params.id ||
    uid !== (tutor ? c.tutorId : c.userId)
  ) {
    return res.status(403).json({ message: 'Bạn không có quyền truy cập hội thoại thử nghiệm này.' });
  }
  res.locals.roomId = c.id;
  res.set('Cache-Control', 'private, no-store');
  next();
});

const messages = (id: string) => db.collection('dev_package_chats').doc(id).collection('messages');
previewChat.get('/', async (req, res) => {
  const since = Number(req.query.since ?? 0);
  if (!Number.isSafeInteger(since) || since < 0 || since > Date.now() + 60000)
    return res.status(400).json({ message: 'Thời gian tải tin nhắn không hợp lệ.' });
  const stream = messages(res.locals.roomId);
  const query =
    req.query.latest === '1'
      ? stream.orderBy('createdAt', 'desc').limit(1)
      : stream.where('createdAt', '>=', Timestamp.fromMillis(since)).orderBy('createdAt', 'asc');
  const snapshot = await query.get();
  res.json(
    snapshot.docs.map(doc => ({
      id: doc.id,
      senderId: doc.get('senderId'),
      text: doc.get('text'),
      createdAtMs: Math.floor(doc.get('createdAt').toMillis()),
    })),
  );
});
previewChat.post('/', async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 4000)
    return res.status(400).json({ message: 'Tin nhắn cần có từ 1 đến 4.000 ký tự.' });
  const senderId = req.firebaseUser!.uid;
  const ref = messages(res.locals.roomId).doc();
  const write = await ref.create({ senderId, text, createdAt: FieldValue.serverTimestamp() });
  res.status(201).json({ id: ref.id, senderId, text, createdAtMs: Math.floor(write.writeTime.toMillis()) });
});
