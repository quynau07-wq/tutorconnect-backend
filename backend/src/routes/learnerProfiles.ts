import {randomBytes} from 'node:crypto';
import {Router} from 'express';
import {loginEmail, normalizeLogin, studentAccountError} from '../domain/studentLogin.js';
import {FieldValue, type Transaction, type QueryDocumentSnapshot} from 'firebase-admin/firestore';
import {adminAuth, db} from '../config/firebase.js';
import {account} from './profile.js';
import {removalAction} from '../domain/learnerLifecycle.js';

export const learnerProfiles = Router();
const learners = () => db.collection('learners');
const stamp = () => FieldValue.serverTimestamp();
const clean = (v: unknown) => typeof v === 'string' ? v.trim().slice(0, 10000) : '';
function validId(v: unknown) {
  if (typeof v !== 'string' || !/^[\w-]{1,150}$/.test(v)) throw new Error('Mã hồ sơ không hợp lệ.');
  return v;
}
async function accessible(tx: Transaction, uid: string) {
  const [owned, linked] = await Promise.all(['userId', 'linkedStudentUid'].map(field =>
    tx.get(learners().where(field, '==', uid))));
  return [...owned.docs, ...linked.docs.filter(d => d.data().userId !== uid)];
}
const active = (d: QueryDocumentSnapshot) => d.data().status !== 'ARCHIVED';
function present(id: string, d: Record<string, any>, uid: string) {
  return {
    id, userId: d.userId, fullName: d.fullName, grade: d.grade, school: d.school,
    goal: d.goal, relationship: d.relationship, curriculum: d.curriculum, schoolYear: d.schoolYear,
    isMinor: d.isMinor, status: d.status || 'ACTIVE', linkedStudentUid: d.linkedStudentUid,
    linkCode: d.userId === uid ? d.linkCode : undefined, hasHistory: !!d.hasHistory,
    clientId: d.clientId, interests: d.interests,
  };
}
function interests(input: any) {
  if (!Array.isArray(input?.subjects) || input.subjects.length > 24 ||
      input.subjects.some((v: unknown) => typeof v !== 'string' || !v.trim() || v.length > 70)) {
    throw new Error('Vui lòng chọn môn học hợp lệ.');
  }
  const subjects = [...new Set<string>(input.subjects.map(clean))];
  if (!subjects.length) throw new Error('Vui lòng chọn ít nhất một môn học.');
  return {subjects, ...basicFields(input), level: clean(input.level).slice(0,80),
    format: clean(input.format).slice(0,60), difficulty: clean(input.difficulty).slice(0,500),
    notes: clean(input.notes).slice(0,500), group: clean(input.group).slice(0,70)};
}
function basicFields(input: any) {
  const photo = input.photo || '';
  if (typeof photo !== 'string' || photo.length > 180000 || (photo && !/^data:image\/(jpeg|png);base64,[a-zA-Z0-9+/]+=*$/.test(photo)))
    throw new Error('Vui lòng chọn ảnh đại diện nhỏ hơn.');
  const birthday = clean(input.birthday);
  if (birthday && (!/^\d{4}-\d{2}-\d{2}$/.test(birthday) || !Number.isFinite(Date.parse(birthday)) ||
      new Date(birthday).toISOString().slice(0,10) !== birthday || Date.parse(birthday)>Date.now()))
    throw new Error('Vui lòng kiểm tra ngày sinh.');
  return {photo, birthday, gender: clean(input.gender).slice(0,30)};
}
function complete(tx: Transaction, uid: string, role: string) {
  tx.update(db.collection('users').doc(uid), {parentSetup: false, onboardingCompleted: true, usageRole: role, updatedAt: stamp()});
}

