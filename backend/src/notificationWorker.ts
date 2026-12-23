import { zaloConfig } from './services/zalopay.js';
import { refreshZaloPayment } from './domain/zalopayPayments.js';
import { hasOpenOrder } from './domain/checkoutSelection.js';
import { getMessaging } from 'firebase-admin/messaging';
import { db } from './config/firebase.js';
import { contractLessons } from './domain/lessonSchedule.js';
import { activity } from './domain/activity.js';
import { expireInvitation } from './domain/tutorConsent.js';
export async function notificationTick() {
  const now = Date.now();
  const checked = new Set<string>();
  const contracts = await db.collection('learning_contracts').get();
  for (const doc of contracts.docs) {
    const c = doc.data();
    if (c.status === 'INVITED') {
      if (c.reservationExpiresAtMs <= now) {
        try {
          await expireInvitation(doc.id);
        } catch {
          console.error('Không thể hoàn lời mời hết hạn, sẽ thử lại:', doc.id);
        }
      }
      continue;
    }
    const expiring =
      (c.status === 'WAIT_FIRST_PAYMENT' && c.reservationExpiresAtMs <= now) ||
      (c.status === 'WAIT_BALANCE' && c.decisionDeadlineMs <= now);
    if (expiring && c.zaloOrderId && !checked.has(c.zaloOrderId)) {
      checked.add(c.zaloOrderId);
      const config = zaloConfig();
      if (config) {
        try {
          await refreshZaloPayment(c.zaloOrderId, config);
        } catch {
          console.warn('Chưa kiểm tra được giao dịch ZaloPay đến hạn.');
        }
      }
    }
    if (c.status === 'WAIT_FIRST_PAYMENT' && c.reservationExpiresAtMs && c.reservationExpiresAtMs <= now) {
      await db.runTransaction(async tx => {
        const latest = (await tx.get(doc.ref)).data();
        if (latest?.status === 'WAIT_FIRST_PAYMENT' && latest.reservationExpiresAtMs <= now) {
          tx.update(doc.ref, {
            status: 'VOID',
            voidReason: 'Hết thời gian giữ lịch',
          });
          activity(tx, doc.id, latest, 'SYSTEM', 'Đăng ký đã hết thời gian giữ lịch');
        }
      });
      continue;
    }
    if (['AWAIT_DECISION', 'WAIT_BALANCE'].includes(c.status) && c.decisionDeadlineMs <= now) {
      await db.runTransaction(async tx => {
        const latest = (await tx.get(doc.ref)).data();
        if (
          !latest ||
          !['AWAIT_DECISION', 'WAIT_BALANCE'].includes(latest.status) ||
          !(latest.decisionDeadlineMs <= now) ||
          (await hasOpenOrder(tx, latest, 'BALANCE'))
        )
          return;
        tx.update(doc.ref, { status: 'CANCELLED', rejectionReason: 'Hết thời gian quyết định học tiếp' });
        activity(tx, doc.id, latest, 'SYSTEM', 'Đã giải phóng lịch do hết thời gian quyết định học tiếp');
      });
      continue;
    }
    for (const lesson of contractLessons(doc.id, c)) {
      const time = Date.parse(`${lesson.date}T${lesson.startTime}:00+07:00`);
      if (lesson.status !== 'UPCOMING' || time - now > 3600000 || time <= now) continue;
      const student = c.learnerId ? (await db.collection('learners').doc(c.learnerId).get()).data() : undefined;
      const linked = student?.userId===c.userId && student?.status!=='ARCHIVED' ? student?.linkedStudentUid : undefined;
      for (const uid of new Set([c.userId, c.tutorId,linked].filter(Boolean))) {
        const id = `reminder_${doc.id}_${lesson.lessonIndex}_${time}_${uid}`;
        const ref = db.collection('notifications').doc(id);
        await db.runTransaction(async tx => {
          if ((await tx.get(ref)).exists) return;
          tx.create(ref, {
            uid,
            contractId: doc.id,
            ...(uid===linked && {learnerId:c.learnerId}),
            lessonIndex: lesson.lessonIndex,
            title: `Sắp đến buổi ${lesson.lessonIndex + 1}: ${lesson.subject} lúc ${lesson.startTime}`,
            kind: 'REMINDER',
            createdAtMs: now,
            read: false,
            pushed: false,
          });
        });
      }
    }
  }
  const pending = await db.collection('notifications').where('pushed', '==', false).get();
  for (const doc of pending.docs) await dispatchNotification(doc.id);
}

