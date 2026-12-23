import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { tutorStatus } from '../routes/profile.js';
import { checkBooking, overlaps } from './bookingLocks.js';
import { packageQuote } from './packages.js';
import { minutes, matchSchedule, type ScheduleSlot } from './schedule.js';

const key = (value: string) => createHash('sha256').update(value).digest('hex');
const clean = (v: unknown) =>
  typeof v === 'string' && v.trim() && v.length <= 150 && !v.includes('/');
import {point,type Point} from './geo.js';
type Choice = {
  coordinates?:Point|null;
  subject: string;
  tutorId: string;
  schedule: ScheduleSlot[];
  mode: string;
  location?: string;
  targetScore?: number;
  expectedTotal?: number;
};

export async function enroll(uid: string, body: Record<string, any>) {
  if (
    ![body.learnerId, body.requestId, body.packageId, body.startDate].every(
      clean,
    )
  ) {
    throw new Error('Thiếu thông tin đăng ký gói học.');
  }
  const choices: Choice[] =
    body.items === undefined ? [body as Choice] : body.items;
  if (
    !Array.isArray(choices) ||
    !choices.length ||
    choices.length > 20 ||
    choices.some(
      c =>
        !clean(c?.tutorId) ||
        !clean(c?.subject) ||
        !Array.isArray(c.schedule) ||
        !c.schedule.length,
    )
  ) {
    throw new Error('Mỗi môn cần có gia sư và ít nhất 1 buổi mỗi tuần.');
  }
  if (new Set(choices.map(c => c.subject)).size !== choices.length)
    throw new Error('Mỗi môn chỉ được đăng ký một lần trong gói.');
  if (choices.length > 1 && body.packageId === 'SINGLE')
    throw new Error('Vui lòng chọn gói theo tháng khi đăng ký nhiều môn.');
  const id = key(uid + ':' + body.requestId);
  const group = db.collection('enrollment_groups').doc(id);
  const refs = choices.map((_, i) =>
    db.collection('learning_contracts').doc(i ? key(id + ':' + i) : id),
  );
  const fingerprint = key(JSON.stringify(body));
  return db.runTransaction(async tx => {
    const actor = (await tx.get(db.collection('users').doc(uid))).data();
    if (!actor || actor.usageRole === 'LINKED_STUDENT')
      throw new Error('Phụ huynh quản lý việc đăng ký gói học cho con.');
    const previous = (await tx.get(group)).data();
    if (previous) {
      if (previous.userId !== uid || previous.fingerprint !== fingerprint)
        throw new Error(
          'Thông tin đăng ký đã thay đổi. Vui lòng tạo yêu cầu mới.',
        );
      return { id, groupId: id, contractIds: previous.contractIds };
    }
    const learner = (
      await tx.get(db.collection('learners').doc(body.learnerId))
    ).data();
    if (!learner || learner.status === 'ARCHIVED' || learner.userId !== uid) {
      throw new Error('Người học không hợp lệ.');
    }
    const userId = learner.userId;
    const booked = await tx.get(
      db
        .collection('learning_contracts')
        .where('learnerId', '==', body.learnerId),
    );
    if (booked.docs.some(d => d.id === id)) return { id, contractIds: [id] };
    let applied = false;
    let jobPoint:Point|null=null;
    let jobId = '';
    if (body.applicationId != null) {
      if (!clean(body.applicationId) || choices.length !== 1)
        throw Error('Đơn ứng tuyển không hợp lệ.');
      const a = (
        await tx.get(db.collection('applications').doc(body.applicationId))
      ).data();
      if (
        !a ||
        a.userId !== uid ||
        a.status !== 'PENDING' ||
        a.tutorId !== choices[0].tutorId
      )
        throw Error('Gia sư không còn ứng tuyển.');
      jobId = a.jobId;
      const j = (await tx.get(db.collection('job_posts').doc(jobId))).data();
      const c = choices[0];
      if (
        !j ||
        j.status !== 'OPEN' ||
        j.userId !== uid ||
        j.learnerId !== body.learnerId ||
        j.subject !== c.subject
      )
        throw Error('Hồ sơ hoặc môn không khớp bài đăng.');
      if(c.mode==='LEARNER_HOME'&&c.location===j.location)jobPoint=point(j.coordinates);
      applied =
        a.source !== 'ADMIN_RECOMMENDATION' &&
        (!j.packageId || j.packageId === body.packageId) &&
        j.startDate === body.startDate &&
        (j.learningMode === 'ONLINE'
          ? c.mode === 'ONLINE'
          : c.mode === 'LEARNER_HOME' && c.location === j.location) &&
        j.schedule?.length === c.schedule.length &&
        c.schedule.every(slot =>
          j.schedule.some(
            (x: ScheduleSlot) =>
              x.dayOfWeek === slot.dayOfWeek &&
              x.startTime === slot.startTime &&
              x.endTime === slot.endTime,
          ),
        );
    }
    let expires = Date.now() + 1800000;
    const releases: (() => void)[] = [];
    const lessonsInGroup: ReturnType<typeof packageQuote>['lessons'] = [];
    const contracts = [];
    const goalId = clean(body.goalId)
      ? key(body.learnerId + ':' + body.goalId)
      : null;
    const goalRef = goalId ? db.collection('learning_goals').doc(goalId) : null;
    const savedGoals = goalRef
      ? (await tx.get(goalRef)).data()?.subjectGoals || []
      : [];
    const combinationCode =
      typeof body.combinationCode === 'string' &&
      /^[A-Z]\d{2}$/.test(body.combinationCode)
        ? body.combinationCode
        : null;
    for (const [i, c] of choices.entries()) {
      if (
        booked.docs.some(
          d =>
            d.data().subject === c.subject &&
            !['CANCELLED', 'VOID', 'COMPLETED'].includes(d.data().status),
        )
      ) {
        throw new Error(
          'Môn ' + c.subject + ' đã có gói đang học hoặc đang chờ thanh toán.',
        );
      }
      const [userDoc, profileDoc] = await Promise.all([
        tx.get(db.collection('users').doc(c.tutorId)),
        tx.get(db.collection('tutor_profiles').doc(c.tutorId)),
      ]);
      const user = userDoc.data();
      const profile = profileDoc.data();
      if (
        !user ||
        user.disabled ||
        user.accountStatus === 'locked' ||
        user.role !== 'tutor' ||
        tutorStatus(user) !== 'APPROVED' ||
        !profile
      )
        throw new Error('Gia sư chưa được duyệt hoặc không hoạt động.');
      if (user.acceptingClasses === false)
        throw new Error(
          'Gia sư đang tạm ngừng nhận lớp mới. Vui lòng chọn gia sư khác.',
        );
      if (
        profile.availabilityStartDate &&
        body.startDate < profile.availabilityStartDate
      )
        throw new Error('Gia sư chưa nhận dạy vào ngày đã chọn.');
      if (
        !profile.subjects?.includes(c.subject) ||
        !profile.grades?.includes(learner.grade)
      )
        throw new Error('Gia sư không dạy môn hoặc trình độ của người học.');
      if (
        !['ONLINE', 'LEARNER_HOME', 'TUTOR_HOME'].includes(c.mode) ||
        !profile.teachingModes?.includes(c.mode)
      )
        throw new Error('Hình thức học không hợp lệ.');
      const location = typeof c.location === 'string' ? c.location.trim() : '';
      if (location.length > 1000 || (c.mode !== 'ONLINE' && !location))
        throw new Error('Vui lòng nhập địa điểm học.');
      if (
        body.items &&
        c.schedule.some(
          slot =>
            !slot ||
            typeof slot.startTime !== 'string' ||
            typeof slot.endTime !== 'string' ||
            ![60, 90, 120].includes(
              minutes(slot.endTime) - minutes(slot.startTime),
            ),
        )
      )
        throw new Error('Mỗi buổi cần kéo dài 60, 90 hoặc 120 phút.');
      const quote = packageQuote(
        body.packageId,
        c.schedule,
        c.mode === 'ONLINE' ? profile.onlinePrice : profile.offlinePrice,
        profile.priceUnit,
        body.startDate,
      );
      if (c.expectedTotal !== undefined && c.expectedTotal !== quote.total)
        throw new Error('Học phí đã thay đổi. Vui lòng tải lại và kiểm tra.');
      if (
        matchSchedule(c.schedule, profile.availability || []).fullSlots !==
        c.schedule.length
      )
        throw new Error('Lịch học phải nằm trong lịch rảnh của gia sư.');
      if (
        Date.parse(
          quote.lessons[0].date +
            'T' +
            quote.lessons[0].startTime +
            ':00+07:00',
        ) <= Date.now()
      )
        throw new Error('Buổi đầu phải ở thời điểm tương lai.');
      if (
        quote.lessons.some(l =>
          lessonsInGroup.some(other => overlaps(l, other)),
        )
      )
        throw new Error('Trùng lịch giữa các môn đã chọn.');
      lessonsInGroup.push(...quote.lessons);
      releases.push(
        await checkBooking(
          tx,
          {
            userId,
            learnerId: body.learnerId,
            tutorId: c.tutorId,
            lessons: quote.lessons,
          },
          refs[i].id,
        ),
      );
      const targetScore =
        typeof c.targetScore === 'number' &&
        c.targetScore >= 0 &&
        c.targetScore <= 10
          ? c.targetScore
          : null;
      contracts.push({
        ...quote,
        userId,
        groupId: id,
        goalId,
        targetScore,
        combinationCode,
        requestedBy: uid,
        learnerId: body.learnerId,
        learnerName: learner.fullName,
        tutorId: c.tutorId,
        tutorName: user.displayName || '',
        subject: c.subject,
        mode: c.mode,
        location,
        ...(c.mode!=='ONLINE' && {coordinates:c.coordinates===undefined?jobPoint:point(c.coordinates)}),
        schedule: c.schedule,
        status: 'WAIT_FIRST_PAYMENT',
        grade: learner.grade || '',
        tutorConsent: applied ? 'ACCEPTED' : 'PENDING',
        ...(jobId && { applicationId: body.applicationId, jobId }),
        recipient: 'CENTER',
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    const contractIds = refs.map(r => r.id);
    releases.forEach(write => write());
    expires = Math.min(
      expires,
      ...contracts.map(c =>
        Date.parse(
          c.lessons[0].date + 'T' + c.lessons[0].startTime + ':00+07:00',
        ),
      ),
    );
    contracts.forEach((c, i) => {
      tx.create(refs[i], { ...c, reservationExpiresAtMs: expires });
    });
    tx.create(group, {
      userId,
      requestedBy: uid,
      learnerId: body.learnerId,
      contractIds,
      goalId,
      combinationCode,
      fingerprint,
      createdAt: FieldValue.serverTimestamp(),
    });
    if (goalRef)
      tx.set(
        goalRef,
        {
          learnerId: body.learnerId,
          userId,
          clientId: body.goalId,
          combinationCode,
          subjectGoals: [
            ...savedGoals.filter(
              (g: { subject: string }) =>
                !choices.some(c => c.subject === g.subject),
            ),
            ...contracts.map(c => ({
              subject: c.subject,
              targetScore: c.targetScore,
            })),
          ],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    return { id, groupId: id, contractIds };
  });
}