learnerProfiles.get('/context', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid, 'user');
  const result = await db.runTransaction(async tx => {
    const docs = await accessible(tx, uid);
    const current = docs.filter(active).map(d => d.data());
    const owned = current.filter(d => d.userId === uid);
    const usageRole = user.usageRole || (owned.some(d => d.relationship === 'CHILD') || owned.length > 1
      ? 'PARENT' : owned.length ? 'SELF_LEARNER' : current.length ? 'LINKED_STUDENT' : undefined);
    if ((usageRole !== 'LINKED_STUDENT' || current.some(d=>d.linkedStudentUid===uid)) && !user.parentSetup && usageRole && (!user.onboardingCompleted || !user.usageRole)) complete(tx, uid, usageRole);
    const guardian = usageRole === 'PARENT' ? {guardianName: user.displayName || '', guardianPhone: user.phoneNumber || '', guardianEmail: user.email || ''} : undefined;
    return {usageRole, guardian, profiles: docs.filter(d => usageRole !== "LINKED_STUDENT" || d.data().linkedStudentUid === uid).map(d => present(d.id, d.data(), uid))};
  });
  res.json({...result, ...(user.parentSetup && {parentSetup:true}), completed: !user.parentSetup && ( !!user.onboardingCompleted || result.profiles.some(p => p.status === 'ACTIVE'))});
});

learnerProfiles.post('/finish-parent', async (req,res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  const ref = learners().doc(validId(req.body?.id));
  await db.runTransaction(async tx => {
    const user = (await tx.get(db.collection('users').doc(uid))).data();
    const child = (await tx.get(ref)).data();
    if (!child || child.status === 'ARCHIVED' || child.userId !== uid || child.relationship !== 'CHILD' ||
        user?.usageRole !== 'PARENT') throw new Error('Vui lòng chọn hồ sơ của con đang hoạt động.');
    complete(tx, uid, 'PARENT');
  });
  res.json({ok:true});
});

// The unified mobile form shares the learners collection with the original parent form.
learnerProfiles.post('/profile', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid, 'user');
  const b = req.body || {};
  if (b.onboarding && !['SELF_LEARNER', 'PARENT'].includes(b.onboarding)) {
    throw new Error('Vui lòng chọn vai trò sử dụng hợp lệ.');
  }
  const self = b.onboarding === 'SELF_LEARNER';
  const fullName = clean(self ? user.displayName : b.fullName);
  const grade = clean(b.grade);
  if (!fullName || (!self && !grade && (b.onboarding || b.importLegacy !== true))) throw new Error('Vui lòng nhập họ tên và chọn khối lớp.');
  const clientId = validId(b.clientId);
  const result = await db.runTransaction(async tx => {
    const docs = await accessible(tx, uid);
    if (user.usageRole === 'LINKED_STUDENT' || docs.some(d=>active(d) && d.data().userId !== uid))
      throw new Error('Chỉ phụ huynh được thay đổi hồ sơ học tập.');
    const old = b.id ? docs.find(d => d.id === validId(b.id)) :
      docs.find(d => d.data().userId === uid && d.data().clientId === clientId);
    if ((b.id && !old) || (old && !active(old))) throw new Error('Không tìm thấy hồ sơ đang hoạt động.');
    if (b.onboarding && docs.some(active)) throw new Error('Tài khoản đã có hồ sơ. Vui lòng tải lại.');
    if (old && !b.id) return present(old.id, old.data(), uid);
    const ref = old?.ref || learners().doc();
    const previous = old?.data();
    const owner = previous?.userId || uid;
    const childSetup = b.parentSetup === true && !user.onboardingCompleted;
    if (childSetup && (owner !== uid || b.relationship !== 'CHILD' || (docs.some(active) && !user.parentSetup)))
      throw new Error('Vui lòng tải lại danh sách học sinh.');
    if (childSetup && !b.interests) throw new Error('Vui lòng chọn môn học.');
    const data = {
      ...(owner === uid && b.interests !== undefined && {interests: interests(b.interests)}),
      userId: owner, clientId: previous?.clientId || clientId, fullName, grade,
      school: clean(b.school), goal: clean(b.goal), curriculum: clean(b.curriculum),
      schoolYear: clean(b.schoolYear), isMinor: b.isMinor !== false,
      relationship: previous?.relationship || (!self && (b.onboarding === 'PARENT' || b.relationship === 'CHILD') ? 'CHILD' : 'SELF'),
      status: 'ACTIVE', updatedAt: stamp(),
      ...(b.hasHistory === true && {hasHistory: true}),
      ...(!old && {createdAt: stamp()}),
    };
    tx.set(ref, data, {merge: true});
    if (childSetup) tx.update(db.collection('users').doc(uid), {parentSetup:true, usageRole:'PARENT', onboardingCompleted:false, updatedAt:stamp()});
    else if (!user.onboardingCompleted && !docs.some(active)) complete(tx, uid, data.relationship === 'CHILD' ? 'PARENT' : 'SELF_LEARNER');
    return {...present(ref.id, {...previous, ...data}, uid),
      ...(owner === uid && data.relationship === 'CHILD' && {guardian: {guardianName:user.displayName || '',guardianPhone:user.phoneNumber || '',guardianEmail:user.email || ''}})};
  });
  res.json(result);
});

