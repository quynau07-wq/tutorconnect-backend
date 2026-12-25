import { Router } from 'express';
import { db } from '../config/firebase.js';
import { account } from './profile.js';
import { requireFinanceAdmin } from '../middleware/admin.js';
import { balance, readWallet, walletRef, summary } from '../domain/wallet.js';
import {
  requestRefund,
  quoteRefund,
  reviewRefund,
  reconcileRefund,
} from '../domain/refunds.js';
import { tutorDecision } from '../domain/tutorConsent.js';
import { contractLessons } from '../domain/lessonSchedule.js';

export const walletRouter = Router();
const load = async (name: string, uid?: string) => {
  const col = db.collection(name);
  const result = await (uid ? col.where('userId', '==', uid) : col).get();
  return result.docs
    .map(d => ({ id: d.id, ...d.data() } as FirebaseFirestore.DocumentData))
    .sort((a, b) => b.at - a.at);
};
async function history(uid?: string) {
  const [entries, requests, payments] = await Promise.all(
    ['wallet_entries', 'refund_requests', 'payments'].map(n => load(n, uid)),
  );
  return {
    entries,
    requests: requests.map(({ credits, transaction, ...r }) => r),
    payments: payments.map(p => ({
      id: p.id,
      userId: p.userId,
      ...summary(p),
      amount: p.amount,
      walletAmount: p.walletAmount || 0,
      refunded: p.refunded || 0,
      status: p.status,
      orderId: p.orderId,
      provider: p.provider,
      stage: p.stage,
      at: p.at || p.createdAt?.toMillis?.() || 0,
    })),
  };
}
walletRouter.get('/admin', ...requireFinanceAdmin, async (_req, res) => {
  const data = await history();
  const orders = await load('payment_orders');
  const users = new Map<string, string>();
  const ids = [
    ...new Set(
      [...data.requests, ...data.entries, ...orders, ...data.payments]
        .map(r => r.userId)
        .filter(Boolean),
    ),
  ];
  for (let i = 0; i < ids.length; i += 40)
    await Promise.all(
      ids.slice(i, i + 40).map(async uid => {
        const a = (await db.collection('users').doc(uid).get()).data();
        users.set(
          uid,
          [a?.displayName, a?.email].filter(Boolean).join(' · ') || uid,
        );
      }),
    );
  res.json({
    ...data,
    users: Object.fromEntries(users),
    orders: orders.map(o => ({
      id: o.id,
      userId: o.userId,
      amount: o.amount,
      walletAmount: o.walletAmount || 0,
      at: o.appTime || o.createdAt?.toMillis?.() || 0,
      status: o.needsReview ? 'REVIEW' : o.status,
      provider: o.provider,
      items: o.items,
      transaction: o.providerTransactionId,
    })),
  });
});
walletRouter.post('/admin/:id', ...requireFinanceAdmin, async (req, res) => {
  const id = String(req.params.id);
  if (req.body.action === 'CHECK') await reconcileRefund(id);
  else
    await reviewRefund(
      id,
      req.firebaseUser!.uid,
      req.body.action,
      req.body.note ?? '',
    );
  res.json({ ok: true });
});
walletRouter.post('/tutor/:id', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'tutor');
  await tutorDecision(
    String(req.params.id),
    uid,
    req.body.decision,
    req.body.reason,
  );
  res.json({ ok: true });
});
walletRouter.get('/earnings', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'tutor');
  const docs = await db
    .collection('learning_contracts')
    .where('tutorId', '==', uid)
    .get();
  const receipts = await db
    .collection('payments')
    .where('tutorId', '==', uid)
    .get();
  const paid = new Set(
    receipts.docs.filter(d => d.data().status === 'paid').map(d => d.id),
  );
  const entries = docs.docs
    .flatMap(d => {
      const c = d.data();
      if (c.simulation || !Number.isSafeInteger(c.firstAmount)) return [];
      return contractLessons(d.id, c).flatMap((l, i) =>
        l.status === 'COMPLETED' &&
        l.attendanceStatus !== 'DISPUTED' &&
        paid.has(d.id + (i ? '_BALANCE' : '_FIRST'))
          ? [
              {
                ...summary(c),
                id: l.id,
                at: Date.parse(l.date + 'T' + l.startTime + ':00+07:00'),
                index: i + 1,
                amount: c.firstAmount,
              },
            ]
          : [],
      );
    })
    .sort((a, b) => b.at - a.at);
  res.json({ entries });
});
walletRouter.use(async (req, _res, next) => {
  if (
    (await account(req.firebaseUser!.uid, 'user')).usageRole ===
    'LINKED_STUDENT'
  )
    throw Error('Chỉ chủ tài khoản được quản lý ví.');
  next();
});
walletRouter.get('/', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const w = readWallet((await walletRef(uid).get()).data());
  res.json({
    balance: balance(w),
    held: w.held,
    credits: w.credits,
    ...(await history(uid)),
  });
});
walletRouter.get('/quote/:id', async (req, res) => {
  const q = await db.runTransaction(tx =>
    quoteRefund(tx, String(req.params.id), req.firebaseUser!.uid),
  );
  res.json({ amount: q.amount, count: q.count, external: q.external });
});
walletRouter.post('/refunds', async (req, res) => {
  res.json(await requestRefund(req.firebaseUser!.uid, req.body));
});
