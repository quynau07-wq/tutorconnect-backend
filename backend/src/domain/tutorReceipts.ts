import { db } from '../config/firebase.js';

type Row = FirebaseFirestore.DocumentData;

// These are center receipts attributed to a tutor, not tutor payouts.
export function verifiedReceipt(payment: Row, order?: Row): number {
  if (!order || order.environment !== 'production' || order.status !== 'paid' ||
      order.needsReview !== false || payment.status !== 'paid' || payment.recipient !== 'CENTER' ||
      !['momo','zalopay'].includes(order.provider) || payment.provider !== order.provider ||
      !payment.providerTransactionId || payment.providerTransactionId !== order.providerTransactionId ||
      payment.stage !== order.stage || payment.userId !== order.userId ||
      !Number.isSafeInteger(payment.amount) || payment.amount <= 0) return 0;
  const lines: Row[] = order.lines ?? [order];
  if (!Array.isArray(lines) || lines.reduce((sum, l) => sum + l.amount, 0) !== order.amount) return 0;
  const matches = lines.filter(l => l.contractId === payment.contractId);
  return matches.length === 1 && matches[0].amount === payment.amount ? Math.max(0,payment.amount-(payment.refunded||0)) : 0;
}

export async function tutorReceipts(uid: string) {
  const docs = await db.collection('payments').where('tutorId', '==', uid).get();
  const payments = docs.docs.filter(doc => {
    const p = doc.data();
    return p.status === 'paid' && ['FIRST','BALANCE'].includes(p.stage) &&
      doc.id === p.contractId + '_' + p.stage && typeof p.orderId === 'string' && p.orderId;
  });
  const ids = [...new Set(payments.map(doc => doc.get('orderId') as string))];
  const orders = new Map<string, Row | undefined>();
  for (let i = 0; i < ids.length; i += 200) {
    const batch = await db.getAll(...ids.slice(i, i + 200).map(id => db.collection('payment_orders').doc(id)));
    batch.forEach(doc => orders.set(doc.id, doc.data()));
  }
  const totals = new Map<string, number>();
  for (const doc of payments) {
    const p = doc.data();
    totals.set(p.contractId, (totals.get(p.contractId) || 0) + verifiedReceipt(p, orders.get(p.orderId)));
  }
  return totals;
}
