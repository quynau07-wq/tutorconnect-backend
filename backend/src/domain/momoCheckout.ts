import { prepareCheckout, type CheckoutSelection } from './checkoutSelection.js';
import { randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { createMomoPayment, momoConfig } from '../services/momo.js';

export async function momoCheckout(
  contractId: string,
  uid: string,
  config: NonNullable<ReturnType<typeof momoConfig>>,
  selection: CheckoutSelection = {},
) {
  const order = await db.runTransaction(async tx => {
    const { stage, amount, lines, previous, attach } = await prepareCheckout(
      tx,
      uid,
      contractId,
      selection,
      'momo',
    );
    if (amount < 1000 || amount > 50000000)
      throw new Error('MoMo hỗ trợ số tiền từ 1.000 đến 50.000.000 đồng.');
    if (previous)
      return previous as {
        orderId: string;
        requestId: string;
        amount: number;
        orderInfo: string;
        url?: string;
      };
    const orderId = `TC-${randomUUID()}`;
    const created = {
      orderId,
      requestId: orderId,
      contractId,
      userId: uid,
      stage,
      amount,
      lines,
      orderInfo: `TutorConnect ${stage} ${contractId}`,
      provider: 'momo',
      environment: 'sandbox',
      status: 'pending',
      createdAt: FieldValue.serverTimestamp(),
    };
    tx.create(db.collection('payment_orders').doc(orderId), created);
    attach(orderId);
    return { ...created, url: undefined };
  });
  const url = order.url || (await createMomoPayment(order, config));
  // Never overwrite a status that an IPN may already have settled.
  if (!order.url) await db.collection('payment_orders').doc(order.orderId).update({ url });
  return { orderId: order.orderId, url, sandbox: true };
}
