import type { Transaction, DocumentData } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { randomUUID } from 'node:crypto';

export type Credit = {
  orderId: string;
  amount: number;
  subject: string;
  learnerName: string;
  tutorName: string;
  contractId: string;
};
export type Wallet = { credits: Credit[]; held: number };
export const balance = (w: Wallet) =>
  w.credits.reduce((s, c) => s + c.amount, 0);
export const walletRef = (uid: string) =>
  db.collection('learning_wallets').doc(uid);
export function readWallet(data?: DocumentData): Wallet {
  const w: Wallet = {
    held: data?.held ?? 0,
    credits: (data?.credits ?? []).map((c: Credit) => ({ ...c })),
  };
  if (
    !Number.isSafeInteger(w.held) ||
    w.held < 0 ||
    !Number.isSafeInteger(balance(w)) ||
    w.credits.some(c => !Number.isSafeInteger(c.amount) || c.amount <= 0)
  )
    throw Error('Số dư chưa khớp. Vui lòng liên hệ trung tâm.');
  return w;
}
export function take(w: Wallet, n: number, source?: string) {
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Số tiền không hợp lệ.');
  const used: Credit[] = [];
  for (const c of w.credits) {
    if (!n) break;
    if (source && source !== c.orderId) continue;
    const amount = Math.min(c.amount, n);
    used.push({ ...c, amount });
    c.amount -= amount;
    n -= amount;
  }
  if (n) throw Error('Số dư khả dụng đã thay đổi. Vui lòng tải lại ví.');
  w.credits = w.credits.filter(c => c.amount);
  return used;
}
export function restore(w: Wallet, credits: Credit[]) {
  for (const c of credits) {
    const prior = w.credits.find(
      x => x.orderId === c.orderId && x.contractId === c.contractId,
    );
    if (prior) prior.amount += c.amount;
    else w.credits.push({ ...c });
  }
}
export function summary(c: DocumentData) {
  return {
    subject: c.subject || '',
    learnerName: c.learnerName || '',
    tutorName: c.tutorName || '',
  };
}
export function postWallet(
  tx: Transaction,
  userId: string,
  w: Wallet,
  kind: string,
  amount: number,
  reference: string,
  detail: DocumentData = {},
) {
  if (
    w.held < 0 ||
    !Number.isSafeInteger(w.held) ||
    !Number.isSafeInteger(balance(w))
  )
    throw Error('Cần kiểm tra lại số dư.');
  tx.set(walletRef(userId), { ...w, userId, balance: balance(w) });
  tx.create(db.collection('wallet_entries').doc(randomUUID()), {
    userId,
    kind,
    amount,
    reference,
    at: Date.now(),
    balance: balance(w),
    ...detail,
  });
}
export async function releaseHold(tx: Transaction, o: DocumentData) {
  if (!o.walletAmount || o.status !== 'pending') return;
  const w = readWallet((await tx.get(walletRef(o.userId))).data());
  w.held -= o.walletAmount;
  restore(w, o.walletCredits);
  postWallet(tx, o.userId, w, 'RELEASE', o.walletAmount, o.orderId, {
    items: o.items,
  });
}
export async function failOrder(
  tx: Transaction,
  id: string,
  reason: string,
  onlyUncreated = false,
) {
  const ref = db.collection('payment_orders').doc(id);
  const o = (await tx.get(ref)).data();
  if (o?.status !== 'pending' || (onlyUncreated && o.url)) return;
  await releaseHold(tx, o);
  tx.update(ref, { status: 'failed', failureReason: reason });
}
