import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { db } from '../config/firebase.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import { account } from './profile.js';
import { contractLessons, weekBounds, REVIEW_LEVELS } from '../domain/lessonSchedule.js';
import { validateSchedule, minutes } from '../domain/schedule.js';
import { validDate } from '../domain/profiles.js';
import { checkBooking, overlaps } from '../domain/bookingLocks.js';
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
  if (!/^\d+$/.test(String(req.params.index)) || !Number.isSafeInteger(index))
    throw new Error('Buổi học không hợp lệ.');
  const simulation = id.startsWith('dev_month_');
  const preview = simulation ? await developmentPackage(uid,undefined,user.role==='tutor') : undefined;
  if (simulation && (!preview?.previewKey || preview.contract.id !== id ||
      !['plan','report','confirm','journal','homework'].includes(action)))
    throw new Error('Không thể thao tác trên buổi học thử nghiệm này.');
  const ref = preview ? db.collection('dev_package_previews').doc(preview.previewKey!) : db.collection('learning_contracts').doc(id);
  await db.runTransaction(async tx => {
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
    } else if (action === 'change') {
      if (
        !['UPCOMING', 'AWAIT_CONFIRMATION'].includes(lesson.status) ||
        record.attendance?.status === 'REPORTED' ||
        record.attendance?.status === 'DISPUTED'
      )
        throw new Error(
          'Không thể đổi buổi chưa kích hoạt, đang học hoặc chờ xác nhận hai phía.',
        );
      if (record.change?.status === 'PENDING')
        throw new Error('Đã có đề nghị đang chờ.');
      const proposed = {
        date: text(req.body.date, true),
        startTime: text(req.body.startTime, true),
        endTime: text(req.body.endTime, true),
      };
      if (
        !validDate(proposed.date) ||
        validateSchedule([
          {
            dayOfWeek: 'MONDAY',
            startTime: proposed.startTime,
            endTime: proposed.endTime,
          },
        ]) ||
        minutes(proposed.endTime) - minutes(proposed.startTime) !==
          minutes(lesson.endTime) - minutes(lesson.startTime) ||
        Date.parse(`${proposed.date}T${proposed.startTime}:00+07:00`) <=
          Date.now()
      )
        throw new Error(
          'Ngày giờ học bù phải ở tương lai và giữ nguyên thời lượng.',
        );
      record.change = {
        id: randomUUID(),
        ...proposed,
        reason: text(req.body.reason, true),
        requestedBy: uid,
        status: 'PENDING',
        createdAtMs: Date.now(),
        original: data.lessons[index],
      };
      title = 'Có đề nghị đổi lịch / học bù cần phản hồi';
    } else if (action === 'change-response') {
      const change = record.change;
      if (
        !change ||
        change.status !== 'PENDING' ||
        change.requestedBy === uid ||
        change.id !== req.body.changeId ||
        !['ACCEPT', 'REJECT'].includes(req.body.decision)
      )
        throw new Error(
          'Đề nghị không hợp lệ hoặc không thuộc lượt phản hồi của bạn.',
        );
      if (req.body.decision === 'ACCEPT') {
        if (!['UPCOMING', 'AWAIT_CONFIRMATION'].includes(lesson.status))
          throw new Error('Trạng thái buổi học đã thay đổi.');
        if (
          Date.parse(`${change.date}T${change.startTime}:00+07:00`) <=
          Date.now()
        )
          throw new Error(
            'Lịch đề nghị đã qua. Vui lòng từ chối và tạo đề nghị mới.',
          );
        const proposed = {
          date: change.date,
          startTime: change.startTime,
          endTime: change.endTime,
        };
        const lessons = data.lessons.map((l: any, i: number) =>
          i === index ? proposed : l,
        );
        if (
          lessons.some(
            (l: any, i: number) => i !== index && overlaps(l, proposed),
          )
        )
          throw new Error('Trùng buổi khác trong gói.');
        const week = weekBounds(change.date);
        if (
          lessons.filter((l: any) => l.date >= week.start && l.date <= week.end)
            .length > 2
        )
          throw new Error('Không vượt quá 2 buổi/tuần.');
        if (
          index > 0 &&
          `${proposed.date} ${proposed.startTime}` <=
            `${lessons[0].date} ${lessons[0].startTime}`
        )
          throw new Error('Buổi còn lại phải sau buổi đầu.');
        if (
          index === 0 &&
          lessons.some(
            (l: any, i: number) =>
              i > 0 &&
              `${l.date} ${l.startTime}` <=
                `${proposed.date} ${proposed.startTime}`,
          )
        )
          throw new Error('Buổi đầu phải trước các buổi còn lại.');
        lock = await checkBooking(tx, { ...data, lessons }, id);
        patch.lessons = lessons;
        if (record.attendance?.status === 'REOPENED') {
          record.attendanceHistory = [...(record.attendanceHistory || []), {...record.attendance}];
          record.attendance = {
            status: 'MAKEUP_SCHEDULED',
            resolution: record.attendance.resolution,
            scheduledAtMs: Date.now(),
          };
        }
      }
      record.change = {
        ...change,
        status: req.body.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED',
        respondedAtMs: Date.now(),
        respondedBy: uid,
      };
      patch.scheduleHistory = [
        ...(data.scheduleHistory || []),
        { ...record.change, lessonIndex: index },
      ];
      title =
        req.body.decision === 'ACCEPT'
          ? 'Lịch học đã được thay đổi'
          : 'Đề nghị đổi lịch đã bị từ chối';
    } else throw new Error('Thao tác không hợp lệ.');
    records[index] = record;
    if (simulation) {
      // Keep simulated attendance separate from real contracts, notifications and revenue.
      tx.update(ref, {contract:{...data,...patch,lessonRecords:records}});
      return;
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
  res.json({ ok: true });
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
