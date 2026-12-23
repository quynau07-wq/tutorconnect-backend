import { tutorStatus } from '../routes/profile.js';
import { matchApplication } from './tutorConsent.js';
import type { Transaction } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';

export type CheckoutSelection = {
  walletAmount?: number;
  contractIds?: string[];
  expectedAmount?: number;
  stage?: 'FIRST' | 'BALANCE';
};
export type PaymentLine = { contractId: string; amount: number };
export const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every(id => b.includes(id));

export function selectedIds(anchor: string, selection: CheckoutSelection) {
  const ids =
    selection.contractIds === undefined ? [anchor] : selection.contractIds;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 20 ||
    !ids.includes(anchor) ||
    ids.some(id => typeof id !== 'string' || !id || id.includes('/')) ||
    new Set(ids).size !== ids.length
  ) {
    throw new Error('Danh sách hợp đồng không hợp lệ.');
  }
  return ids;
}

export async function prepareCheckout(
  tx: Transaction,
  uid: string,
  anchor: string,
  selection: CheckoutSelection,
  provider: 'momo' | 'zalopay',
) {
  const ids = selectedIds(anchor, selection);
  const refs = ids.map(id => db.collection('learning_contracts').doc(id));
  const docs = await Promise.all(refs.map(ref => tx.get(ref)));
  const rows = docs.map(doc => {
    const data = doc.data();
    if (!data || data.userId !== uid)
      throw new Error('Không tìm thấy hợp đồng.');
    return data;
  });
  const { groupId, learnerId } = rows[0];
  const stage = rows[0].status === 'WAIT_FIRST_PAYMENT' ? 'FIRST' : 'BALANCE';
  if (selection.stage && stage !== selection.stage)
    throw new Error('Đợt thanh toán đã thay đổi. Vui lòng tải lại.');
  if (ids.length > 1 && !groupId)
    throw new Error('Chỉ thanh toán gộp trong cùng một nhóm đăng ký.');
  if (groupId) {
    const group = (
      await tx.get(db.collection('enrollment_groups').doc(groupId))
    ).data();
    if (
      group?.userId !== uid ||
      group.learnerId !== learnerId ||
      ids.some(id => !group.contractIds.includes(id))
    )
      throw new Error('Nhóm đăng ký không hợp lệ.');
    if (stage === 'FIRST' && !sameIds(ids, group.contractIds))
      throw new Error('Cần thanh toán buổi đầu của tất cả các môn đã đăng ký.');
  }
  const lines: PaymentLine[] = rows.map((data, i) => {
    if (data.groupId !== groupId || data.learnerId !== learnerId)
      throw new Error('Các môn phải thuộc cùng người học và nhóm đăng ký.');
    if (
      stage === 'FIRST' &&
      data.tutorConsent &&
      !['PENDING','ACCEPTED'].includes(data.tutorConsent)
    )
      throw Error('Lời mời không còn hiệu lực.');
    if (stage === 'FIRST') {
      if (
        data.status !== 'WAIT_FIRST_PAYMENT' ||
        data.reservationExpiresAtMs <= Date.now()
      )
        throw new Error('Đã hết thời gian giữ lịch hoặc đã thanh toán.');
    } else if (
      data.status !== 'WAIT_BALANCE' &&
      !(groupId && data.status === 'AWAIT_DECISION')
    ) {
      throw new Error('Chỉ thanh toán tiếp sau khi hoàn thành buổi đầu.');
    }
    if (stage === 'BALANCE' && data.decisionDeadlineMs <= Date.now())
      throw new Error('Đã hết thời gian quyết định học tiếp.');
    const amount = stage === 'FIRST' ? data.firstAmount : data.remainingAmount;
    if (!Number.isSafeInteger(amount) || amount <= 0)
      throw new Error('Học phí không hợp lệ.');
    return { contractId: ids[i], amount };
  });
  const amount = lines.reduce((n, line) => n + line.amount, 0);
  if (
    !Number.isSafeInteger(amount) ||
    (selection.expectedAmount !== undefined &&
      selection.expectedAmount !== amount)
  ) {
    throw new Error('Số tiền đã thay đổi. Vui lòng tải lại.');
  }
  if (stage === 'FIRST')
    for (const c of rows) {
      if (!c.tutorConsent) continue;
      const t = (await tx.get(db.collection('users').doc(c.tutorId))).data();
      if (
        !t ||
        t.disabled ||
        t.accountStatus === 'locked' ||
        t.role !== 'tutor' ||
        tutorStatus(t) !== 'APPROVED'
      )
        throw Error('Gia sư không còn hoạt động.');
    }
  if (
    stage === 'FIRST' &&
    rows[0].applicationId &&
    !(await matchApplication(tx, rows[0]))
  )
    throw Error('Ứng tuyển không còn hiệu lực.');
  const previousIds = new Set<string>(
    rows.flatMap(c => [c.zaloOrderId, c.momoOrderId]).filter(Boolean),
  );
  let previous;
  for (const id of previousIds) {
    const order = (
      await tx.get(db.collection('payment_orders').doc(id))
    ).data();
    if (!order || order.stage !== stage || order.status === 'failed') continue;
    if (order.status === 'paid')
      throw new Error(
        'Đã nhận tiền. Vui lòng cập nhật trạng thái hoặc liên hệ trung tâm.',
      );
    const orderIds = order.lines?.map(
      (line: PaymentLine) => line.contractId,
    ) || [order.contractId];
    if (
      order.provider !== provider ||
      order.amount + (order.walletAmount || 0) !== amount ||
      !sameIds(ids, orderIds) ||
      previous
    ) {
      throw new Error(
        'Có giao dịch đang chờ. Hãy hoàn tất giao dịch trước hoặc chờ hết hạn rồi chọn lại các môn.',
      );
    }
    previous = order;
  }
  const attach = (orderId: string) =>
    refs.forEach((ref, i) =>
      tx.update(ref, {
        [provider === 'momo' ? 'momoOrderId' : 'zaloOrderId']: orderId,
        ...(rows[i].status === 'AWAIT_DECISION' && {
          status: 'WAIT_BALANCE',
          decisionAt: new Date(),
        }),
      }),
    );
  return { stage, amount, previous, lines, attach, rows };
}

export async function hasOpenOrder(
  tx: Transaction,
  row: Record<string, any>,
  stage: string,
) {
  for (const id of [row.momoOrderId, row.zaloOrderId].filter(Boolean)) {
    const order = (
      await tx.get(db.collection('payment_orders').doc(id))
    ).data();
    if (order?.stage === stage && order.status !== 'failed') return true;
  }
  return false;
}
