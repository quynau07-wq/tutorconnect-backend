import {contactPhotos} from '../domain/contactPhotos.js';
import {matched,area} from '../domain/geo.js';
import { Router } from 'express';
import { developmentPackage } from '../domain/developmentPackage.js';
import { db } from '../config/firebase.js';
import { requireAuth } from '../middleware/auth.js';
import { account } from './profile.js';
import { contractLessons, isScheduleVisibleLesson, vietnamToday } from '../domain/lessonSchedule.js';
export const lessonScheduleRouter = Router();
lessonScheduleRouter.use(requireAuth);
lessonScheduleRouter.get('/', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid);
  const now = new Date();
  const snapshot = await db
    .collection('learning_contracts')
    .where(user.role === 'tutor' ? 'tutorId' : 'userId', '==', uid)
    .get();
  const dependent=user.usageRole==='LINKED_STUDENT';
  const docs = dependent ? [] as typeof snapshot.docs : [...snapshot.docs];
  if (user.role !== 'tutor') {
    const linked = await db.collection('learners').where('linkedStudentUid', '==', uid).get();
    for (const learner of linked.docs) {
      if (learner.data().status === 'ARCHIVED') continue;
      const contracts = await db.collection('learning_contracts').where('learnerId', '==', learner.id).get();
      docs.push(
        ...contracts.docs.filter(
          doc => doc.data().userId === learner.data().userId && doc.data().userId !== uid,
        ),
      );
    }
  }
  const preview = dependent ? null : await developmentPackage(uid, undefined, user.role === 'tutor');
  const lessons = docs
    .filter(doc => !['VOID','INVITED'].includes(doc.data().status) && !(user.role==='tutor' && doc.data().status==='WAIT_FIRST_PAYMENT'))
    .flatMap(d => {
      const data=d.data();
      const planned = req.query.planned==='1' && !dependent && [data.tutorId,data.userId].includes(uid);
      const visible=contractLessons(d.id,data,now).filter(l=>isScheduleVisibleLesson(l) ||
        (planned && ['WAIT_DECISION','WAIT_BALANCE'].includes(l.status)));
      if(user.role==='tutor'&&!matched(data))return visible.map(l=>({...l,location:l.mode==='ONLINE'?'':area(l.location)}));
      if (!dependent) return visible;
      return visible.filter(l=>l.status!=='WAIT_PAYMENT').map(lesson=>{
        const record=data.lessonRecords?.[lesson.lessonIndex];
        const attendance=record?.attendance;
        const feedback=['REPORTED','CONFIRMED'].includes(attendance?.status)
          ? attendance.review?.comment || record?.journal?.feedback : undefined;
        return {...lesson,feedback,feedbackAt:feedback ? attendance.reportedAtMs : undefined};
      });
    })
    .concat(preview ? contractLessons(preview.contract.id, preview.contract, now) : [])
    .sort(
      (a, b) =>
        `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`) || a.id.localeCompare(b.id),
    );
  const visibleIds = new Set(lessons.map(lesson => lesson.contractId));
  const photos = req.query.photos === '1' ? await contactPhotos(
    docs.filter(d => visibleIds.has(d.id)).map(d => ({id:d.id,data:d.data()})), user.role === 'tutor',
  ) : {};
  res.json({ role: user.role, today: vietnamToday(now), lessons, ...photos });
});
lessonScheduleRouter.get('/:contractId/:index', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid);
  const contractId = String(req.params.contractId);
  const preview = contractId.startsWith('dev_month_') ? await developmentPackage(uid, undefined, user.role === 'tutor') : undefined;
  const data = preview && preview.contract.id === contractId ? preview.contract :
    (await db.collection('learning_contracts').doc(contractId).get()).data();
  const index = String(req.params.index);
  const learner =
    user.role !== 'tutor' && data?.learnerId && data.userId !== uid
      ? (await db.collection('learners').doc(data.learnerId).get()).data()
      : undefined;
  const linked =
    learner?.linkedStudentUid === uid && learner?.userId === data?.userId && learner?.status !== 'ARCHIVED';
  if (
    !data ||
    ['VOID','INVITED'].includes(data.status) ||
    (!linked && data[user.role === 'tutor' ? 'tutorId' : 'userId'] !== uid) ||
    !/^(0|[1-9]\d*)$/.test(index)
  )
    return res.status(404).json({ message: 'Không tìm thấy buổi học.' });
  const lesson = contractLessons(String(req.params.contractId), data)[Number(index)];
  const planned = lesson && !linked && user.usageRole!=='LINKED_STUDENT' &&
    ['WAIT_DECISION','WAIT_BALANCE'].includes(lesson.status);
  if (!lesson || (!isScheduleVisibleLesson(lesson) && !planned && !(user.role==='tutor' && lesson.status!=='CANCELLED')))
    return res.status(404).json({ message: 'Không tìm thấy buổi học.' });
  const record=data.lessonRecords?.[lesson.lessonIndex];
  const topic = data.simulation && preview ? preview.lessons[lesson.lessonIndex] :
    linked && record ? {
      description:record.attendance?.review?.comment || record.journal?.feedback,
      homework:record.journal?.homework ? {title:lesson.subject,instructions:record.journal.homework} : undefined,
    } : undefined;
  if(user.role==='tutor'&&!matched(data))lesson.location=lesson.mode==='ONLINE'?'':area(lesson.location);
  const photos = req.query.photos === '1' && !preview
    ? await contactPhotos([{id:contractId,data}],user.role === 'tutor') : {};
  res.json({ ...photos, ...(matched(data)&&data.mode!=='ONLINE'&&{coordinates:data.coordinates?.accuracy==='ward'?undefined:data.coordinates,canNavigate:true}),changePending:!linked && record?.change?.status==='PENDING', lesson, role: user.role, topic, linked:!!linked || user.usageRole==='LINKED_STUDENT', simulation:!!preview });
});