function requireUnlinkedChild(parent: FirebaseFirestore.DocumentData | undefined,
  child: FirebaseFirestore.DocumentData | undefined, uid: string) {
  if (!parent || parent.disabled || parent.accountStatus === 'locked' ||
      !['user', 'parent', 'student'].includes(parent.role) ||
      (parent.usageRole && parent.usageRole !== 'PARENT') ||
      !child || child.userId !== uid || child.relationship !== 'CHILD' || child.status === 'ARCHIVED')
    throw new Error('Bạn chỉ có thể tạo tài khoản cho con đang thuộc hồ sơ của mình.');
  if (child.linkedStudentUid) throw new Error('Hồ sơ này đã liên kết với tài khoản học sinh.');
  return child;
}

learnerProfiles.post('/:id/student-account', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const ref = learners().doc(validId(req.params.id));
  const parentRef = db.collection('users').doc(uid);
  const username = typeof req.body?.username === 'string' ? normalizeLogin(req.body.username) : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const issue = studentAccountError(username, password);
  if (issue) throw new Error(issue);
  const parent = await account(uid, 'user');
  const child = requireUnlinkedChild(parent, (await ref.get()).data(), uid);
  // Keep the credential unusable until both Firestore documents are committed.
  const student = await adminAuth.createUser({
    displayName: child.fullName, email: loginEmail(username), password, disabled: true,
  }).catch(err => {
    if (err.code === 'auth/email-already-exists') throw new Error('Tên đăng nhập đã được sử dụng. Vui lòng chọn tên khác.');
    if (err.code === 'auth/invalid-password') throw new Error('Mật khẩu chưa hợp lệ. Vui lòng chọn mật khẩu khác.');
    throw new Error('Không thể tạo tài khoản học sinh lúc này. Vui lòng thử lại.');
  });
  const userRef = db.collection('users').doc(student.uid);
  let oldCode: string | undefined;
  try {
    oldCode = await db.runTransaction(async tx => {
      const current = requireUnlinkedChild((await tx.get(parentRef)).data(), (await tx.get(ref)).data(), uid);
      const previousCode = current.linkCode as string | undefined;
      tx.create(userRef, {
        uid: student.uid, displayName: current.fullName, username, email: '', phoneNumber: '',
        role: 'student', usageRole: 'LINKED_STUDENT', accountStatus: 'active',
        onboardingCompleted: true, parentSetup: false, createdByParentUid: uid,
        createdAt: stamp(), updatedAt: stamp(),
      });
      tx.update(ref, {linkedStudentUid: student.uid, studentUsername: username, linkCode: FieldValue.delete(), updatedAt: stamp()});
      return previousCode;
    });
  } catch (err) {
    await adminAuth.deleteUser(student.uid).catch(() => console.error('Không thể dọn tài khoản học sinh bị vô hiệu hóa', student.uid));
    throw err;
  }
  try {
    await adminAuth.updateUser(student.uid, {disabled: false});
  } catch {
    // If activation succeeded but its response was lost, keep the working link.
    const check = await adminAuth.getUser(student.uid);
    if (check.disabled) {
      await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.linkedStudentUid === student.uid) {
          tx.update(ref, {linkedStudentUid: FieldValue.delete(), studentUsername: FieldValue.delete(),
            linkCode: oldCode || FieldValue.delete(), updatedAt: stamp()});
        }
        tx.delete(userRef);
      });
      await adminAuth.deleteUser(student.uid);
      throw new Error('Không thể kích hoạt tài khoản học sinh. Vui lòng thử lại.');
    }
  }
  res.status(201).json({username, linkedStudentUid: student.uid});
});

