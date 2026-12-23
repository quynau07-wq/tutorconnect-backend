import {activity} from '../domain/activity.js';
import {Router} from 'express';
import {learnerProfiles} from './learnerProfiles.js';
import {FieldValue} from 'firebase-admin/firestore';
import {db} from '../config/firebase.js';
import {requireAuth} from '../middleware/auth.js';
import {requireAdmin} from '../middleware/admin.js';
import {account, tutorStatus, acceptsNewClasses} from './profile.js';
import {matchSchedule, validateSchedule} from '../domain/schedule.js';
import {emptyTutorDraft, validDate, validateTutorForTeaching} from '../domain/profiles.js';
import {rankMonthlyTutors, vietnamMonth} from '../domain/tutorRanking.js';
import {PACKAGES} from '../domain/packages.js';
import {point, proximity, tutorJob} from '../domain/geo.js';
import {validateJobStartDate, vietnamToday} from '../domain/jobDates.js';
import {buildLearningPlan, validateLearningPreferences, validateAssessment, type Assessment} from '../domain/learningPlan.js';

export const learningRouter = Router();
learningRouter.use(requireAuth);
learningRouter.use(async (req,res,next) => {
  if ((/^\/(tutors|jobs|applications)(\/|$)/i.test(req.path) || (req.method==='POST' && /^\/learners\/?$/i.test(req.path))) &&
      (await account(req.firebaseUser!.uid)).usageRole === 'LINKED_STUDENT')
    throw new Error('Phụ huynh quản lý hồ sơ và tìm gia sư cho con.');
  next();
});
learningRouter.use('/learners', learnerProfiles);
const teachingProfileReady = (profile: Record<string, any> = {}) =>
  validateTutorForTeaching({...emptyTutorDraft(), ...profile}, {front: '', back: '', portrait: ''}) === null;
const text = (value: unknown, required = false) => {
  if (typeof value !== 'string' || value.length > 10000 || (required && !value.trim())) throw new Error('Vui lòng điền thông tin hợp lệ.');
  return value.trim();
};
const number = (value: unknown, min = 0, max = 100000000) => {
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '' || !Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max) throw new Error('Giá trị số không hợp lệ.');
  return Number(value);
};
export async function publicTutor(uid: string, origin?: unknown) {
  const [user, profile] = await Promise.all([db.collection('users').doc(uid).get(), db.collection('tutor_profiles').doc(uid).get()]);
  const data = user.data();
  if (!data || !acceptsNewClasses(data)) throw new Error('Gia sư hiện không nhận lớp mới.');
  const p = {...data, ...profile.data()};
  const fields = ['displayName', 'photoURL', 'title', 'bio', 'subjects', 'grades', 'levels', 'university', 'major', 'educationLevel', 'experience', 'experienceYears', 'teachingMethod', 'strengths', 'achievements', 'teachingModes', 'teachingAreas', 'travelRadius', 'onlinePrice', 'offlinePrice', 'priceUnit', 'availabilityStartDate', 'availability', 'identityVerified', 'educationVerified'];
  return Object.fromEntries([['id', uid], ...Object.entries(p.teachingModes?.some((m:string)=>m!=='ONLINE') ? proximity(origin,p.coordinates,p.travelRadius) : {}), ...fields.filter(key => p[key] !== undefined).map(key => [key, p[key]])]);
}