// The immediate send and the minute worker share one transaction lease.
export async function dispatchNotification(id:string) {
    const doc = {id,ref:db.collection('notifications').doc(id)};
    const now=Date.now();
    const n = await db.runTransaction(async tx => {
      const latest = (await tx.get(doc.ref)).data();
      if (!latest || latest.pushed || (latest.leaseUntilMs || 0) > now) return null;
      tx.update(doc.ref, { leaseUntilMs: now + 120000, attempts: (latest.attempts || 0) + 1 });
      return latest;
    });
    if (!n) return;
    const learner=n.learnerId ? (await db.collection('learners').doc(n.learnerId).get()).data() : null;
    const payment = n.contractId && doc.id === 'request_' + n.contractId;
    const contract = payment ? (await db.collection('learning_contracts').doc(n.contractId).get()).data() : null;
    const ttl = (contract?.reservationExpiresAtMs || 0) - Date.now();
    const settings = (await db.collection('notification_settings').doc(n.uid).get()).data();
    const user = (await db.collection('users').doc(n.uid).get()).data();
    if (
      (n.learnerId && (learner?.linkedStudentUid!==n.uid || learner?.status==='ARCHIVED')) ||
      (payment && (!contract || contract.userId!==n.uid || contract.status!=='WAIT_FIRST_PAYMENT' || ttl<=0 || n.read)) ||
      !user ||
      user.disabled ||
      user.accountStatus === 'locked' ||
      settings?.notifications === false ||
      (n.kind === 'REMINDER' && settings?.reminders === false) ||
      now - n.createdAtMs > 86400000
    ) {
      await doc.ref.update({ pushed: true, leaseUntilMs: 0, deliveryStatus: 'SKIPPED' });
      return;
    }
    const devices = await db.collection('push_devices').where('uid', '==', n.uid).get();
    let failed = false;
    let sent = 0;
    for (const device of devices.docs) {
      try {
        await getMessaging().send({
          token: device.data().token,
          notification: payment ? {
            title: 'Yêu cầu thanh toán gói học',
            body: 'Con vừa gửi yêu cầu đăng ký. Nhấn để xem lịch và học phí.',
          } : {
            title: 'TutorConnect',
            body: 'Bạn có cập nhật mới. Mở ứng dụng để xem chi tiết.',
          },
          data: { notificationId: doc.id, uid: n.uid,
            ...(payment && {type:'GUARDIAN_PAYMENT',contractId:n.contractId}) },
          ...(payment && {apns:{headers:{'apns-expiration':String(Math.floor(contract!.reservationExpiresAtMs/1000))},payload:{aps:{sound:'default'}}}}),
          android: { priority: 'high', ...(payment && {ttl}),
            notification: { tag: doc.id, ...(payment && {channelId:'guardian_payments',sound:'default',visibility:'private'}) } },
        });
        sent++;
      } catch (e: any) {
        if (
          ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(
            e.code,
          )
        )
          await device.ref.delete();
        else failed = true;
      }
    }
    await doc.ref.update({
      pushed: !failed,
      leaseUntilMs: 0,
      deliveryStatus: failed ? 'RETRY' : sent ? 'SENT' : 'INBOX_ONLY',
    });
}
export function startNotificationWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await notificationTick();
    } catch {
      console.error('Không thể cập nhật thông báo; sẽ thử lại.');
    } finally {
      running = false;
    }
  };
  void tick();
  return setInterval(() => void tick(), 60000);
}