learnerProfiles.post('/:id/basic', async (req,res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid,'user');
  const ref = learners().doc(validId(req.params.id));
  const body = req.body || {};
  if (Object.keys(body).some(k => !['photo','birthday','gender'].includes(k)) ||
      !['Nam','Nữ','Khác','Không cung cấp',''].includes(body.gender) ||
      typeof body.photo !== 'string' || typeof body.birthday !== 'string')
    throw new Error('Chỉ được sửa ảnh, ngày sinh và giới tính.');
  const {photo, birthday, gender} = basicFields(body);
  await db.runTransaction(async tx => {
    const child = (await tx.get(ref)).data();
    if (child?.linkedStudentUid !== uid || child.status === 'ARCHIVED') throw new Error('Liên kết không còn hiệu lực.');
    tx.update(ref, {'interests.photo':photo,'interests.birthday':birthday,'interests.gender':gender,updatedAt:stamp()});
  });
  res.json({ok:true});
});

learnerProfiles.post('/:id/manage-link', async (req,res) => {
  const uid = req.firebaseUser!.uid;
  const parent = await account(uid,'user');
  const ref = learners().doc(validId(req.params.id));
  const {action, studentId, password, code} = req.body || {};
  await db.runTransaction(async tx => {
    const child = (await tx.get(ref)).data();
    if (!child || child.userId !== uid || child.status === 'ARCHIVED' || parent.usageRole === 'LINKED_STUDENT')
      throw new Error('Bạn không có quyền quản lý liên kết này.');
    if (action === 'cancel' || action === 'renew') {
      if (child.linkedStudentUid || !code || code !== child.linkCode) throw new Error('Mã đã thay đổi. Vui lòng tải lại.');
      tx.update(ref,{linkCode:action === 'cancel' ? FieldValue.delete() : 'TC-' + randomBytes(8).toString('hex').toUpperCase(),updatedAt:stamp()});
      return;
    }
    if (!studentId || studentId !== child.linkedStudentUid) throw new Error('Liên kết đã thay đổi. Vui lòng tải lại.');
    const studentRef = db.collection('users').doc(studentId);
    const student = (await tx.get(studentRef)).data();
    if (!student) throw new Error('Không tìm thấy tài khoản học sinh.');
    if (action === 'reset') {
      if (!child.studentUsername || student.username !== child.studentUsername || student.createdByParentUid !== uid ||
          student.role !== 'student' || student.usageRole !== 'LINKED_STUDENT')
        throw new Error('Chỉ được đặt lại mật khẩu tài khoản do bạn tạo.');
      const issue = studentAccountError(student.username,typeof password==='string'?password:'');
      if (issue) throw new Error(issue);
      return;
    }
    if (action !== 'unlink') throw new Error('Thao tác không hợp lệ.');
    tx.update(ref,{linkedStudentUid:FieldValue.delete(),studentUsername:FieldValue.delete(),linkCode:FieldValue.delete(),updatedAt:stamp()});
    tx.update(studentRef,{linkVersion:randomBytes(8).toString('hex'),usageRole:student.createdByParentUid?'LINKED_STUDENT':FieldValue.delete(),onboardingCompleted:false,updatedAt:stamp()});
  });
  if (action === 'reset') {
    await adminAuth.updateUser(studentId,{password});
    await adminAuth.revokeRefreshTokens(studentId);
  }
  res.json({ok:true});
});

learnerProfiles.post('/:id/code', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  const ref = learners().doc(validId(req.params.id));
  const code = await db.runTransaction(async tx => {
    const data = (await tx.get(ref)).data();
    if (!data || data.userId !== uid || data.status === 'ARCHIVED') throw new Error('Bạn không thể tạo mã cho hồ sơ này.');
    if (data.relationship !== 'CHILD') throw new Error('Chỉ tạo mã cho hồ sơ của con.');
    if (data.linkedStudentUid) throw new Error('Hồ sơ đã liên kết với tài khoản học sinh.');
    if (data.linkCode) return data.linkCode;
    const value = 'TC-' + randomBytes(8).toString('hex').toUpperCase();
    tx.update(ref, {linkCode: value});
    return value;
  });
  res.json({code});
});

