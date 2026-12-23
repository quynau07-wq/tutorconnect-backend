import type { DocumentData, Transaction } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { db } from '../config/firebase.js';
import { contractLessons } from './lessonSchedule.js';
import { activity } from './activity.js';
import { sandboxRefund, zaloConfig, zaloOrderId } from '../services/zalopay.js';
import {
  walletRef,
  readWallet,
  take,
  balance,
  restore,
  summary,
  postWallet,
} from './wallet.js';
const refunds = db.collection('refund_requests');
const orders = db.collection('payment_orders');
const contracts = db.collection('learning_contracts');
const payments = db.collection('payments');

async function source(tx: Transaction, id: string, uid: string) {
  const o = (await tx.get(orders.doc(id))).data();
  if (
    !o ||
    o.userId !== uid ||
    o.status !== 'paid' ||
    o.needsReview ||
    o.environment !== 'sandbox' ||
    o.provider !== 'zalopay' ||
    !o.providerTransactionId ||
    !Number.isSafeInteger(o.amount)
  )
    throw Error('Chưa xác minh được giao dịch ZaloPay gốc.');
  return o;
}
export async function quoteRefund(tx: Transaction, id: string, uid: string) {
  const c = (await tx.get(contracts.doc(id))).data();
  if (
    !c ||
    c.userId !== uid ||
    !['FIRST_SCHEDULED', 'ACTIVE'].includes(c.status) ||
    c.simulation
  )
    throw Error('Gói không có học phí có thể hoàn.');
  const first = c.status === 'FIRST_SCHEDULED';
  const lessons = contractLessons(id, c);
  if (
    !lessons.length ||
    lessons.some(
      (l, i) =>
        ['IN_PROGRESS', 'AWAIT_CONFIRMATION'].includes(l.status) ||
        ['DISPUTED', 'REOPENED'].includes(l.attendanceStatus || '') ||
        c.lessonRecords?.[i]?.change?.status === 'PENDING',
    )
  )
    throw Error('Cần xử lý buổi đang học, đổi lịch hoặc chờ xác nhận trước.');
  const stage = first ? 'FIRST' : 'BALANCE',
    paymentId = id + '_' + stage;
  const p = (await tx.get(payments.doc(paymentId))).data();
  if (
    !p ||
    p.status !== 'paid' ||
    p.contractId !== id ||
    p.userId !== uid ||
    p.stage !== stage ||
    p.refunded ||
    p.amount !== (first ? c.firstAmount : c.remainingAmount)
  )
    throw Error('Chưa có khoản thu hợp lệ để hoàn.');
  const order = (await tx.get(orders.doc(p.orderId))).data();
  if (
    !order ||
    order.environment !== 'sandbox' ||
    order.userId !== uid ||
    order.status !== 'paid' ||
    order.needsReview ||
    order.providerTransactionId !== p.providerTransactionId ||
    !['wallet', 'zalopay'].includes(order.provider)
  )
    throw Error('Giao dịch cần trung tâm đối soát.');
  const count = lessons.filter(l => l.status === 'UPCOMING').length;
  const amount = count * c.firstAmount;
  if (
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    amount > p.amount ||
    p.amount !== c.firstAmount * (first ? 1 : lessons.length - 1)
  )
    throw Error('Không còn buổi được hoàn tiền.');
  const w = readWallet({ credits: p.walletCredits || [] });
  if (balance(w) !== (p.walletAmount || 0))
    throw Error('Không khớp nguồn học phí.');
  const external = Math.min(amount, p.amount - balance(w));
  const credits = take(w, amount - external);
  return {
    paymentId,
    contractId: id,
    ...summary(c),
    userId: uid,
    orderId: p.orderId,
    amount,
    external,
    count,
    credits,
  };
}

export async function requestRefund(uid: string, body: DocumentData) {
  const reason = String(body.reason || '').trim();
  if (
    !reason ||
    reason.length > 500 ||
    !['WALLET', 'SOURCE'].includes(body.destination)
  )
    throw Error('Chọn nơi nhận tiền và nhập lý do tối đa 500 ký tự.');
  const ref = refunds.doc(randomUUID());
  return db.runTransaction(async tx => {
    const at = Date.now();
    const base = {
      reason,
      destination: body.destination,
      status: 'PENDING',
      at,
      userId: uid,
    };
    if (body.contractId) {
      const q = await quoteRefund(tx, body.contractId, uid);
      const c = (await tx.get(contracts.doc(q.contractId))).data()!;
      if (c.pendingRefundId) throw Error('Gói đã có yêu cầu hoàn tiền.');
      if (q.amount !== body.amount)
        throw Error('Học phí đã thay đổi. Vui lòng kiểm tra lại.');
      tx.update(contracts.doc(q.contractId), { pendingRefundId: ref.id });
      tx.create(ref, { ...base, ...q, kind: 'PACKAGE' });
    } else {
      if (
        body.destination !== 'SOURCE' ||
        typeof body.orderId !== 'string' ||
        !Number.isSafeInteger(body.amount) ||
        body.amount <= 0
      )
        throw Error('Chọn khoản hoàn hợp lệ.');
      await source(tx, body.orderId, uid);
      const w = readWallet((await tx.get(walletRef(uid))).data());
      const credits = take(w, body.amount, body.orderId);
      w.held += body.amount;
      postWallet(tx, uid, w, 'REFUND_HOLD', -body.amount, ref.id, {
        items: credits,
      });
      tx.create(ref, {
        ...base,
        ...summary(credits[0]),
        kind: 'CASHOUT',
        credits,
        orderId: body.orderId,
        amount: body.amount,
        external: body.amount,
      });
    }
    return { id: ref.id };
  });
}

