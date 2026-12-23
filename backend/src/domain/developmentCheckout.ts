import {createHash} from 'node:crypto';
import {db} from '../config/firebase.js';
import {createZaloOrder, queryZaloPayment, validZaloTransaction, zaloConfig, zaloOrderId, ZaloSignatureError} from '../services/zalopay.js';
import QRCode from 'qrcode';
import {developmentPackage} from './developmentPackage.js';

// Only a signed Sandbox query can settle this separate development ledger.
export async function sandboxBill(c: FirebaseFirestore.DocumentData, tutor: boolean, create = false) {
  if (!c.simulation || !c.id.startsWith('dev_month_') || !import.meta.url.endsWith('.ts') ||
      process.env.NODE_ENV === 'production' || (tutor && create)) return;
  const config = zaloConfig();
  if (!config || config.verifyMode !== 'query') return;
  const ref = db.collection('dev_package_orders').doc(c.id);
  let order = (await ref.get()).data();
  if (order && ((order.appId !== config.appId && order.status !== 'rejected') || order.amount !== c.total ||
      order.userId !== c.userId || order.tutorId !== c.tutorId)) throw Error('Đơn thử nghiệm không khớp.');
  if (order?.status === 'pending') {
    const result = await queryZaloPayment(order.orderId, config);
    let patch;
    if (result.return_code === 1) {
      if (result.amount !== order.amount || !validZaloTransaction(result.zp_trans_id))
        throw Error('Sai số tiền hoặc mã giao dịch ZaloPay.');
      patch = {status:'paid', transaction:String(result.zp_trans_id), paidAt:new Date().toISOString()};
    } else if (result.return_code === 2 && result.sub_return_code === -54) {
      patch = {status:'expired'};
    }
    if (patch) {
      const id = order.orderId;
      await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.orderId === id && current?.status === 'pending') tx.update(ref, patch);
      });
      order = (await ref.get()).data();
    }
  }
  if (create && (!order || ['expired','rejected'].includes(order.status))) {
    const appTime = Date.now();
    const draft = {appTime, appId:config.appId, orderId:zaloOrderId(appTime), amount:c.total,
      userId:c.userId, tutorId:c.tutorId, provider:'zalopay', environment:'sandbox', status:'pending',
      appUser:createHash('sha256').update(c.userId).digest('hex').slice(0,40),
      embedData:JSON.stringify({redirecturl:config.redirectUrl,preferred_payment_method:['zalopay_wallet']}),
      callbackUrl:'', description:'TutorConnect - Goi Toan 1 thang (Sandbox)'};
    order = await db.runTransaction(async tx => {
      const latest = (await tx.get(ref)).data();
      if (latest && !['expired','rejected'].includes(latest.status)) throw Error('Đơn đã tồn tại. Vui lòng tải lại.');
      tx.set(ref, draft);
      return draft;
    });
  }
  if (!order) return;
  if (create && order.status === 'pending' && !order.url) {
    const id = order.orderId;
    try {
      const result = await createZaloOrder(order as Parameters<typeof createZaloOrder>[0],config);
      await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.orderId !== id || current?.status !== 'pending') throw Error('Đơn đã thay đổi.');
        tx.update(ref, result);
      });
      Object.assign(order,result);
    } catch (error) {
      if (error instanceof ZaloSignatureError) await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.orderId === id && !current?.url && current?.status === 'pending')
          tx.update(ref,{status:'rejected',reason:'SIGNATURE_REJECTED'});
      });
      throw error;
    }
  }
  const qrImage = !tutor && order.status === 'pending' && order.qr && order.appTime + 900000 > Date.now()
    ? await QRCode.toDataURL(order.qr,{width:480,margin:4}) : undefined;
  return {code:order.orderId, total:order.amount, status:order.status, transaction:order.transaction,
    paidAt:order.paidAt, qrImage, expiresAt:order.appTime+900000, url:!tutor && order.status==='pending' ? order.url : undefined};
}

export async function checkoutPreview(uid:string, contractId:string) {
  const preview = await developmentPackage(uid);
  if (!preview || preview.contract.id !== contractId) throw Error('Không tìm thấy gói thử nghiệm.');
  return sandboxBill(preview.contract,false,true);
}