learningRouter.get('/learners', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  const snapshot = await db.collection('learners').where('userId', '==', uid).get();
  res.json(snapshot.docs.filter(d => d.data().status !== 'ARCHIVED').map(d => ({id: d.id, ...d.data()})));
});
learningRouter.post('/learners', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  const data: Record<string, any> = {userId: uid};
  for (const key of ['fullName', 'dateOfBirth', 'gender', 'grade', 'school', 'academicLevel', 'subjects', 'goal']) {
    const required = ['fullName', 'grade'].includes(key);
    if (required || req.body[key] !== undefined) data[key] = text(req.body[key], required);
  }
  if (req.body.learningPreferences !== undefined) data.learningPreferences = validateLearningPreferences(req.body.learningPreferences);
  if (data.dateOfBirth && (!validDate(data.dateOfBirth) || data.dateOfBirth > new Date().toISOString().slice(0, 10))) throw new Error('Ngày sinh không hợp lệ.');
  const ref = req.body.id ? db.collection('learners').doc(text(req.body.id, true)) : db.collection('learners').doc();
  await db.runTransaction(async tx => {
    const existing = await tx.get(ref);
    if (req.body.id && (!existing.exists || existing.data()?.userId !== uid || existing.data()?.status === 'ARCHIVED')) throw new Error('Không tìm thấy người học.');
    tx.set(ref, {...data, updatedAt: FieldValue.serverTimestamp()}, {merge: true});
  });
  res.json({id: ref.id, ...data});
});
learningRouter.get('/learners/:id/plan', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  const learner = (await db.collection('learners').doc(String(req.params.id)).get()).data();
  if (!learner || learner.userId !== uid) throw new Error('Không tìm thấy người học.');
  res.json(learner.learningPreferences ? buildLearningPlan(validateLearningPreferences(learner.learningPreferences), learner.assessments || [], learner.grade, learner.goal) : null);
});
learningRouter.post('/learners/:id/assessments', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  const ref = db.collection('learners').doc(String(req.params.id));
  const plan = await db.runTransaction(async tx => {
    const learner = (await tx.get(ref)).data();
    if (!learner || learner.userId !== uid || learner.status === 'ARCHIVED') throw new Error('Không tìm thấy người học.');
    const preferences = validateLearningPreferences(learner.learningPreferences);
    const assessment = {...validateAssessment(req.body, preferences), recordedAt: new Date().toISOString()};
    const previous: Assessment[] = learner.assessments || [];
    // Retain up to five results per subject, including subjects from an earlier track.
    const assessments = [...previous.filter(a => a.subject !== assessment.subject), ...previous.filter(a => a.subject === assessment.subject).slice(-4), assessment];
    tx.update(ref, {assessments, updatedAt: FieldValue.serverTimestamp()});
    return buildLearningPlan(preferences, assessments, learner.grade, learner.goal);
  });
  res.json(plan);
});

learningRouter.post('/jobs', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  const body = req.body || {};
  const startDateError = validateJobStartDate(body.startDate);
  if (startDateError) throw new Error(startDateError);
  const selectedPackage = PACKAGES.find(item => item.id === body.packageId);
  if (body.packageId !== undefined && !selectedPackage) throw new Error('Gói học mong muốn không hợp lệ.');
  const scheduleError = validateSchedule(body.schedule);
  if (scheduleError) throw new Error(scheduleError);
  if (!['FIXED', 'PLUS_MINUS_30', 'PLUS_MINUS_60', 'NEGOTIABLE'].includes(body.scheduleFlexibility)) throw new Error('Mức linh hoạt không hợp lệ.');
  if (!['ONLINE', 'OFFLINE'].includes(body.learningMode)) throw new Error('Hình thức học không hợp lệ.');
  const learnerId = text(body.learnerId, true);
  const data = {
    userId: uid, learnerId, startDate: body.startDate, subject: text(body.subject, true), grade: text(body.grade, true), goal: text(body.goal),
    ...(selectedPackage && {packageId: selectedPackage.id, packageLabel: selectedPackage.label}),
    ...(body.learningMode==='OFFLINE' && body.coordinates!=null && {coordinates:point(body.coordinates)}),
    learningMode: body.learningMode, location: text(body.location, body.learningMode === 'OFFLINE'),
    sessionsPerWeek: number(body.sessionsPerWeek, 1, 21), durationMinutes: number(body.durationMinutes, 15, 480),
    budget: number(body.budget), requirements: text(body.requirements), description: text(body.description),
    schedule: body.schedule, scheduleFlexibility: body.scheduleFlexibility, status: 'OPEN', createdAt: FieldValue.serverTimestamp(),
  };
  const ref = db.collection('job_posts').doc();
  await db.runTransaction(async tx => {
    const learner = (await tx.get(db.collection('learners').doc(learnerId))).data();
    if (learner?.userId !== uid || learner.status === 'ARCHIVED') throw new Error('Vui lòng chọn người học đang hoạt động của bạn.');
    tx.create(ref, data);
  });
  res.status(201).json({id: ref.id, ...data});
});

