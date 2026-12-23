import {
  balance,
  postWallet,
  readWallet,
  restore,
  summary,
  walletRef,
} from './wallet.js';
import { db } from '../config/firebase.js';
import { tutorStatus } from '../routes/profile.js';
import { activity } from './activity.js';
import type { Transaction, DocumentData } from 'firebase-admin/firestore';

export async function tutorDecision(
  id: string,
  uid: string,
  decision: string,
  reason: unknown,
) {
  if (!['ACCEPT', 'DECLINE'].includes(decision))
    throw Error('Quyết định không hợp lệ.');
  const note = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
  await db.runTransaction(async tx => {
    const ref = db.collection('learning_contracts').doc(id);
    const c = (await tx.get(ref)).data();
    if (
      !c ||
      c.tutorId !== uid ||
      c.status !== 'INVITED' ||
      c.tutorConsent !== 'PENDING'
    )
      throw Error('Lời mời chưa thanh toán hoặc đã được xử lý.');
    if (decision === 'DECLINE') {
      await refundInvitation(tx, id, c, uid, note);
      return;
    }
    if (c.reservationExpiresAtMs <= Date.now())
      throw Error('Đã hết thời gian nhận lớp.');
    const teacher = (await tx.get(db.collection('users').doc(uid))).data();
    if (
      !teacher ||
      tutorStatus(teacher) !== 'APPROVED' ||
      teacher.disabled ||
      teacher.accountStatus === 'locked'
    )
      throw Error('Tài khoản gia sư chưa được duyệt.');
    const match = await matchApplication(tx, c);
    if (!match) throw Error('Đơn ứng tuyển không còn hiệu lực.');
    match();
    tx.update(ref, {
      status: 'FIRST_SCHEDULED',
      tutorConsent: 'ACCEPTED',
      tutorAcceptedAtMs: Date.now(),
    });
    activity(
      tx,
      id,
      c,
      uid,
      'Gia sư đã nhận lớp ' + c.subject + ' · Đã xác nhận lịch buổi đầu',
    );
  });
}

export async function expireInvitation(id: string) {
  await db.runTransaction(async tx => {
    const c = (
      await tx.get(db.collection('learning_contracts').doc(id))
    ).data();
    if (
      c?.status === 'INVITED' &&
      c.tutorConsent === 'PENDING' &&
      c.reservationExpiresAtMs <= Date.now()
    )
      await refundInvitation(tx, id, c, 'SYSTEM', '');
  });
}

// One paid subject per transaction. Preserve the original sources of reused wallet credits.
async function refundInvitation(
  tx: Transaction,
  id: string,
  c: DocumentData,
  actor: string,
  note: string,
) {
  const paymentId = id + '_FIRST';
  const payment = db.collection('payments').doc(paymentId);
  const p = (await tx.get(payment)).data();
  if (
    !p ||
    p.contractId !== id ||
    p.userId !== c.userId ||
    p.tutorId !== c.tutorId ||
    p.stage !== 'FIRST' ||
    p.status !== 'paid' ||
    p.refunded ||
    p.amount !== c.firstAmount ||
    !Number.isSafeInteger(p.amount) ||
    p.amount <= 0 ||
    c.refundId ||
    c.pendingRefundId
  )
    throw Error('Không tìm thấy khoản thu buổi đầu hợp lệ.');
  const order = (
    await tx.get(db.collection('payment_orders').doc(p.orderId))
  ).data();
  if (
    !order ||
    order.status !== 'paid' ||
    order.needsReview ||
    order.userId !== c.userId ||
    order.providerTransactionId !== p.providerTransactionId
  )
    throw Error('Giao dịch cần đối soát.');
  const credits = readWallet({ credits: p.walletCredits || [] }).credits;
  const external = p.externalAmount;
  if (
    !Number.isSafeInteger(external) ||
    external < 0 ||
    balance({ credits, held: 0 }) + external !== p.amount
  )
    throw Error('Không khớp nguồn học phí.');
  const w = readWallet((await tx.get(walletRef(c.userId))).data());
  const returned = [...credits];
  if (external)
    returned.push({
      ...summary(c),
      contractId: id,
      orderId: p.orderId,
      amount: external,
    });
  restore(w, returned);
  const refundId = 'invite_' + id;
  const expired = actor === 'SYSTEM';
  const reason = expired ? 'Hết hạn nhận lớp' : 'Gia sư từ chối nhận lớp';
  const at = Date.now();
  postWallet(tx, c.userId, w, 'REFUND', p.amount, refundId, {
    items: [summary(c)],
  });
  tx.create(db.collection('refund_requests').doc(refundId), {
    ...summary(c),
    paymentId,
    contractId: id,
    orderId: p.orderId,
    userId: c.userId,
    amount: p.amount,
    external,
    credits,
    count: 1,
    kind: 'PACKAGE',
    destination: 'WALLET',
    status: 'DONE',
    reason,
    at,
    reviewedBy: 'SYSTEM',
    reviewedAt: at,
    send: 0,
    note,
  });
  tx.update(payment, { refunded: p.amount, refundId });
  tx.update(db.collection('learning_contracts').doc(id), {
    status: 'CANCELLED',
    cancelledBeforeFirst: true,
    refundId,
    rejectionReason: reason,
    tutorConsent: expired ? 'EXPIRED' : 'DECLINED',
    declineNote: note,
  });
  activity(
    tx,
    id,
    c,
    actor,
    reason +
      ' · ' +
      c.subject +
      ' · Đã hoàn ' +
      p.amount.toLocaleString('vi-VN') +
      'đ vào Ví học tập',
  );
}

// Return a writer so every Firestore read precedes the first write.
export async function matchApplication(tx: Transaction, c: DocumentData) {
  if (!c.applicationId) return () => {};
  const ref = db.collection('applications').doc(c.applicationId);
  const job = db.collection('job_posts').doc(c.jobId);
  const a = (await tx.get(ref)).data(),
    j = (await tx.get(job)).data();
  if (
    !a ||
    a.status !== 'PENDING' ||
    a.userId !== c.userId ||
    a.tutorId !== c.tutorId ||
    a.jobId !== c.jobId ||
    j?.status !== 'OPEN' ||
    j.userId !== c.userId ||
    j.learnerId !== c.learnerId ||
    j.subject !== c.subject
  )
    return null;
  const all = await tx.get(
    db.collection('applications').where('jobId', '==', c.jobId),
  );
  return () => {
    tx.update(job, { status: 'MATCHED', tutorId: c.tutorId });
    for (const d of all.docs)
      if (d.data().status === 'PENDING')
        tx.update(d.ref, {
          status: d.id === ref.id ? 'ACCEPTED' : 'REJECTED',
          updatedAt: new Date(),
        });
  };
}
