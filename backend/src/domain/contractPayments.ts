import {
  balance,
  postWallet,
  readWallet,
  releaseHold,
  take,
  walletRef,
  summary,
} from './wallet.js';
import { matchApplication } from './tutorConsent.js';
import { activity } from './activity.js';
import type { DocumentData, Transaction } from 'firebase-admin/firestore';
import type { PaymentLine } from './checkoutSelection.js';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { createHash } from 'node:crypto';

// Called only by a payment provider adapter after signature verification.
export async function settleContractPayment(
  orderId: string,
  amount: number,
  providerTransactionId: string,
) {
  if (!providerTransactionId || providerTransactionId.length > 200)
    throw new Error('Mã giao dịch không hợp lệ.');

  await db.runTransaction(tx =>
    settle(tx, orderId, amount, providerTransactionId),
  );
}
export async function settle(
  tx: Transaction,
  orderId: string,
  amount: number,
  providerTransactionId: string,
  local?: DocumentData,
) {
  const orderRef = db.collection('payment_orders').doc(orderId);
  const order = local ?? (await tx.get(orderRef)).data();
  if (
    !order ||
    amount !== order.amount ||
    !Number.isSafeInteger(amount) ||
    (local ? amount !== 0 || !local.walletAmount : amount <= 0)
  )
    throw new Error('Giao dịch hoặc số tiền không hợp lệ.');
  if (order.status === 'paid') {
    if (order.providerTransactionId !== providerTransactionId)
      throw new Error('Mã giao dịch không khớp.');
    return;
  }
  const lines: PaymentLine[] = order.lines ?? [
    { contractId: order.contractId, amount },
  ];
  const ids = lines.map(l => l.contractId);
  if (
    !['FIRST', 'BALANCE'].includes(order.stage) ||
    !ids.includes(order.contractId) ||
    new Set(ids).size !== ids.length ||
    lines.reduce((sum, l) => sum + l.amount, 0) !==
      amount + (order.walletAmount || 0)
  )
    throw new Error('Chi tiết thanh toán không hợp lệ.');
  const transactionRef = db
    .collection('gateway_transactions')
    .doc(
      createHash('sha256')
        .update(`${order.provider}:${providerTransactionId}`)
        .digest('hex'),
    );
  if ((await tx.get(transactionRef)).exists)
    throw new Error('Giao dịch đã được ghi nhận cho đơn khác.');
  const first = order.stage === 'FIRST';
  let needsReview = false;
  const entries = [];
  for (const line of lines) {
    const ref = db.collection('learning_contracts').doc(line.contractId);
    const paymentRef = db
      .collection('payments')
      .doc(line.contractId + '_' + order.stage);
    const data = (await tx.get(ref)).data();
    if (
      !data ||
      (order.userId && data.userId !== order.userId) ||
      !Number.isSafeInteger(line.amount) ||
      line.amount <= 0 ||
      line.amount !== (first ? data.firstAmount : data.remainingAmount)
    )
      throw new Error('Số tiền không khớp hợp đồng.');
    const current =
      order.provider === 'momo' ? data.momoOrderId : data.zaloOrderId;
    if (
      (await tx.get(paymentRef)).exists ||
      (!local && current && current !== orderId) ||
      (first &&
        data.tutorConsent &&
        !['ACCEPTED', 'PENDING'].includes(data.tutorConsent)) ||
      (!(local && !first && data.status === 'AWAIT_DECISION') &&
        data.status !== (first ? 'WAIT_FIRST_PAYMENT' : 'WAIT_BALANCE')) ||
      (first && data.reservationExpiresAtMs <= Date.now())
    )
      needsReview = true;
    entries.push({ ref, paymentRef, data, amount: line.amount });
  }
  const groupId = entries[0].data.groupId;
  if (groupId) {
    const group = (
      await tx.get(db.collection('enrollment_groups').doc(groupId))
    ).data();
    if (
      !group ||
      (first && ids.length !== group.contractIds.length) ||
      entries.some(
        e =>
          e.data.groupId !== groupId || !group.contractIds.includes(e.ref.id),
      )
    )
      needsReview = true;
  } else if (ids.length > 1) needsReview = true;
  const match =
    first && entries[0].data.tutorConsent !== 'PENDING'
      ? await matchApplication(tx, entries[0].data)
      : () => {};
  if (!match || order.status === 'failed') needsReview = true;
  const w = order.walletAmount
    ? readWallet((await tx.get(walletRef(order.userId))).data())
    : null;
  const source = readWallet({ credits: order.walletCredits || [] });
  if (balance(source) !== (order.walletAmount || 0))
    throw Error('Khoản trích ví không khớp.');
  if (local && needsReview) throw Error('Gói học đã thay đổi.');
  if (w && !needsReview) {
    if (local) take(w, order.walletAmount);
    else w.held -= order.walletAmount;
    postWallet(tx, order.userId, w, 'PAY', -order.walletAmount, orderId, {
      items: order.items,
    });
  }
  if (needsReview) await releaseHold(tx, order);
  else match!();
  tx.create(transactionRef, { orderId, amount });
  const paid = {
    status: 'paid',
    providerTransactionId,
    needsReview,
    paidAt: FieldValue.serverTimestamp(),
  };
  if (local) tx.create(orderRef, { ...local, ...paid });
  else tx.update(orderRef, paid);
  if (needsReview) {
    tx.create(db.collection('payment_reconciliation').doc(orderId), {
      orderId,
      contractId: order.contractId,
      lines,
      amount,
      providerTransactionId,
      reason: 'DUPLICATE_OR_STATE_CHANGED',
      createdAt: FieldValue.serverTimestamp(),
    });
    return;
  }
  for (const { ref, paymentRef, data, amount } of entries) {
    const walletAmount = Math.min(balance(source), amount);
    const credits = take(source, walletAmount);
    tx.create(paymentRef, {
      ...summary(data),
      walletAmount,
      walletCredits: credits,
      externalAmount: amount - walletAmount,
      at: Date.now(),
      orderId,
      contractId: ref.id,
      userId: data.userId,
      tutorId: data.tutorId || null,
      tutorName: data.tutorName || null,
      stage: order.stage,
      amount,
      provider: order.provider,
      providerTransactionId,
      recipient: 'CENTER',
      status: 'paid',
      createdAt: FieldValue.serverTimestamp(),
    });
    const invited = first && data.tutorConsent === 'PENDING';
    tx.update(ref, {
      ...(invited && {
        reservationExpiresAtMs: Math.min(
          Date.now() + 86400000,
          Date.parse(
            data.lessons[0].date +
              'T' +
              data.lessons[0].startTime +
              ':00+07:00',
          ),
        ),
      }),
      ...(local && { zaloOrderId: orderId }),
      status: invited ? 'INVITED' : first ? 'FIRST_SCHEDULED' : 'ACTIVE',
      [first ? 'firstPaidAt' : 'balancePaidAt']: FieldValue.serverTimestamp(),
    });
    activity(
      tx,
      ref.id,
      data,
      data.userId,
      invited
        ? 'Mời nhận lớp ' + data.subject + ' · Đã thanh toán buổi đầu'
        : first
        ? 'Đã thanh toán buổi đầu · ' + data.subject
        : 'Đã thanh toán học phí còn lại · ' + data.subject,
    );
  }
}
