import {Router} from 'express';
import {randomUUID} from 'node:crypto';
import {contractLessons} from '../domain/lessonSchedule.js';
import {developmentPackage} from '../domain/developmentPackage.js';
import {getStorage, getDownloadURL} from 'firebase-admin/storage';
import type {Transaction, DocumentReference} from 'firebase-admin/firestore';
import {db} from '../config/firebase.js';
import {requireAuth} from '../middleware/auth.js';
import {account} from './profile.js';
import {decision, progressOf, roadmapPermissions, type LearningRoadmap, type RoadmapLesson, type RoadmapFile, type HomeworkSubmission} from '../domain/roadmap.js';

export const roadmapsRouter = Router();
const connected = ['FIRST_SCHEDULED', 'AWAIT_DECISION', 'WAIT_BALANCE', 'ACTIVE', 'PAUSED', 'COMPLETED'];
const visible = ['PENDING_APPROVAL', 'ACTIVE', 'COMPLETED'];
function id(value: unknown) {
  if (typeof value !== 'string' || !/^[\w-]{1,150}$/.test(value)) throw new Error('Mã dữ liệu không hợp lệ.');
  return value;
}
async function read(ref: DocumentReference, tx?: Transaction) {
  const snapshot = await (tx ? tx.get(ref) : ref.get());
  if (!snapshot.exists) throw new Error('Không tìm thấy dữ liệu lộ trình.');
  return snapshot.data()!;
}
function matches(r: LearningRoadmap, c: Record<string, any>, owner: string) {
  return c.userId === owner && c.learnerId === r.learnerId && c.tutorId === r.tutorId &&
    connected.includes(c.status) && c.subject === r.subject && (!r.packageId || c.packageId === r.packageId);
}
async function authorize(uid: string, roadmapId: string, role: string, tx?: Transaction) {
  const ref = db.collection('learning_roadmaps').doc(id(roadmapId));
  const r = await read(ref, tx) as LearningRoadmap;
  const [learner, contract] = await Promise.all([
    read(db.collection('learners').doc(id(r.learnerId)), tx),
    read(db.collection('learning_contracts').doc(id(r.contractId)), tx),
  ]);
  const permissions = roadmapPermissions(uid, learner, role);
  if (!visible.includes(r.status) || !matches(r, contract, learner.userId)) throw new Error('Lộ trình chưa được công bố hoặc hợp đồng không còn hiệu lực.');
  return {ref, roadmap: {...r, id: ref.id}, learner, contract, permissions};
}
async function lessonsFor(roadmapId: string) {
  const snap = await db.collection('roadmap_lessons').where('roadmapId', '==', roadmapId).get();
  return snap.docs.map(d => ({...d.data(), id: d.id} as RoadmapLesson)).sort((a, b) => a.orderIndex - b.orderIndex);
}
const tutorName = (c: Record<string, any>) => c.tutorName || 'Gia sư phụ trách';