async function tutorApplications(uid: string) {
  const result = await db.collection('applications').where('tutorId', '==', uid).get();
  return new Map(result.docs.map(doc => {
    const a = doc.data();
    return [a.jobId, {applicationStatus:a.status, recommended:a.source==='ADMIN_RECOMMENDATION'}];
  }));
}

learningRouter.get('/jobs', async (req, res) => {
  const uid = req.firebaseUser!.uid; const user = await account(uid);
  const query = user.role !== 'tutor' ? db.collection('job_posts').where('userId', '==', uid) : db.collection('job_posts').where('status', '==', 'OPEN');
  const [snapshot, applications] = await Promise.all([query.get(),user.role==='tutor' ? tutorApplications(uid) : undefined]);
  const profile = user.role==='tutor' ? (await db.collection('tutor_profiles').doc(uid).get()).data() : undefined;
  res.json(snapshot.docs.map(d => ({id: d.id, ...(user.role!=='tutor' ? d.data() : {
    ...tutorJob(d.data(),tutorStatus(user)==='APPROVED'?profile:undefined),
    ...applications?.get(d.id),
    ...matchSchedule(d.data().schedule || [], profile?.availability||[], d.data().scheduleFlexibility),
    acceptingClasses:user.acceptingClasses !== false,
  })})));
});
learningRouter.get('/jobs/:id', async (req, res) => {
  const user = await account(req.firebaseUser!.uid);
  const snapshot = await db.collection('job_posts').doc(String(req.params.id)).get();
  const data = snapshot.data();
  if (!data || (user.role !== 'tutor' && data.userId !== req.firebaseUser!.uid)) throw new Error('Không tìm thấy bài đăng.');
  const own = user.role==='tutor'
    ? (await db.collection('applications').doc(snapshot.id+'_'+req.firebaseUser!.uid).get()).data()
    : undefined;
  const application = own && own.tutorId===req.firebaseUser!.uid && own.jobId===snapshot.id
    ? {applicationStatus:own.status,recommended:own.source==='ADMIN_RECOMMENDATION',sentIntroduction:own.introduction}
    : undefined;
  // Keep the birth date, school and other private learner fields out of the job response.
  let learnerSummary: {name: string; age?: number; photo?: string} | undefined;
  if (user.role === 'tutor' && tutorStatus(user) === 'APPROVED' &&
      (data.status === 'OPEN' || application?.applicationStatus === 'ACCEPTED') &&
      typeof data.learnerId === 'string' && data.learnerId && !data.learnerId.includes('/')) {
    const learner = (await db.collection('learners').doc(data.learnerId).get()).data();
    if (learner && data.userId && learner.userId === data.userId && learner.status !== 'ARCHIVED' && typeof learner.fullName === 'string') {
      learnerSummary = {name: learner.fullName.trim()};
      const birthday = learner.interests?.birthday || learner.dateOfBirth;
      const today = vietnamToday();
      if (typeof birthday === 'string' && validDate(birthday) && birthday <= today) {
        learnerSummary.age = Number(today.slice(0,4)) - Number(birthday.slice(0,4)) - Number(today.slice(5) < birthday.slice(5));
      }
      const photo = learner.interests?.photo;
      if (typeof photo === 'string' && photo.length <= 180000 && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(photo)) {
        learnerSummary.photo = photo;
      }
    }
  }
  const details=user.role==='tutor'?tutorJob(data,tutorStatus(user)==='APPROVED'?(await db.collection('tutor_profiles').doc(req.firebaseUser!.uid).get()).data():undefined):data;
  res.json({id: snapshot.id, ...details, ...(user.role === 'tutor' && {...application,learnerSummary,acceptingClasses:user.acceptingClasses !== false})});
});
learningRouter.patch('/jobs/:id', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  const ref = db.collection('job_posts').doc(String(req.params.id));
  if (!['OPEN', 'CLOSED'].includes(req.body.status)) throw new Error('Trạng thái không hợp lệ.');
  await db.runTransaction(async tx => { const data = (await tx.get(ref)).data(); if (data?.userId !== uid || data.status === 'MATCHED') throw new Error('Không thể thay đổi bài đăng.'); if(req.body.status==='CLOSED'){
    const related=await tx.get(db.collection('learning_contracts').where('jobId','==',ref.id));
    if(related.docs.some(d=>['INVITED','WAIT_FIRST_PAYMENT'].includes(d.data().status)))throw Error('Hãy hủy đăng ký gói đang chờ trước khi đóng bài đăng.');
  }
  tx.update(ref, {status: req.body.status}); });
  res.json({ok: true});
});

