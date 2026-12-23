import type {RoadmapSummary, LessonView} from './roadmap.js';
type Preview = {
  previewKey?: string;
  contract: FirebaseFirestore.DocumentData;
  roadmap: RoadmapSummary;
  lessons: LessonView[];
  payments: {contractId:string; provider:string; status:string; amount:number; stage:string}[];
  simulation: true;
};

// Keep older preview endpoints closed even on machines with a dev-package.json file.
export async function developmentPackage(_uid: string, _learnerId?: string, _asTutor = false): Promise<Preview | undefined> {
  return undefined;
}