roadmapsRouter.get('/roadmaps', requireAuth, async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid, 'user');
  const learnerId = id(req.query.learnerId);
  const learner = await read(db.collection('learners').doc(learnerId));
  const perms = roadmapPermissions(uid, learner, user.usageRole);
  const [contracts, plans] = await Promise.all(['learning_contracts', 'learning_roadmaps'].map(name =>
    db.collection(name).where('learnerId', '==', learnerId).get()));
  const available = contracts.docs.filter(c => c.data().userId === learner.userId && connected.includes(c.data().status));
  const roadmaps = await Promise.all(plans.docs.flatMap(doc => {
    const r = doc.data() as LearningRoadmap;
    const c = available.find(item => item.id === r.contractId)?.data();
    if (!c || !visible.includes(r.status) || !matches(r, c, learner.userId)) return [];
    return [lessonsFor(doc.id).then(lessons => ({
      ...r, id: doc.id, tutorName: tutorName(c), curriculum: learner.curriculum || learner.grade || '',
      ...progressOf(lessons), ...perms,
    }))];
  }));
  const waiting = available.filter(c => c.data().status !== 'COMPLETED' && !roadmaps.some(r => r.contractId === c.id))
    .map(c => ({contractId: c.id, subject: c.data().subject, tutorName: tutorName(c.data())}));
  const enrollments = contracts.docs.filter(doc=>doc.data().userId===learner.userId)
    .sort((a,b)=>(b.data().createdAt?.toMillis?.() || 0)-(a.data().createdAt?.toMillis?.() || 0))
    .map(doc=>{
      const c=doc.data();
      return {contractId:doc.id,subject:c.subject,status:c.status,canPay:uid===learner.userId,
        goalId:c.goalId,combinationCode:c.combinationCode,targetScore:c.targetScore,
        draft:plans.docs.some(p=>p.data().contractId===doc.id && p.data().status==='DRAFT' && matches(p.data() as LearningRoadmap,c,learner.userId))};
    });
  const preview = await developmentPackage(uid,learnerId);
  if (preview) {
    const c=preview.contract;
    roadmaps.push({...preview.roadmap,canApprove:false,canSubmit:false});
    enrollments.push({contractId:c.id,subject:c.subject,status:c.status,canPay:false,
      goalId:null,combinationCode:null,targetScore:c.targetScore,draft:false});
  }
  res.json({roadmaps, waiting, enrollments});
});

roadmapsRouter.get('/roadmaps/:id', requireAuth, async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid, 'user');
  if (String(req.params.id).startsWith('dev_plan_')) {
    const preview = await developmentPackage(uid);
    if (preview && preview.roadmap.id === req.params.id)
      return res.json({...preview.roadmap,lessons:preview.lessons,canApprove:false,canSubmit:false});
  }
  const {roadmap, learner, contract, permissions} = await authorize(uid, id(req.params.id), user.usageRole);
  const lessons = await lessonsFor(roadmap.id);
  // One homework set and one current submission per lesson, keyed by lesson ID.
  const refs = lessons.flatMap(l => ['homework', 'homework_submissions'].map(name => db.collection(name).doc(l.id)));
  const docs = refs.length ? await db.getAll(...refs) : [];
  const aligned=lessons.length===contract.lessons?.length && lessons.every((row,n)=>row.orderIndex===n+1 && row.estimatedSessions===1);
  res.json({...roadmap, tutorName: tutorName(contract), curriculum: learner.curriculum || learner.grade || '',
    ...permissions, canSubmit: permissions.canSubmit && !['PAUSED', 'COMPLETED'].includes(contract.status),
    ...progressOf(lessons), lessons: lessons.map((l, i) => {
      const homework = docs[i * 2].data();
      const submission = docs[i * 2 + 1].data();
      const slot=contract.lessons?.[i];
      const scheduledSlot=slot && aligned
        ? {date:slot.date,startTime:slot.startTime,endTime:slot.endTime} : undefined;
      return {...l, scheduledSlot, homework, submission: homework ? submission || {
        lessonId: l.id, status: 'NOT_SUBMITTED', submissionFiles: [], note: '',
      } : undefined};
    })});
});

function notifyReview(tx: Transaction, uid: string, plan: LearningRoadmap, title: string, tutor: boolean) {
  tx.create(db.collection('notifications').doc(randomUUID()), {
    uid, title: plan.subject + ' · ' + title, tutor, contractId: plan.contractId,
    learnerId: plan.learnerId, roadmapId: plan.id, kind: 'EVENT',
    target: tutor ? 'TutorStudentDetail' : 'RoadmapPreview',
    createdAtMs: Date.now(), read: false, pushed: false,
  });
}

function input(value: unknown, limit: number, required: boolean) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim()))
    throw new Error('Vui lòng kiểm tra mục tiêu và nội dung từng buổi học.');
  return value.trim();
}

