import {db} from '../config/firebase.js';
import {matched} from './geo.js';

type Row = {id: string; data: FirebaseFirestore.DocumentData};

// Only pass contracts already authorized by the calling route. Send each image once.
export async function contactPhotos(rows: Row[], tutor: boolean) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const c = row.data;
    const id = tutor ? c.learnerId : c.tutorId;
    if (typeof id !== 'string' || !id || id.includes('/')) continue;
    if (tutor && (!c.userId || (!matched(c) && c.status !== 'CANCELLED'))) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  // A closed row can reuse an authorized class photo, but cannot grant access on its own.
  if (tutor) {
    for (const [id, group] of groups) {
      if (!group.some(row => matched(row.data))) groups.delete(id);
    }
  }
  if (!groups.size) return {};
  const collection = db.collection(tutor ? 'learners' : 'users');
  const fieldMask = tutor ? ['userId','status','interests.photo'] : ['role','photoURL','avatarBase64','avatarUrl'];
  const photos: {ids: string[]; uri: string}[] = [];
  try {
    const docs = await db.getAll(...Array.from(groups.keys(), id => collection.doc(id)), {fieldMask});
    for (const doc of docs) {
      const p = doc.data();
      if (!p || (tutor ? p.status === 'ARCHIVED' : p.role !== 'tutor')) continue;
      const uri = tutor ? p.interests?.photo : p.photoURL || p.avatarBase64 || p.avatarUrl;
      if (typeof uri !== 'string' || !uri || uri.length > 800000) continue;
      if (tutor && !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(uri)) continue;
      const ids = groups.get(doc.id)!.filter(r => !tutor || r.data.userId === p.userId).map(r => r.id);
      if (ids.length && (!tutor || groups.get(doc.id)!.some(r => r.data.userId === p.userId && matched(r.data)))) {
        photos.push({ids, uri});
      }
    }
  } catch {
    console.warn('Không tải được ảnh đại diện cho lớp học.');
  }
  return {contactPhotos: photos};
}
