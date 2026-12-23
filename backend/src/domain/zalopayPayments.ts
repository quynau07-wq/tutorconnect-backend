import {
  failOrder,
  readWallet,
  take,
  postWallet,
  walletRef,
  summary,
} from './wallet.js';

import {
  prepareCheckout,
  selectedIds,
  type CheckoutSelection,
} from './checkoutSelection.js';
import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { settle, settleContractPayment } from './contractPayments.js';
import {
  createZaloOrder,
  ZaloSignatureError,
  queryZaloPayment,
  validZaloTransaction,
  zaloOrderId,
  type ZaloConfig,
  type ZaloOrder,
} from '../services/zalopay.js';

// Query results come directly from ZaloPay over HTTPS using a signed request.
// A redirect or a client-supplied status is never used to credit a payment.
export async function refreshZaloPayment(orderId: string, config: ZaloConfig) {
  const ref = db.collection('payment_orders').doc(orderId);
  const order = (await ref.get()).data();
  if (
    !order ||
    order.provider !== 'zalopay' ||
    order.environment !== 'sandbox' ||
    (order.appId !== config.appId && order.status !== 'failed')
  )
    throw new Error('Đơn thanh toán không khớp cấu hình ZaloPay.');
  if (order.status !== 'pending') return order;
  const result = await queryZaloPayment(orderId, config);
  if (result.return_code === 1) {
    if (
      result.amount !== order.amount ||
      !validZaloTransaction(result.zp_trans_id)
    )
      throw new Error('Kết quả ZaloPay không khớp giao dịch.');
    await settleContractPayment(
      orderId,
      result.amount,
      String(result.zp_trans_id),
    );
  } else if (result.return_code === 2 && result.sub_return_code === -54) {
    // Only confirmed expiry permits a replacement. Auth/network errors do not.
    await db.runTransaction(tx => failOrder(tx, orderId, 'EXPIRED'));
  } else if (
    result.return_code === 2 &&
    result.sub_return_code === -101 &&
    !order.url &&
    Date.now() - order.appTime < 900000
  ) {
    // A create request may have failed before reaching the provider. Retry the same ID.
    return order;
  } else if (
    result.return_code !== 3 &&
    !(result.return_code === 2 && result.sub_return_code === -63)
  ) {
    throw new Error(
      'Chưa xác minh được trạng thái ZaloPay. Vui lòng thử lại sau.',
    );
  }
  return (await ref.get()).data()!;
}

export async function zaloCheckout(
  contractId: string,
  uid: string,
  config: ZaloConfig,
  selection: CheckoutSelection = {},
) {
  const pending = new Set<string>();
  for (const id of selectedIds(contractId, selection)) {
    const initial = (
      await db.collection('learning_contracts').doc(id).get()
    ).data();
    if (!initial || initial.userId !== uid)
      throw new Error('Không tìm thấy hợp đồng.');
    if (initial.zaloOrderId) {
      const prior = (
        await db.collection('payment_orders').doc(initial.zaloOrderId).get()
      ).data();
      if (prior?.status === 'pending') pending.add(initial.zaloOrderId);
    }
  }
  for (const id of pending) await refreshZaloPayment(id, config);
  const order = await db.runTransaction(async tx => {
    const { stage, amount, lines, previous, attach, rows } =
      await prepareCheckout(tx, uid, contractId, selection, 'zalopay');
    if (
      previous &&
      selection.walletAmount !== undefined &&
      selection.walletAmount !== (previous.walletAmount || 0)
    )
      throw Error(
        'Giao dịch đang chờ dùng số tiền ví khác. Vui lòng mở lại đơn cũ.',
      );
    if (previous)
      return previous as ZaloOrder & { url?: string; zpTransToken?: string };
    const appTime = Date.now();
    const orderId = zaloOrderId(appTime);
    const walletAmount = selection.walletAmount ?? 0;
    if (
      !Number.isSafeInteger(walletAmount) ||
      walletAmount < 0 ||
      walletAmount > amount
    )
      throw Error('Số tiền dùng từ ví không hợp lệ.');
    const w = walletAmount
      ? readWallet((await tx.get(walletRef(uid))).data())
      : readWallet();
    const walletCredits = take(w, walletAmount);
    const items = rows.map((row, i) => ({
      ...summary(row),
      contractId: lines[i].contractId,
    }));
    const created = {
      orderId,
      contractId,
      userId: uid,
      stage,
      amount: amount - walletAmount,
      walletAmount,
      walletCredits,
      items,
      lines,
      appTime,
      appId: config.appId,
      appUser: createHash('sha256').update(uid).digest('hex').slice(0, 40),
      embedData: JSON.stringify({
        redirecturl: config.redirectUrl,
        preferred_payment_method: ['zalopay_wallet'],
      }),
      callbackUrl: config.callbackUrl,
      description: `TutorConnect - ${
        stage === 'FIRST' ? 'Buoi dau' : 'Hoc phi con lai'
      }`,
      provider: 'zalopay',
      environment: 'sandbox',
      status: 'pending',
      createdAt: FieldValue.serverTimestamp(),
    };
    if (walletAmount === amount) {
      await settle(tx, orderId, 0, orderId, { ...created, provider: 'wallet' });
      return { ...created, url: undefined, zpTransToken: undefined };
    }
    if (walletAmount) {
      w.held += walletAmount;
      postWallet(tx, uid, w, 'HOLD', -walletAmount, orderId, { items });
    }
    tx.create(db.collection('payment_orders').doc(orderId), created);
    attach(orderId);
    return { ...created, url: undefined, zpTransToken: undefined };
  });
  if (order.amount === 0)
    return { orderId: order.orderId, provider: 'wallet', sandbox: true };
  let url = order.url;
  let zpTransToken = order.zpTransToken;
  if (!url) {
    const ref = db.collection('payment_orders').doc(order.orderId);
    try {
      const checkout = await createZaloOrder(order, config);
      url = checkout.url;
      zpTransToken = checkout.zpTransToken;
      await ref.update({
        url,
        ...(zpTransToken && { zpTransToken }),
        ...(checkout.qr && { qr: checkout.qr }),
      });
    } catch (error) {
      // Only a definitive refusal on create can release this attempt. Keep timeouts pending.
      if (error instanceof ZaloSignatureError) {
        await db.runTransaction(tx =>
          failOrder(tx, order.orderId, 'CREATE_SIGNATURE_REJECTED', true),
        );
      }
      throw error;
    }
  }
  return {
    orderId: order.orderId,
    url,
    appId: order.appId,
    zpTransToken,
    provider: 'zalopay',
    sandbox: true,
  };
}