roadmapsRouter.post('/roadmaps/contract/:contractId', requireAuth, async (req,res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid,'tutor');
  const contractId = id(req.params.contractId);
  const {action, targetGoal, lessons, version, roadmapId} = req.body || {};
  if (!['save','send'].includes(action) || !Array.isArray(lessons))
    throw new Error('Vui lòng kiểm tra lại lộ trình.');
  const send = action === 'send';
  const goal = input(targetGoal,1000,send);
  const result = await db.runTransaction(async tx => {
    const ref = db.collection('learning_contracts').doc(contractId);
    const c = await read(ref,tx);
    if (c.tutorId !== uid || !['FIRST_SCHEDULED','AWAIT_DECISION','WAIT_BALANCE','ACTIVE'].includes(c.status))
      throw new Error('Chỉ gia sư phụ trách gói đang học mới được soạn lộ trình.');
    const learner = await read(db.collection('learners').doc(id(c.learnerId)),tx);
    if (learner.userId !== c.userId || learner.status === 'ARCHIVED')
      throw new Error('Hồ sơ người học không còn hiệu lực.');
    const schedule = contractLessons(contractId,c);
    if (!schedule.length || lessons.length !== schedule.length)
      throw new Error('Số buổi phải khớp với gói học đã đăng ký.');
    const plans = await tx.get(db.collection('learning_roadmaps').where('contractId','==',contractId));
    const doc = plans.docs[0];
    const prior = doc?.data() as LearningRoadmap | undefined;
    if (plans.docs.length > 1 || (doc?.id ?? null) !== roadmapId || version !== (prior?.version ?? 0) ||
        (prior && (!matches(prior,c,learner.userId) || !['DRAFT','PENDING_APPROVAL'].includes(prior.status))))
      throw new Error('Lộ trình đã thay đổi hoặc được duyệt. Vui lòng tải lại.');
    const planRef = db.collection('learning_roadmaps').doc(doc?.id ?? randomUUID());
    const previous = doc ? (await tx.get(db.collection('roadmap_lessons').where('roadmapId','==',doc.id)))
      .docs.sort((a,b)=>a.data().orderIndex-b.data().orderIndex) : [];
    if (doc && (previous.length !== schedule.length || previous.some(l=>l.data().estimatedSessions !== 1)))
      throw new Error('Lộ trình cũ không khớp số buổi của gói học.');
    const records = {...c.lessonRecords};
    const rows = schedule.map((s,i)=>{
      const old = previous[i]?.data();
      const locked = s.status === 'COMPLETED' || old?.status === 'COMPLETED';
      const title = input(lessons[i]?.title,120,send);
      const description = input(lessons[i]?.description,5000,send && !locked);
      const fixed = old || records[i]?.teachingPlan;
      if (locked && fixed && (title !== fixed.title || description !== (fixed.description ?? fixed.content ?? '')))
        throw new Error('Không thể sửa nội dung buổi đã hoàn thành.');
      if (send && !locked) records[i] = {...records[i], teachingPlan:{title,content:description}};
      return {roadmapId:planRef.id,orderIndex:i+1,title,description,estimatedSessions:1,
        status:locked ? 'COMPLETED' : old?.status || 'UPCOMING'};
    });
    const plan: LearningRoadmap = {id:planRef.id,contractId,learnerId:c.learnerId,tutorId:uid,
      subject:c.subject,packageId:c.packageId,targetGoal:goal,version:version+1,
      revisionNote:send ? '' : prior?.revisionNote || '',status:send?'PENDING_APPROVAL':'DRAFT'};
    tx.set(planRef,{...plan,updatedAt:new Date().toISOString()},{merge:true});
    rows.forEach((row,i)=>tx.set(db.collection('roadmap_lessons').doc(previous[i]?.id ?? randomUUID()),row,{merge:true}));
    if (send) {
      tx.update(ref,{lessonRecords:records});
      notifyReview(tx,c.userId,plan,'Gia sư đã gửi lộ trình để bạn duyệt',false);
    }
    return {id:plan.id,status:plan.status,version:plan.version};
  });
  res.json(result);
});

