import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { db } from '../config/firebase.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import { account } from './profile.js';
import { contractLessons, REVIEW_LEVELS } from '../domain/lessonSchedule.js';
import { validateSchedule, minutes } from '../domain/schedule.js';
import { validDate } from '../domain/profiles.js';
import {planChange, signature, type LessonMove} from '../domain/reschedule.js';
import { checkBooking } from '../domain/bookingLocks.js';
import { activity } from '../domain/activity.js';
import { completionPatch } from '../domain/completeLesson.js';
import { developmentPackage } from '../domain/developmentPackage.js';
import { progressOf, type RoadmapLesson } from '../domain/roadmap.js';

export const operationsRouter = Router();
operationsRouter.use(requireAuth);
operationsRouter.get('/admin/activity', ...requireAdmin, async (_req,res)=>{
  const [events,notices]=await Promise.all([db.collection('activity_log').get(),db.collection('notifications').get()]);
  res.json({events:events.docs.map(d=>({id:d.id,...d.data()})).sort((a:any,b:any)=>b.createdAtMs-a.createdAtMs).slice(0,100),notifications:{total:notices.docs.length,waiting:notices.docs.filter(d=>!d.data().pushed).length,retry:notices.docs.filter(d=>d.data().deliveryStatus==='RETRY').length}});
});
const text = (value: unknown, required = false) => {
  if (
    typeof value !== 'string' ||
    value.length > 5000 ||
    (required && !value.trim())
  )
    throw new Error('Nội dung phải từ 1 đến 5000 ký tự.');
  return value.trim();
};
async function owned(uid: string, id: string) {
  const user = await account(uid);
  if (id.startsWith('dev_month_')) {
    const preview = await developmentPackage(uid, undefined, user.role === 'tutor');
    if (preview?.contract.id !== id) throw new Error('Không có quyền xem lớp thử nghiệm.');
    return {user, data:preview.contract};
  }
  const ref = db.collection('learning_contracts').doc(id);
  const data = (await ref.get()).data();
  if (!data || data[user.role === 'tutor' ? 'tutorId' : 'userId'] !== uid)
    throw new Error('Không có quyền xem lớp học.');
  return { user, ref, data };
}
operationsRouter.get('/students', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'tutor');
  const [docs, plans, preview] = await Promise.all([
    db.collection('learning_contracts').where('tutorId','==',uid).get(),
    db.collection('learning_roadmaps').where('tutorId','==',uid).get(),
    developmentPackage(uid, undefined, true),
  ]);
  const students = new Map<string, any>();
  const classes = docs.docs.map(doc => ({id:doc.id, data:doc.data()}));
  if (preview) classes.push({id:preview.contract.id, data:preview.contract});
  const byContract = new Map(classes.map(c=>[c.id,c.data]));
  const priority = ['ACTIVE','PENDING_APPROVAL','DRAFT','COMPLETED'];
  const selected = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  for (const doc of plans.docs) {
    const p = doc.data();
    const c = byContract.get(p.contractId);
    if (!c || c.status === 'VOID' || c.learnerId !== p.learnerId || c.subject !== p.subject ||
        (p.packageId && c.packageId !== p.packageId) || !priority.includes(p.status)) continue;
    const previous = selected.get(p.contractId);
    if (!previous || priority.indexOf(p.status) < priority.indexOf(previous.data().status)) selected.set(p.contractId,doc);
  }
  const summaries = new Map();
  await Promise.all([...selected].map(async ([contractId,doc])=>{
    const p = doc.data();
    const snapshot = await db.collection('roadmap_lessons').where('roadmapId','==',doc.id).get();
    const lessons = snapshot.docs.map(d=>d.data() as RoadmapLesson).sort((a,b)=>a.orderIndex-b.orderIndex);
    summaries.set(contractId,{
      id:doc.id, version:p.version ?? 0, revisionNote:p.revisionNote,
      goal:p.targetGoal, status:p.status,...progressOf(lessons),
      topics:lessons.map(l=>({title:l.title,description:l.description,status:l.status,estimatedSessions:l.estimatedSessions})),
    });
  }));
  if (preview) summaries.set(preview.contract.id,{
    goal:preview.roadmap.targetGoal, status:preview.roadmap.status,...progressOf(preview.lessons),
    topics:preview.lessons.map(l=>({title:l.title, status:l.status, homework:l.homework?.title})),
  });
  for (const doc of classes) {
    const data = doc.data;
    if (['VOID','INVITED','WAIT_FIRST_PAYMENT'].includes(data.status)) continue;
    const id = data.learnerId || doc.id;
    const item = students.get(id) || {
      id,
      name: data.learnerName || 'Học sinh',
      subjects: [],
      contracts: [],
      done: 0,
      total: 0,
    };
    const lessons = contractLessons(doc.id, data);
    const done = lessons.filter(l => l.status === 'COMPLETED').length;
    const total = lessons.filter(l => l.status !== 'CANCELLED').length;
    item.done += done;
    item.total += total;
    item.subjects = [...new Set([...item.subjects, data.subject])];
    item.contracts.push({
      id: doc.id,
      packageLabel: data.packageLabel,
      subject:data.subject,
      plan:summaries.get(doc.id),
      simulation:!!data.simulation,
      status: data.status,
      done,
      total,
      lessons,
    });
    students.set(id, item);
  }
  // Only fetch photos for current students whose profile belongs to the contracting account.
  const owners = new Map<string, string>();
  for (const {data} of classes) {
    const id = data.learnerId;
    if (typeof id === 'string' && id && !id.includes('/') && data.userId && students.has(id) &&
        ['FIRST_SCHEDULED', 'ACTIVE', 'AWAIT_DECISION', 'WAIT_BALANCE', 'PAUSED'].includes(data.status)) {
      owners.set(id, data.userId);
    }
  }
  if (owners.size) {
    const refs = [...owners.keys()].map(id => db.collection('learners').doc(id));
    const profiles = await db.getAll(...refs, {fieldMask: ['userId', 'status', 'interests.photo']});
    for (const doc of profiles) {
      const learner = doc.data();
      const photo = learner?.interests?.photo;
      if (learner && learner.userId === owners.get(doc.id) && learner.status !== 'ARCHIVED' &&
          typeof photo === 'string' && photo.length <= 180000 && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(photo)) {
        students.get(doc.id).photo = photo;
      }
    }
  }
  res.json([...students.values()]);
});
operationsRouter.get('/class/:id', async (req, res) => {
  const { user, data } = await owned(
    req.firebaseUser!.uid,
    String(req.params.id),
  );
  res.json({
    role: user.role,
    records: data.lessonRecords || {},
    history: data.scheduleHistory || [],
    completed: Object.keys(data.completedLessons || {}),
  });
});
operationsRouter.post('/class/:id/lesson/:index/:action', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid);
  const id = String(req.params.id);
  const index = Number(req.params.index);
  const action = String(req.params.action);
  const previewOnly = action === 'change-preview';
  if (!/^\d+$/.test(String(req.params.index)) || !Number.isSafeInteger(index))
    throw new Error('Buổi học không hợp lệ.');
  const simulation = id.startsWith('dev_month_');
  const preview = simulation ? await developmentPackage(uid,undefined,user.role==='tutor') : undefined;
  if (simulation && (!preview?.previewKey || preview.contract.id !== id ||
      !['plan','report','confirm','journal','homework'].includes(action)))
    throw new Error('Không thể thao tác trên buổi học thử nghiệm này.');
  const ref = preview ? db.collection('dev_package_previews').doc(preview.previewKey!) : db.collection('learning_contracts').doc(id);
  const result = await db.runTransaction(async tx => {
    const stored = (await tx.get(ref)).data();
    const data = simulation ? stored?.contract : stored;
    if (simulation && (!stored?.simulation || !data?.simulation || data.id !== id ||
        data.learnerId !== preview?.contract.learnerId || data.userId !== preview?.contract.userId ||
        data.tutorId !== preview?.contract.tutorId)) throw new Error('Gói thử nghiệm đã thay đổi.');
    if (
      !data ||
      data[user.role === 'tutor' ? 'tutorId' : 'userId'] !== uid ||
      !data.lessons?.[index]
    )
      throw new Error('Không có quyền thao tác buổi học.');
    const learner = !simulation && data.learnerId
      ? (await tx.get(db.collection('learners').doc(data.learnerId))).data() : undefined;
    const linkedStudent = learner && learner.userId === data.userId && learner.status !== 'ARCHIVED'
      ? learner.linkedStudentUid : undefined;
    if (data.status === 'INVITED') throw Error('Gia sư chưa nhận lớp.');
    const lesson = contractLessons(id, data)[index];
    const records = { ...data.lessonRecords };
    const record = { ...records[index] };
    let title = '';
    let patch: Record<string, any> = {};
    let lock: (() => void) | undefined;
    if (action === 'plan') {
      if (user.role !== 'tutor' || ['VOID','CANCELLED','WAIT_FIRST_PAYMENT'].includes(data.status) ||
          lesson.status === 'CANCELLED') throw new Error('Chỉ gia sư phụ trách được chỉnh bài của gói đã đăng ký.');
      const name = text(req.body.title, true);
      if (name.length > 120) throw new Error('Tên bài học tối đa 120 ký tự.');
      const content = text(req.body.content ?? '');
      record.teachingPlan = {title:name, content};
      title = 'Gia sư đã cập nhật nội dung buổi học';
    } else if (action === 'journal') {
      if (
        user.role !== 'tutor' ||
        !['AWAIT_CONFIRMATION', 'COMPLETED'].includes(lesson.status)
      )
        throw new Error('Chỉ gia sư ghi nhật ký sau buổi học đã kích hoạt.');
      if ((req.body.homework || '').trim() !== (record.journal?.homework || '')) record.homeworkDone = false;
      record.journal = {
        content: text(req.body.content, true),
        feedback: text(req.body.feedback || ''),
        homework: text(req.body.homework || ''),
        nextGoal: text(req.body.nextGoal || ''),
        updatedAtMs: Date.now(),
      };
      title = record.journal.homework ? 'Gia sư đã cập nhật nhật ký và bài tập' : 'Gia sư đã cập nhật nhật ký buổi học';
    } else if (action === 'homework') {
      if (user.role !== 'user' || !record.journal?.homework)
        throw new Error('Không có bài tập để cập nhật.');
      if (typeof req.body.done !== 'boolean')
        throw new Error('Trạng thái không hợp lệ.');
      record.homeworkDone = req.body.done;
      title = 'Người học đã cập nhật tiến độ bài tập';
    } else if (action === 'report') {
      if (
        user.role !== 'tutor' ||
        lesson.status !== 'AWAIT_CONFIRMATION' ||
        record.change?.status === 'PENDING'
      )
        throw new Error(
          'Chỉ báo đã dạy sau giờ kết thúc và không có yêu cầu đổi lịch đang chờ.',
        );
      if (record.attendance?.status === 'REPORTED') return;
      if (record.attendance?.status === 'DISPUTED')
        throw new Error('Buổi học đang chờ trung tâm giải quyết.');
      if (record.attendance?.status === 'REOPENED')
        throw new Error('Cần thống nhất lịch học bù và dạy xong buổi mới trước khi báo hoàn thành.');
      const level = req.body?.level;
      if (!REVIEW_LEVELS.includes(level)) throw new Error('Vui lòng chọn mức tiếp thu của học sinh.');
      const comment = req.body?.comment;
      if (typeof comment !== 'string' || !comment.trim() || comment.trim().length > 1000)
        throw new Error('Vui lòng nhập nhận xét buổi học, tối đa 1.000 ký tự.');
      record.attendance = { status: 'REPORTED', reportedAtMs: Date.now(),
        review: {level,comment:comment.trim()} };
      title = 'Gia sư đã gửi nhận xét. Vui lòng xem và xác nhận buổi học.';
    } else if (action === 'confirm' || action === 'dispute') {
      // Parent onboarding can keep the original student account type.
      const canConfirm = data.userId === uid && user.usageRole !== 'LINKED_STUDENT' &&
        (user.role === 'user' || (user.role === 'student' && user.usageRole === 'PARENT'));
      if (
        !canConfirm ||
        record.attendance?.status !== 'REPORTED' ||
        lesson.status !== 'AWAIT_CONFIRMATION'
      )
        throw new Error('Buổi học chưa chờ xác nhận.');
      if (action === 'confirm') {
        patch = completionPatch(data, index, uid);
        record.attendance = {
          ...record.attendance,
          status: 'CONFIRMED',
          confirmedAtMs: Date.now(),
        };
        title = 'Phụ huynh đã xác nhận hoàn thành buổi học';
      } else {
        record.attendance = {
          ...record.attendance,
          status: 'DISPUTED',
          reason: text(req.body.reason, true),
        };
        title = 'Buổi học có phản hồi cần trung tâm xử lý';
      }
    } else if (previewOnly || action === 'change' || action === 'change-response') {
      const tutor = uid === data.tutorId && user.role === 'tutor';
      const owner = uid === data.userId && ['user','student','parent'].includes(user.role);
      if ((!owner && !tutor) || user.usageRole === 'LINKED_STUDENT' ||
          uid === linkedStudent || data.userId === data.tutorId)
        throw new Error('Chỉ gia sư và người đặt lớp được đổi lịch.');
      const replying = action === 'change-response';
      const change = record.change;
      const decision = req.body.decision;
      if (replying) {
        const peer = tutor ? data.userId : data.tutorId;
        if (change?.status !== 'PENDING' || change.id !== req.body.changeId ||
            (decision === 'WITHDRAW' ? change.requestedBy !== uid :
              !['ACCEPT','REJECT'].includes(decision) || change.requestedBy !== peer))
          throw new Error('Đề nghị không hợp lệ hoặc không thuộc lượt phản hồi của bạn.');
      } else if (change?.status === 'PENDING') {
        throw new Error('Đã có đề nghị đang chờ.');
      }
      // A pending proposal never reserves a second slot. Repeat all checks under
      // the same two participant locks immediately before moving the lesson.
      if (!replying || decision === 'ACCEPT') {
        if (!['ACTIVE','FIRST_SCHEDULED','AWAIT_DECISION','WAIT_BALANCE'].includes(data.status) ||
            !['UPCOMING','AWAIT_CONFIRMATION','WAIT_DECISION','WAIT_BALANCE'].includes(lesson.status) ||
            ['REPORTED','DISPUTED','CONFIRMED'].includes(record.attendance?.status))
          throw new Error('Buổi học này không còn đủ điều kiện đổi lịch.');
        if (replying && ['date','startTime','endTime'].some(k => change.original?.[k] !== data.lessons[index][k]))
          throw new Error('Lịch gốc đã thay đổi. Vui lòng từ chối và tạo đề nghị mới.');
        const source = replying ? change : req.body;
        const proposed = {
          date: text(source.date,true),
          startTime: text(source.startTime,true),
          endTime: text(source.endTime,true),
        };
        if (!validDate(proposed.date) || validateSchedule([{...proposed,dayOfWeek:'MONDAY'}]) ||
            minutes(proposed.endTime)-minutes(proposed.startTime) !== minutes(lesson.endTime)-minutes(lesson.startTime) ||
            Date.parse(proposed.date+'T'+proposed.startTime+':00+07:00') <= Date.now())
          throw new Error('Lịch mới phải ở tương lai và giữ nguyên thời lượng buổi học.');
        if (proposed.date === lesson.date && proposed.startTime === lesson.startTime)
          throw new Error('Vui lòng chọn ngày hoặc giờ khác lịch hiện tại.');
        const {lessons,moves} = planChange(id,data,index,proposed);
        const plans = await tx.get(db.collection('learning_roadmaps').where('contractId','==',id));
        for (const plan of plans.docs) {
          const rows = await tx.get(db.collection('roadmap_lessons').where('roadmapId','==',plan.id));
          if (rows.docs.some(d=>d.data().status==='COMPLETED' && moves.some(m=>m.index+1===d.data().orderIndex)))
            throw Error('Không thể đổi buổi đã hoàn thành trong lộ trình.');
        }
        const expected = signature(moves);
        const commit = await checkBooking(tx,{...data,lessons:moves.map(m=>m.after)},id);
        if (previewOnly) return {moves,previewKey:expected};
        if (replying && change.moves && signature(change.moves)!==expected)
          throw Error('Các buổi liên quan đã thay đổi. Hãy từ chối và tạo đề nghị mới.');
        if ((moves.length>1 || (!replying && req.body.previewKey!==undefined)) && req.body.previewKey!==expected)
          throw Error('Vui lòng xem lại toàn bộ lịch mới trước khi xác nhận.');
        if (!replying) {
          record.change = {id:randomUUID(),...proposed,moves,previewKey:expected,reason:text(req.body.reason,true),
            requestedBy:uid,status:'PENDING',createdAtMs:Date.now(),original:data.lessons[index]};
          title = 'Có đề nghị đổi lịch / học bù cần phản hồi';
        } else {
          lock = commit;
          patch.lessons = lessons;
          for (const move of moves) {
            if (move.index===index) continue;
            const previous=records[move.index] || {};
            records[move.index]={...previous,change:{
              id:change.id, status:'ACCEPTED', requestedBy:change.requestedBy, requestedIndex:index,
              respondedBy:uid, respondedAtMs:Date.now(), reason:change.reason,
              original:move.before,...move.after,
            }};
          }
          if (record.attendance?.status === 'REOPENED') {
            record.attendanceHistory = [...(record.attendanceHistory || []), {...record.attendance}];
            record.attendance = {status:'MAKEUP_SCHEDULED', resolution:record.attendance.resolution, scheduledAtMs:Date.now()};
          }
        }
      }
      if (replying) {
        record.change = {...change, respondedAtMs:Date.now(), respondedBy:uid,
          status:decision==='ACCEPT' ? 'ACCEPTED' : decision==='WITHDRAW' ? 'WITHDRAWN' : 'REJECTED'};
        const {moves,previewKey,...event} = record.change;
        const changes = moves?.map((m:LessonMove)=>({
          ...event,lessonIndex:m.index,original:m.before,...m.after,requestedIndex:index,
        })) ?? [{...event,lessonIndex:index}];
        patch.scheduleHistory = [...(data.scheduleHistory || []),...changes];
        title = decision==='ACCEPT' ? 'Lịch học đã được thay đổi' :
          decision==='WITHDRAW' ? 'Đề nghị đổi lịch đã được rút lại' : 'Đề nghị đổi lịch đã bị từ chối';
      }
    } else throw new Error('Thao tác không hợp lệ.');
    records[index] = record;
    if (simulation) {
      // Keep simulated attendance separate from real contracts, notifications and revenue.
      tx.update(ref, {contract:{...data,...patch,lessonRecords:records}});
      return;
    }
    // A private, opaque invalidation signal. Keep the actual schedule behind
    // the authenticated APIs. Write it atomically with the lesson and history.
    if (action === 'change' || action === 'change-response') {
      const recipients = new Set<string>([data.userId, data.tutorId]);
      if (patch.lessons && linkedStudent) recipients.add(linkedStudent);
      const scheduleRevision = randomUUID();
      const accounts = await Promise.all([...recipients].map(userId =>
        tx.get(db.collection('users').doc(userId))));
      for (const recipient of accounts) {
        if (recipient.exists) tx.update(recipient.ref, {scheduleRevision});
      }
    }
    lock?.();
    tx.update(ref, { ...patch, lessonRecords: records });
    activity(tx, id, data, uid, title, index);
    if (linkedStudent && linkedStudent !== uid && linkedStudent !== data.userId &&
        (['report','confirm','journal'].includes(action) || title==='Lịch học đã được thay đổi')) {
      tx.create(db.collection('notifications').doc(),{
        uid:linkedStudent,contractId:id,lessonIndex:index,learnerId:data.learnerId,
        title:action==='report'?'Gia sư đã gửi nhận xét buổi học':title,
        target:'LessonDetail',kind:'EVENT',createdAtMs:Date.now(),read:false,pushed:false,
      });
    }
  });
  res.json(result ?? { ok: true });
});
operationsRouter.get('/admin/classes', ...requireAdmin, async (_req, res) => {
  const docs = await db.collection('learning_contracts').get();
  res.json(
    docs.docs.map(d => ({
      id: d.id,
      ...d.data(),
      lessons: contractLessons(d.id, d.data()),
    })),
  );
});
operationsRouter.post(
  '/admin/:id/:index/resolve',
  ...requireAdmin,
  async (req, res) => {
    const ref = db.collection('learning_contracts').doc(String(req.params.id));
    const index = Number(req.params.index);
    if (!Number.isSafeInteger(index) || index < 0)
      throw new Error('Buổi không hợp lệ.');
    const note = text(req.body.note, true);
    if (!['COMPLETE', 'REOPEN'].includes(req.body.decision))
      throw new Error('Quyết định không hợp lệ.');
    await db.runTransaction(async tx => {
      const data = (await tx.get(ref)).data();
      const records = { ...data?.lessonRecords };
      const record = { ...records[index] };
      if (!data || record.attendance?.status !== 'DISPUTED')
        throw new Error('Không có tranh chấp đang chờ.');
      const patch =
        req.body.decision === 'COMPLETE'
          ? completionPatch(data, index, req.firebaseUser!.uid)
          : {};
      record.attendance = {
        ...record.attendance,
        status: req.body.decision === 'COMPLETE' ? 'CONFIRMED' : 'REOPENED',
        resolution: note,
        resolvedBy: req.firebaseUser!.uid,
      };
      records[index] = record;
      tx.update(ref, { ...patch, lessonRecords: records });
      activity(
        tx,
        ref.id,
        data,
        req.firebaseUser!.uid,
        `Trung tâm đã xử lý phản hồi: ${note}`,
        index,
      );
    });
    res.json({ ok: true });
  },
);