learnerProfiles.post('/link', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  const user = await account(uid, 'user');
  const code = clean(req.body?.code).toUpperCase();
  if (!code) throw new Error('Vui lòng nhập mã liên kết.');
  const result = await db.runTransaction(async tx => {
    const profiles = await accessible(tx,uid);
    if (user.usageRole === 'PARENT' || profiles.some(d=>active(d) && (d.data().userId !== uid || d.data().relationship === 'CHILD')))
      throw new Error('Tài khoản đã liên kết hoặc đang quản lý học sinh.');
    const matches = await tx.get(learners().where('linkCode', '==', code));
    const doc = matches.docs[0];
    if (matches.docs.length !== 1 || !active(doc) || doc.data().userId === uid || doc.data().linkedStudentUid) {
      throw new Error('Mã liên kết không hợp lệ hoặc đã được sử dụng.');
    }
    if (user.createdByParentUid && doc.data().userId !== user.createdByParentUid) throw new Error('Vui lòng nhập mã của phụ huynh đã tạo tài khoản.');
    tx.update(doc.ref, {linkedStudentUid: uid, ...(user.createdByParentUid && {studentUsername:user.username}), linkCode: FieldValue.delete(), updatedAt: stamp()});
    if (user.usageRole !== 'PARENT') complete(tx, uid, 'LINKED_STUDENT');
    return present(doc.id, {...doc.data(), linkedStudentUid: uid}, uid);
  });
  res.json(result);
});

learnerProfiles.post('/:id/history', async (req, res) => {
  const uid = req.firebaseUser!.uid;
  await account(uid, 'user');
  const ref = learners().doc(validId(req.params.id));
  await db.runTransaction(async tx => {
    const d = (await tx.get(ref)).data();
    if (!d || (d.userId !== uid && d.linkedStudentUid !== uid) || d.status === 'ARCHIVED') throw new Error('Không tìm thấy hồ sơ đang hoạt động.');
    tx.update(ref, {hasHistory: true});
  });
  res.json({ok: true});
});

async function review(uid: string, id: string, history: boolean, confirm?: string) {
  await account(uid, 'user');
  return db.runTransaction(async tx => {
    const docs = (await accessible(tx, uid)).filter(active);
    const target = docs.find(d => d.id === id && d.data().userId === uid);
    if (!target) throw new Error('Chỉ chủ hồ sơ đang hoạt động mới có thể xoá hoặc lưu trữ.');
    const data = target.data();
    const contracts = await tx.get(db.collection('learning_contracts').where('learnerId', '==', id));
    const jobs = await tx.get(db.collection('job_posts').where('learnerId', '==', id));
    const action = removalAction(docs.length, contracts.docs.map(d => d.data()),
      !!(history || data.hasHistory || data.assessments?.length || data.linkedStudentUid || jobs.docs.length));
    if (data.linkedStudentUid && data.linkedStudentUid !== uid &&
        (await accessible(tx, data.linkedStudentUid)).filter(active).length <= 1) {
      throw new Error('Đây là hồ sơ duy nhất của tài khoản học sinh đã liên kết. Hãy bổ sung hồ sơ cho tài khoản đó trước.');
    }
    if (confirm !== undefined) {
      if (confirm !== action) throw new Error('Thông tin hồ sơ đã thay đổi. Vui lòng kiểm tra và xác nhận lại.');
      if (action === 'ARCHIVE') tx.update(target.ref, {status: 'ARCHIVED', archivedAt: stamp(), linkCode: FieldValue.delete()});
      else tx.delete(target.ref);
    }
    return {action};
  });
}
learnerProfiles.post('/:id/removal-review', async (req, res) => {
  res.json(await review(req.firebaseUser!.uid, validId(req.params.id), req.body?.history === true));
});
learnerProfiles.delete('/:id', async (req, res) => {
  res.json(await review(req.firebaseUser!.uid, validId(req.params.id), req.body?.history === true, clean(req.body?.confirm)));
});