for (const action of ['approve', 'request-revision']) {
  roadmapsRouter.post('/roadmaps/:id/' + action, requireAuth, async (req, res) => {
    const uid = req.firebaseUser!.uid;
    const user = await account(uid, 'user');
    const change = await db.runTransaction(async tx => {
      const {ref, roadmap, permissions} = await authorize(uid, id(req.params.id), user.usageRole, tx);
      if ((req.body?.version ?? 0) !== (roadmap.version ?? 0))
        throw new Error('Lộ trình đã được cập nhật. Vui lòng mở lại trước khi duyệt.');
      const update = decision(roadmap.status, permissions.canApprove, action === 'request-revision', req.body?.note);
      notifyReview(tx,roadmap.tutorId,roadmap,action==='approve'?'Đã duyệt lộ trình':'Có yêu cầu điều chỉnh lộ trình',true);
      tx.update(ref, {...update, version:(roadmap.version ?? 0)+1, reviewedBy: uid, reviewedAt: new Date().toISOString()});
      return update;
    });
    res.json(change);
  });
}

async function uploadedFiles(input: unknown, uid: string, lessonId: string): Promise<RoadmapFile[]> {
  if (!Array.isArray(input) || !input.length || input.length > 5) throw new Error('Vui lòng chọn từ 1 đến 5 tệp bài làm.');
  return Promise.all(input.map(async f => {
    const prefix = 'homework/' + uid + '/' + lessonId + '/';
    if (typeof f?.path !== 'string' || !f.path.startsWith(prefix) || !/^[\w-]{1,120}$/.test(f.path.slice(prefix.length))) {
      throw new Error('Đường dẫn tệp bài làm không hợp lệ.');
    }
    const file = getStorage().bucket(process.env.FIREBASE_STORAGE_BUCKET || 'tutorconnect-13877.firebasestorage.app').file(f.path);
    const [metadata] = await file.getMetadata();
    const type = metadata.contentType || '';
    if (!/^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/.test(type) || !Number(metadata.size) || Number(metadata.size) > 10 * 1024 * 1024) {
      throw new Error('Chỉ nhận ảnh hoặc PDF tối đa 10 MB mỗi tệp.');
    }
    return {path: f.path, type, name: String(f.name || 'Bài làm').slice(0, 150), url: await getDownloadURL(file)};
  }));
}

roadmapsRouter.post('/lessons/:lessonId/homework/submit', requireAuth, async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid, 'user');
  const lessonId = id(req.params.lessonId);
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (note.length > 1000) throw new Error('Ghi chú tối đa 1.000 ký tự.');
  const lessonRef = db.collection('roadmap_lessons').doc(lessonId);
  const homeworkRef = db.collection('homework').doc(lessonId);
  const submissionRef = db.collection('homework_submissions').doc(lessonId);
  async function check(tx?: Transaction) {
    const lesson = await read(lessonRef, tx);
    const {roadmap, permissions, contract} = await authorize(uid, lesson.roadmapId, user.usageRole, tx);
    if (!permissions.canSubmit) throw new Error('Chỉ học sinh mới có thể nộp bài.');
    if (roadmap.status !== 'ACTIVE' || ['PAUSED', 'COMPLETED'].includes(contract.status)) throw new Error('Lộ trình hiện không nhận bài nộp.');
    await read(homeworkRef, tx);
    const existing = await (tx ? tx.get(submissionRef) : submissionRef.get());
    if (existing.data()?.status === 'GRADED') throw new Error('Bài đã được chấm, không thể nộp lại.');
  }
  await check();
  const submissionFiles = await uploadedFiles(req.body?.submissionFiles, uid, lessonId);
  const data: HomeworkSubmission = {lessonId, submittedBy: uid, submissionFiles, note, submittedAt: new Date().toISOString(), status: 'SUBMITTED'};
  await db.runTransaction(async tx => {
    await check(tx);
    tx.set(submissionRef, {...data});
  });
  res.json(data);
});
