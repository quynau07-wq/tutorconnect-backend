export type RoadmapFile = {name: string; type: string; url: string; path?: string};
export type LearningRoadmap = {
  id: string; learnerId: string; tutorId: string; contractId: string; packageId?: string;
  subject: string; targetGoal: string; status: 'DRAFT' | 'PENDING_APPROVAL' | 'ACTIVE' | 'COMPLETED';
  revisionNote?: string; version?: number;
};
export type RoadmapLesson = {
  id: string; roadmapId: string; title: string; description: string; orderIndex: number;
  estimatedSessions: number; status: 'UPCOMING' | 'IN_PROGRESS' | 'COMPLETED';
};
export type Homework = {
  lessonId: string; title: string; instructions: string; attachments: RoadmapFile[]; dueDate: string;
};
export type HomeworkSubmission = {
  lessonId: string; submittedBy?: string; submissionFiles: RoadmapFile[]; note: string;
  submittedAt?: string; status: 'NOT_SUBMITTED' | 'SUBMITTED' | 'GRADED';
  score?: number; maxScore?: number; tutorFeedback?: string; gradedAt?: string;
};
export type LessonView = RoadmapLesson & {scheduledSlot?:{date:string;startTime:string;endTime:string};homework?: Homework; submission?: HomeworkSubmission};
export type Connection = {contractId: string; subject: string; tutorName: string};
export type RoadmapSummary = LearningRoadmap & Connection & {
  curriculum: string; completedLessons: number; totalLessons: number; progress: number;
  canApprove: boolean; canSubmit: boolean;
};
export type RoadmapDetail = RoadmapSummary & {lessons: LessonView[]};
export type EnrollmentSummary = {contractId:string; subject:string; status:string; canPay:boolean; goalId?:string; combinationCode?:string; targetScore?:number; draft:boolean};
export type RoadmapList = {enrollments?:EnrollmentSummary[]; roadmaps: RoadmapSummary[]; waiting: Connection[]};

export function progressOf(lessons: Pick<RoadmapLesson, 'status'>[]) {
  const completedLessons = lessons.filter(l => l.status === 'COMPLETED').length;
  const totalLessons = lessons.length;
  return {completedLessons, totalLessons, progress: totalLessons ? Math.round(100 * completedLessons / totalLessons) : 0};
}

export function roadmapPermissions(uid: string, learner: Record<string, any>, usageRole?: string) {
  const owner = learner.userId === uid;
  const linked = learner.linkedStudentUid === uid && !owner;
  if (learner.status === 'ARCHIVED' || (!owner && !linked)) throw new Error('Bạn không có quyền xem lộ trình này.');
  return {
    canApprove: owner && usageRole !== 'LINKED_STUDENT',
    canSubmit: linked || (owner && usageRole !== 'PARENT' && learner.relationship !== 'CHILD'),
  };
}

export function decision(status: string, canApprove: boolean, revise: boolean, note: unknown) {
  if (!canApprove) throw new Error('Chỉ phụ huynh hoặc người tự học mới có thể xác nhận lộ trình.');
  if (status !== 'PENDING_APPROVAL') throw new Error('Lộ trình không còn chờ xác nhận. Vui lòng tải lại.');
  const text = typeof note === 'string' ? note.trim() : '';
  if (revise && !text) throw new Error('Vui lòng nhập nội dung cần điều chỉnh.');
  if (text.length > 1000) throw new Error('Ghi chú tối đa 1.000 ký tự.');
  return {status: revise ? 'DRAFT' : 'ACTIVE', revisionNote: revise ? text : ''};
}