learningRouter.post('/jobs/:id/applications', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'tutor');
  const jobId = String(req.params.id);
  const ref = db.collection('applications').doc(`${jobId}_${uid}`);
  const introduction = text(req.body.introduction, true);
  await db.runTransaction(async tx => {
    const [user, job, existing, profile] = await Promise.all([tx.get(db.collection('users').doc(uid)), tx.get(db.collection('job_posts').doc(jobId)), tx.get(ref), tx.get(db.collection('tutor_profiles').doc(uid))]);
    if (tutorStatus(user.data() || {}) !== 'APPROVED') throw new Error('Chỉ gia sư đã duyệt mới được ứng tuyển.');
    if (!acceptsNewClasses(user.data() || {})) throw new Error('Bạn đang tạm ngừng nhận lớp. Hãy bật nhận lớp trên Trang chủ trước khi ứng tuyển.');
    if (user.data()?.teachingProfileComplete === false && !teachingProfileReady(profile.data() || {})) throw new Error('Hãy hoàn thiện hồ sơ dạy trước khi ứng tuyển.');
    if (!job.exists || job.data()?.status !== 'OPEN') throw new Error('Bài đăng không còn nhận ứng tuyển.');
    if (existing.exists) throw new Error('Bạn đã ứng tuyển bài đăng này.');
    if (profile.data()?.availabilityStartDate && job.data()?.startDate && job.data()!.startDate < profile.data()!.availabilityStartDate)
      throw new Error('Ngày bắt đầu công việc trước ngày gia sư có thể nhận dạy.');
    tx.update(db.collection('job_posts').doc(jobId), {applicationsUpdatedAt: FieldValue.serverTimestamp()});
    tx.create(ref, {jobId, tutorId: uid, userId: job.data()!.userId, introduction, status: 'PENDING', createdAt: FieldValue.serverTimestamp()});
    activity(tx, '', {userId: job.data()!.userId, tutorId: uid}, uid, 'Có ứng viên mới cho bài đăng tìm gia sư');
  });
  res.status(201).json({id: ref.id});
});
learningRouter.get('/applications', async (req, res) => {
  const uid = req.firebaseUser!.uid; const user=await account(uid, 'tutor');
  const snapshot = await db.collection('applications').where('tutorId', '==', uid).get();
  const profile=(await db.collection('tutor_profiles').doc(uid).get()).data();
  const rows = await Promise.all(snapshot.docs.map(async d => ({
    id:d.id, ...d.data(), createdAtMs:d.data().createdAt?.toMillis?.() || 0,
    job:tutorJob((await db.collection('job_posts').doc(d.data().jobId).get()).data()||{},tutorStatus(user)==='APPROVED'?profile:undefined),
  })));
  res.json(rows.sort((a,b)=>b.createdAtMs-a.createdAtMs));
});
learningRouter.get('/jobs/:id/applications', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  const jobId = String(req.params.id);
  if ((await db.collection('job_posts').doc(jobId).get()).data()?.userId !== uid) throw new Error('Không có quyền xem ứng viên.');
  const snapshot = await db.collection('applications').where('jobId', '==', jobId).get();
  res.json(await Promise.all(snapshot.docs.map(async d => ({id: d.id, ...d.data(), tutor: await publicTutor(d.data().tutorId).catch(() => ({id: d.data().tutorId, displayName: 'Gia sư không còn hoạt động'}))}))));
});
learningRouter.patch('/applications/:id', async (req, res) => {
  const uid = req.firebaseUser!.uid; await account(uid, 'user');
  if (!['ACCEPTED', 'REJECTED'].includes(req.body.status)) throw new Error('Trạng thái không hợp lệ.');
  const ref = db.collection('applications').doc(String(req.params.id));
  await db.runTransaction(async tx => {
    const application = (await tx.get(ref)).data();
    if (!application || application.userId !== uid || application.status !== 'PENDING') throw new Error('Ứng viên không hợp lệ.');
    const job = db.collection('job_posts').doc(application.jobId);
    const jobData = (await tx.get(job)).data();
    if(jobData?.status!=='OPEN')throw Error('Bài đăng không còn mở.');
    if(req.body.status==='ACCEPTED')throw Error('Hãy đăng ký và thanh toán buổi đầu để chọn gia sư.');
    const booked=await tx.get(db.collection('learning_contracts').where('applicationId','==',ref.id));
    for(const d of booked.docs){
      const c=d.data();
      if(c.status==='INVITED')throw Error('Đã thanh toán buổi đầu và đang chờ gia sư phản hồi.');
      if(c.status==='WAIT_FIRST_PAYMENT' && (c.zaloOrderId||c.momoOrderId)){
        const order=(await tx.get(db.collection('payment_orders').doc(c.zaloOrderId||c.momoOrderId))).data();
        if(order&&order.status!=='failed')throw Error('Đang xử lý thanh toán. Vui lòng kiểm tra trước khi từ chối.');
      }
    }
    for(const d of booked.docs)if(d.data().status==='WAIT_FIRST_PAYMENT')tx.update(d.ref,{status:'VOID',voidReason:'Phụ huynh từ chối ứng tuyển'});
    tx.update(ref,{status:'REJECTED',updatedAt:FieldValue.serverTimestamp()});
    activity(tx,'',application,uid,'Đơn ứng tuyển bị từ chối');
  });
  res.json({ok:true});
});
learningRouter.get('/tutors/monthly-top', async (req, res) => {
  await account(req.firebaseUser!.uid);
  const now = new Date();
  const applications = await db.collection('applications').where('status', '==', 'ACCEPTED').get();
  const ranked = rankMonthlyTutors(applications.docs.map(d => d.data()) as Parameters<typeof rankMonthlyTutors>[0], now);
  const tutors = [];
  for (const entry of ranked) {
    const user = (await db.collection('users').doc(entry.id).get()).data();
    if (!user || !acceptsNewClasses(user)) continue;
    try { tutors.push({...await publicTutor(entry.id), monthlyClasses: entry.monthlyClasses}); }
    catch { continue; }
    if (tutors.length === 3) break;
  }
  res.json({month: vietnamMonth(now).label, tutors});
});
learningRouter.get('/tutors/:id', async (req, res) => { await account(req.firebaseUser!.uid); res.json(await publicTutor(String(req.params.id),(await db.collection('user_profiles').doc(req.firebaseUser!.uid).get()).data()?.coordinates)); });
learningRouter.get('/tutors', async (req, res) => {
  await account(req.firebaseUser!.uid);
  const users = await db.collection('users').where('role', '==', 'tutor').get();
  const origin=(await db.collection('user_profiles').doc(req.firebaseUser!.uid).get()).data()?.coordinates;
  const approved = users.docs.filter(d => acceptsNewClasses(d.data()));
  const tutors = await Promise.all(approved.map(async d => {
    try { return await publicTutor(d.id,origin); } catch { return null; }
  }));
  res.json(tutors.filter((tutor): tutor is NonNullable<typeof tutor> => tutor !== null));
});
learningRouter.get('/admin/jobs', ...requireAdmin, async (_req, res) => {
  const [jobs, applications] = await Promise.all([db.collection('job_posts').get(), db.collection('applications').get()]);
  res.json(jobs.docs.map(d => {
    const items = applications.docs.filter(a => a.data().jobId === d.id);
    return {id: d.id, ...d.data(), applicantCount: items.filter(a => a.data().source !== 'ADMIN_RECOMMENDATION').length,
      recommendationCount: items.filter(a => a.data().source === 'ADMIN_RECOMMENDATION').length};
  }));
});
learningRouter.get('/admin/jobs/:id/candidates', ...requireAdmin, async (req, res) => {
  const jobId = String(req.params.id);
  const job = (await db.collection('job_posts').doc(jobId).get()).data();
  if (!job || job.status !== 'OPEN') throw new Error('Bài đăng không còn mở.');
  const existing = await db.collection('applications').where('jobId', '==', jobId).get();
  if (existing.docs.some(d => d.data().source !== 'ADMIN_RECOMMENDATION')) throw new Error('Bài đăng đã có gia sư ứng tuyển.');
  const users = await db.collection('users').where('role', '==', 'tutor').get();
  const candidates = await Promise.all(users.docs.filter(d => acceptsNewClasses(d.data())).map(async d => {
    try {
    const tutor = await publicTutor(d.id,job.coordinates);
    if (tutor.availabilityStartDate && job.startDate && job.startDate < tutor.availabilityStartDate) return null;
    return {...tutor, alreadyRecommended: existing.docs.some(a => a.data().tutorId === d.id),
      subjectMatch: (tutor.subjects || []).includes(job.subject), gradeMatch: (tutor.grades || []).includes(job.grade),
      ...matchSchedule(job.schedule || [], tutor.availability || [], job.scheduleFlexibility)};
    } catch { return null; }
  }));
  res.json(candidates.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null));
});
learningRouter.post('/admin/jobs/:id/recommendations', ...requireAdmin, async (req, res) => {
  const ids = req.body.tutorIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some(id => typeof id !== 'string' || !id.trim() || id.includes('/')) || new Set(ids).size !== ids.length)
    throw new Error('Vui lòng chọn từ 1 đến 20 gia sư khác nhau.');
  const note = text(req.body.note ?? '');
  const jobId = String(req.params.id);
  const jobRef = db.collection('job_posts').doc(jobId);
  await db.runTransaction(async tx => {
    const job = (await tx.get(jobRef)).data();
    const existing = await tx.get(db.collection('applications').where('jobId', '==', jobId));
    const [tutors, profiles] = await Promise.all([
      Promise.all(ids.map(id => tx.get(db.collection('users').doc(id)))),
      Promise.all(ids.map(id => tx.get(db.collection('tutor_profiles').doc(id)))),
    ]);
    if (!job || job.status !== 'OPEN') throw new Error('Bài đăng không còn mở.');
    if (existing.docs.some(d => d.data().source !== 'ADMIN_RECOMMENDATION')) throw new Error('Bài đăng đã có gia sư ứng tuyển, không thể đề xuất thêm.');
    if (tutors.some(d => !acceptsNewClasses(d.data() || {}))) throw new Error('Chỉ đề xuất gia sư đã duyệt và đang nhận lớp.');
    if (tutors.some((d, index) => d.data()?.teachingProfileComplete === false && !teachingProfileReady(profiles[index].data() || {}))) throw new Error('Chỉ đề xuất gia sư đã hoàn thiện thông tin nhận lớp.');
    const fresh = ids.filter(id => !existing.docs.some(d => d.data().tutorId === id));
    if (!fresh.length) return;
    tx.update(jobRef, {applicationsUpdatedAt: FieldValue.serverTimestamp()});
    for (const tutorId of fresh) {
      tx.create(db.collection('applications').doc(`${jobId}_${tutorId}`), {
        jobId, tutorId, userId: job.userId, introduction: note, source: 'ADMIN_RECOMMENDATION',
        recommendedBy: req.firebaseUser!.uid, status: 'PENDING', createdAt: FieldValue.serverTimestamp(),
      });
      activity(tx, '', {userId: job.userId, tutorId}, req.firebaseUser!.uid, 'Trung tâm đề xuất gia sư cho bài đăng tìm gia sư');
    }
  });
  res.json({ok: true});
});
learningRouter.patch('/admin/jobs/:id', ...requireAdmin, async (req, res) => {
  if (!['OPEN', 'CLOSED'].includes(req.body.status)) throw new Error('Trạng thái không hợp lệ.');
  const ref = db.collection('job_posts').doc(String(req.params.id));
  await db.runTransaction(async tx => { const job = await tx.get(ref); if (!job.exists || job.data()?.status === 'MATCHED') throw new Error('Không thể đổi trạng thái bài đăng.'); tx.update(ref, {status: req.body.status}); });
  res.json({ok: true});
});