export async function reviewRefund(
  id: string,
  adminId: string,
  action: string,
  note: string,
) {
  if (
    !['APPROVE', 'REJECT'].includes(action) ||
    typeof note !== 'string' ||
    note.length > 500 ||
    (action === 'REJECT' && !note.trim())
  )
    throw Error('Vui lòng nhập lý do từ chối.');
  const ref = refunds.doc(id);
  const process = await db.runTransaction(async tx => {
    const r = (await tx.get(ref)).data();
    if (!r || r.status !== 'PENDING') throw Error('Yêu cầu đã được xử lý.');
    if (r.userId === adminId) throw Error('Không thể tự duyệt yêu cầu.');
    const w = readWallet((await tx.get(walletRef(r.userId))).data());
    const cash = r.kind === 'CASHOUT';
    const c = cash ? null : (await tx.get(contracts.doc(r.contractId))).data();
    if (!cash && c?.pendingRefundId !== id)
      throw Error('Yêu cầu không khớp hợp đồng.');
    const audit = { adminId, note: note.trim(), reviewedAt: Date.now() };
    if (action === 'REJECT') {
      if (cash) {
        w.held -= r.amount;
        restore(w, r.credits);
        postWallet(tx, r.userId, w, 'RELEASE', r.amount, id, {
          items: r.credits,
        });
      } else tx.update(contracts.doc(r.contractId), { pendingRefundId: null });
      tx.update(ref, { ...audit, status: 'REJECTED' });
      activity(
        tx,
        r.contractId || '',
        { userId: r.userId },
        adminId,
        'Yêu cầu hoàn tiền bị từ chối · ' + audit.note,
      );
      return false;
    }
    if (!cash) {
      const q = await quoteRefund(tx, r.contractId, r.userId);
      if (
        q.amount !== r.amount ||
        q.orderId !== r.orderId ||
        q.paymentId !== r.paymentId
      )
        throw Error('Số buổi đã thay đổi. Hãy từ chối để phụ huynh gửi lại.');
    }
    const send = r.destination === 'SOURCE' ? r.external : 0;
    const o = send ? await source(tx, r.orderId, r.userId) : null;
    const appId = zaloConfig()?.appId;
    if (
      o &&
      (!appId || appId !== o.appId || send + (o.refundReserved || 0) > o.amount)
    )
      throw Error('Không khớp nguồn hoặc vượt số tiền gốc.');
    if (!cash) {
      const credits = [...r.credits];
      if (!send && r.external)
        credits.push({
          ...summary(r),
          contractId: r.contractId,
          orderId: r.orderId,
          amount: r.external,
        });
      if (credits.length) {
        restore(w, credits);
        postWallet(tx, r.userId, w, 'REFUND', r.amount - send, id, {
          items: [summary(r)],
        });
      }
      tx.update(payments.doc(r.paymentId), {
        refunded: r.amount,
        refundId: id,
      });
      tx.update(contracts.doc(r.contractId), {
        status: 'CANCELLED',
        cancelledBeforeFirst: c!.status === 'FIRST_SCHEDULED',
        pendingRefundId: null,
        refundId: id,
        rejectionReason: r.reason,
      });
      activity(
        tx,
        r.contractId,
        c!,
        adminId,
        'Đã dừng gói ' + r.subject + ' và duyệt hoàn học phí',
      );
    }
    if (o)
      tx.update(orders.doc(r.orderId), {
        refundReserved: (o.refundReserved || 0) + send,
      });
    tx.update(ref, {
      ...audit,
      status: send ? 'PROCESSING' : 'DONE',
      send,
      ...(o && {
        merchantId: zaloOrderId().replace('_', '_' + appId + '_'),
        transaction: o.providerTransactionId,
      }),
    });
    return !!send;
  });
  if (process) await reconcileRefund(id, true);
}
export async function reconcileRefund(id: string, submit = false) {
  const ref = refunds.doc(id);
  const r = (await ref.get()).data();
  if (!r || !['PROCESSING', 'REVIEW'].includes(r.status)) return;
  try {
    if (submit) await sandboxRefund(r.merchantId, r.transaction, r.send, false);
    const result = await sandboxRefund(
      r.merchantId,
      r.transaction,
      r.send,
      true,
    );
    await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      if (!current || !['PROCESSING', 'REVIEW'].includes(current.status))
        return;
      if (result.return_code === 1) {
        if (r.kind === 'CASHOUT') {
          const w = readWallet((await tx.get(walletRef(r.userId))).data());
          w.held -= r.amount;
          postWallet(tx, r.userId, w, 'RETURN', -r.amount, id, {
            items: r.credits,
          });
        }
        tx.update(ref, {
          status: 'DONE',
          completedAt: Date.now(),
          refundCode: String(result.refund_id || ''),
        });
      } else if (result.return_code !== 3)
        tx.update(ref, {
          status: 'REVIEW',
          errorCode: Number(result.sub_return_code) || 0,
        });
    });
  } catch {
    await db.runTransaction(async tx => {
      if ((await tx.get(ref)).data()?.status === 'PROCESSING')
        tx.update(ref, { status: 'REVIEW' });
    });
  }
}
export async function refundTick() {
  const rows = await refunds.where('status', '==', 'PROCESSING').get();
  for (const d of rows.docs)
    if (Date.now() - d.data().reviewedAt > 30000) await reconcileRefund(d.id);
}
