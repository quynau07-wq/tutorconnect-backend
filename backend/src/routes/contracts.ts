import {contactPhotos} from '../domain/contactPhotos.js';
import {walletRouter} from './wallet.js';
import {walletRef} from '../domain/wallet.js';
import { enroll } from '../domain/enrollment.js';
import { developmentPackage } from '../domain/developmentPackage.js';
import { previewChat } from './previewChat.js';
import { checkoutPreview, sandboxBill } from '../domain/developmentCheckout.js';
import { tutorReceipts } from '../domain/tutorReceipts.js';
import { hasOpenOrder } from '../domain/checkoutSelection.js';
import { completeLesson } from '../domain/completeLesson.js';
import { Router } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import { account } from './profile.js';
import { activity } from '../domain/activity.js';
import { momoConfig } from '../services/momo.js';
import { momoCheckout } from '../domain/momoCheckout.js';
import { zaloConfig } from '../services/zalopay.js';
import { zaloCheckout } from '../domain/zalopayPayments.js';

export const contractsRouter = Router();
contractsRouter.use(requireAuth);
contractsRouter.use('/wallet',walletRouter);
contractsRouter.use(async (req,res,next) => {
  if ((req.path === '/availability' || req.method === 'POST' && /^\/[^/]+\/(preview-checkout|decision|cancel-unpaid|checkout)\/?$/i.test(req.path)) &&
      (await account(req.firebaseUser!.uid)).usageRole === 'LINKED_STUDENT')
    throw new Error('Vui lòng để phụ huynh xác nhận và thanh toán gói học.');
  next();
});
contractsRouter.use('/:id/preview-messages', previewChat);
import {area,matched,proximity} from '../domain/geo.js';
const present = (id: string, data: Record<string, any>, tutor = false) => {
  if (!tutor) return { id, ...data };
  const keys = [
    'tutorConsent','grade',...(data.tutorConsent==='PENDING'&&data.status==='INVITED'?['firstAmount','total']:[]),'reservationExpiresAtMs','voidReason','declineNote',
    'applicationId',
    'tutorId',
    'tutorName',
    'learnerName',
    'subject',
    'targetScore',
    'combinationCode',
    'packageLabel',
    'sessions',
    'schedule',
    'lessons',
    'mode',
    ...(matched(data)?['coordinates','location']:[]),
    'status',
    'rejectionReason',
    'decisionAt',
  ];
  return {
    id,
    ...(!matched(data)&&{location:data.mode==='ONLINE'?'':area(data.location)}),
    ...Object.fromEntries(keys.filter(key => data[key] !== undefined).map(key => [key, data[key]])),
  };
};
contractsRouter.get('/', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid);
  if (user.usageRole === 'LINKED_STUDENT') {
    const linked = await db.collection('learners').where('linkedStudentUid','==',uid).get();
    const contracts = [];
    for (const learner of linked.docs) {
      if (learner.data().status === 'ARCHIVED') continue;
      const rows = await db.collection('learning_contracts').where('learnerId','==',learner.id).get();
      for (const d of rows.docs) {
        const row = d.data();
        if (row.userId !== learner.data().userId || ['WAIT_FIRST_PAYMENT','INVITED','VOID','CANCELLED'].includes(row.status)) continue;
        contracts.push({...present(d.id,row,true), linked:true, learnerId:learner.id});
      }
    }
    res.json({contracts,rejectionCount:0, ...(req.query.photos === '1' &&
      await contactPhotos(contracts.map(c => ({id:c.id,data:c})), false))});
    return;
  }
  const docs = await db
    .collection('learning_contracts')
    .where(user.role === 'tutor' ? 'tutorId' : 'userId', '==', uid)
    .get();
  const origin=user.role==='tutor'&&docs.docs.some(d=>d.data().status==='INVITED'&&d.data().coordinates)
    ?(await db.collection('tutor_profiles').doc(uid).get()).data()?.coordinates:undefined;
  const pending = new Map<string, Promise<FirebaseFirestore.DocumentData | undefined>>();
  const contracts = await Promise.all(
    docs.docs.filter(d=>user.role!=='tutor' || !['WAIT_FIRST_PAYMENT','VOID'].includes(d.data().status)).map(async d => {
      const row = d.data();
      const contract = present(d.id, row, user.role === 'tutor');
      if(origin&&row.status==='INVITED')Object.assign(contract,proximity(origin,row.coordinates));
      if (user.role !== 'tutor' && row.groupId && ['WAIT_FIRST_PAYMENT','WAIT_BALANCE'].includes(row.status)) {
        for (const id of [row.momoOrderId, row.zaloOrderId].filter(Boolean)) {
          if (!pending.has(id))
            pending.set(
              id,
              db
                .collection('payment_orders')
                .doc(id)
                .get()
                .then(doc => {
                  const o = doc.data();
                  return o?.status==='pending' && o.userId===uid ? o : undefined;
                }),
            );
          const order=await pending.get(id);
          if(order?.stage==='BALANCE' && row.status==='WAIT_BALANCE')return {...contract,pendingBalanceId:id,pendingWallet:order.walletAmount||0};
          if(order?.stage==='FIRST' && row.status==='WAIT_FIRST_PAYMENT')return {...contract,pendingWallet:order.walletAmount||0};
        }
      }
      return contract;
    }),
  );
  const tutor = user.role === 'tutor';
  const preview = await developmentPackage(uid, undefined, tutor);
  if (tutor && req.query.receipts === '1') {
    const totals = await tutorReceipts(uid);
    for (const contract of contracts) Object.assign(contract, {received: totals.get(contract.id) || 0});
  }
  if (preview) {
    const c = preview.contract;
    const receipt = req.query.receipts === '1' ? await sandboxBill(c, tutor).catch(() => ({status:'unavailable'})) : undefined;
    contracts.unshift(Object.assign(present(c.id, c, tutor), {
      simulation: true, previewChatEnabled: c.status === 'ACTIVE', receipt, received: 0,
    }));
  }
  res.json({
    contracts,
    ...(req.query.photos === '1' && await contactPhotos(docs.docs.map(d => ({id:d.id,data:d.data()})), tutor)),
    walletBalance:tutor?0:((await walletRef(uid).get()).data()?.balance||0),
    paymentProvider: process.env.PAYMENT_PROVIDER || 'zalopay',
    rejectionCount: contracts.filter((c: any) => c.status === 'CANCELLED' && !['DECLINED','EXPIRED'].includes(c.tutorConsent)).length,
  });
});
contractsRouter.post('/:id/preview-checkout', async (req,res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid,'user');
  const bill = await checkoutPreview(uid,String(req.params.id));
  if (!bill) return res.status(400).json({message:'Chưa cấu hình ZaloPay Sandbox.'});
  res.json(bill);
});
contractsRouter.get('/availability', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  const { learnerId, tutorId } = req.query;
  if (
    typeof learnerId !== 'string' ||
    typeof tutorId !== 'string' ||
    !learnerId ||
    !tutorId ||
    learnerId.includes('/') ||
    tutorId.includes('/')
  )
    throw new Error('Thông tin lịch học không hợp lệ.');
  const learner = (await db.collection('learners').doc(learnerId).get()).data();
  if (!learner || ![learner.userId, learner.linkedStudentUid].includes(uid))
    throw new Error('Không có quyền xem lịch.');
  const [personal, teacher] = await Promise.all(
    ['learnerId', 'tutorId'].map(field =>
      db
        .collection('learning_contracts')
        .where(field, '==', field === 'learnerId' ? learnerId : tutorId)
        .get(),
    ),
  );
  const open = (doc: (typeof personal.docs)[number]) =>
    !['VOID', 'COMPLETED', 'CANCELLED'].includes(doc.data().status);
  res.json({
    subjects: personal.docs.filter(open).map(d => d.data().subject),
    busy: [...personal.docs, ...teacher.docs]
      .filter(open)
      .flatMap(d =>
        (d.data().lessons || []).map(({ date, startTime, endTime }: Record<string, string>) => ({
          date,
          startTime,
          endTime,
        })),
      ),
  });
});
contractsRouter.post('/', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  const result = await enroll(uid, req.body || {});
  res.status(201).json(result);

});
contractsRouter.post('/:id/decision', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  if (!['ACCEPT', 'REJECT'].includes(req.body.decision)) throw new Error('Quyết định không hợp lệ.');
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (req.body.decision === 'REJECT' && (!reason || reason.length > 2000))
    throw new Error('Vui lòng ghi lý do từ chối (tối đa 2000 ký tự).');
  const ref = db.collection('learning_contracts').doc(String(req.params.id));
  await db.runTransaction(async tx => {
    const data = (await tx.get(ref)).data();
    if (!data || data.userId !== uid) throw new Error('Không tìm thấy hợp đồng.');
    const target = req.body.decision === 'ACCEPT' ? 'WAIT_BALANCE' : 'CANCELLED';
    if (data.status === target) return;
    if (data.decisionDeadlineMs <= Date.now()) throw new Error('Đã hết thời gian quyết định học tiếp.');
    if (data.groupId && data.status === 'WAIT_BALANCE' && target === 'CANCELLED') {
      if (await hasOpenOrder(tx, data, 'BALANCE'))
        throw new Error('Đang xử lý thanh toán. Vui lòng kiểm tra giao dịch trước.');
    } else if (data.status !== 'AWAIT_DECISION')
      throw new Error('Chỉ quyết định sau khi trung tâm xác nhận buổi đầu hoàn thành.');
    tx.update(ref, {
      status: target,
      rejectionReason: target === 'CANCELLED' ? reason : '',
      rejectionCategory:
        target === 'CANCELLED' &&
        ['METHOD', 'PUNCTUALITY', 'COMMUNICATION', 'CHANGED_NEEDS', 'OTHER'].includes(req.body.category)
          ? req.body.category
          : 'OTHER',
      decisionAt: FieldValue.serverTimestamp(),
    });
    activity(
      tx,
      ref.id,
      data,
      uid,
      target === 'CANCELLED' ? 'Người học đã từ chối sau buổi đầu' : 'Người học đã đồng ý tiếp tục gói học',
    );
  });
  res.json({ ok: true });
});
contractsRouter.post('/:id/cancel-unpaid', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  const ref = db.collection('learning_contracts').doc(String(req.params.id));
  await db.runTransaction(async tx => {
    const data = (await tx.get(ref)).data();
    if (!data || data.userId !== uid || data.status !== 'WAIT_FIRST_PAYMENT')
      throw new Error('Chỉ hủy đăng ký chưa thanh toán buổi đầu.');
    const ids: string[] = data.groupId
      ? (await tx.get(db.collection('enrollment_groups').doc(data.groupId))).data()!.contractIds
      : [ref.id];
    const members = await Promise.all(ids.map(id => tx.get(db.collection('learning_contracts').doc(id))));
    for (const member of members) {
      const row = member.data();
      if (
        !row ||
        row.userId !== uid ||
        row.status !== 'WAIT_FIRST_PAYMENT' ||
        (row.groupId && (await hasOpenOrder(tx, row, 'FIRST')))
      )
        throw new Error('Vui lòng kiểm tra giao dịch đang xử lý trước khi hủy đăng ký.');
    }
    members.forEach(member => {
      tx.update(member.ref, { status: 'VOID' });
      activity(tx, member.id, member.data()!, uid, 'Đăng ký chưa thanh toán đã hủy, lịch được giải phóng');
    });
  });
  res.json({ ok: true });
});
contractsRouter.get('/admin/all', ...requireAdmin, async (_req, res) => {
  const docs = await db.collection('learning_contracts').get();
  res.json(docs.docs.map(d => present(d.id, d.data())));
});
contractsRouter.get('/admin/reconciliation', ...requireAdmin, async (_req, res) => {
  const docs = await db.collection('payment_reconciliation').get();
  res.json(docs.docs.map(d => ({ id: d.id, ...d.data() })));
});
contractsRouter.post('/:id/checkout', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  const data = (await db.collection('learning_contracts').doc(String(req.params.id)).get()).data();
  if (!data || data.userId !== uid) throw new Error('Không tìm thấy hợp đồng.');
  if (
    !(data.groupId && data.status === 'AWAIT_DECISION') &&
    !['WAIT_FIRST_PAYMENT', 'WAIT_BALANCE'].includes(data.status)
  )
    throw new Error('Hợp đồng không có khoản thanh toán đang chờ.');
  if ((process.env.PAYMENT_PROVIDER || 'zalopay') === 'zalopay') {
    const config = zaloConfig();
    if (!config) {
      res
        .status(503)
        .json({
          message:
            'Chưa cấu hình ZaloPay sandbox. Chế độ query cần App ID và Key 1; chế độ callback cần thêm Key 2 và URL HTTPS.',
        });
      return;
    }
    res.json(await zaloCheckout(String(req.params.id), uid, config, req.body || {}));
    return;
  }
  if (process.env.PAYMENT_PROVIDER !== 'momo') throw new Error('Cổng thanh toán chưa được hỗ trợ.');
  if(req.body?.walletAmount)throw Error('Ví học tập chỉ hỗ trợ kết hợp ZaloPay.');
  const config = momoConfig();
  if (!config) {
    res
      .status(503)
      .json({ message: 'Trung tâm chưa cấu hình MoMo sandbox. Gói học đã được lưu; vui lòng thử lại sau.' });
    return;
  }
  res.json(await momoCheckout(String(req.params.id), uid, config, req.body || {}));
});
contractsRouter.post('/admin/:id/complete-first', ...requireAdmin, async (req, res) => {
  await completeLesson(String(req.params.id), 0, req.firebaseUser!.uid);
  res.json({ ok: true });
});
contractsRouter.post('/admin/:id/lessons/:index/complete', ...requireAdmin, async (req, res) => {
  await completeLesson(
    String(req.params.id),
    /^\d+$/.test(String(req.params.index)) ? Number(req.params.index) : -1,
    req.firebaseUser!.uid,
  );
  res.json({ ok: true });
});
