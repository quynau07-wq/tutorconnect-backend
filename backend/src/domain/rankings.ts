type RecordData = Record<string, any>;
type Line = {
  id: string;
  group: string;
  subject: string;
  counterpart: string;
  created: number;
  status: string;
  gross: number;
  refunded: number;
  due: number;
  expires: number;
  placed: boolean;
  booked: boolean;
};
const amount = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0);
const time = (v: any) => v?.toMillis?.() ?? (typeof v === 'number' ? v : 0);
const confirmed = new Set([
  'FIRST_SCHEDULED',
  'ACTIVE',
  'AWAIT_DECISION',
  'WAIT_BALANCE',
  'COMPLETED',
  'PAUSED',
]);

export function rankings(
  users: RecordData[],
  contracts: RecordData[],
  payments: RecordData[],
  range?: { fromMs: number; toMs: number },
  now = Date.now(),
) {
  const inside = (ms: number) => !range || (ms >= range.fromMs && ms < range.toMs);
  const groups = new Map<string, Line[]>();
  const records = new Map(contracts.map(c => [c.id, c]));
  const everPaid = new Set<string>();
  const paidContracts = new Set<string>();
  const ledger = new Map<string, { gross: number; refunded: number }>();
  for (const p of payments) {
    const c = records.get(p.contractId);
    if (p.status !== 'paid' || !amount(p.amount) || p.simulation || c?.simulation) continue;
    everPaid.add(p.userId || c?.userId);
    if (c) paidContracts.add(c.id);
    if (!inside(time(p.createdAt) || p.at)) continue;
    const key = c?.id ?? 'payment:' + p.id;
    if (!c) records.set(key, {id:key, userId:p.userId, tutorId:p.tutorId, status:'LEGACY', subject:'Thanh toán cũ'});
    const entry = ledger.get(key) || { gross: 0, refunded: 0 };
    entry.gross += p.amount;
    entry.refunded += Math.min(p.amount, amount(p.refunded));
    ledger.set(key, entry);
  }
  const names = new Map(users.map(u => [u.id, u.displayName || u.email]));
  for (const c of records.values()) {
    if (c.simulation) continue;
    const created = time(c.createdAt);
    const payment = ledger.get(c.id);
    const placed = c.status !== 'LEGACY' && inside(created);
    if (!placed && !payment) continue;
    const first = c.status === 'WAIT_FIRST_PAYMENT';
    const expires = first ? c.reservationExpiresAtMs : c.decisionDeadlineMs;
    const waiting = first || c.status === 'WAIT_BALANCE';
    const expired = waiting && expires && expires <= now;
    const due = placed && waiting && !expired && !(first && paidContracts.has(c.id)) ? amount(first ? c.firstAmount : c.remainingAmount) : 0;
    const base = {
      id: c.id,
      group: c.groupId || c.id,
      subject: c.subject || 'Chưa rõ môn',
      created,
      status: expired ? 'EXPIRED' : c.status,
      unpaidFirst: placed && (first || c.status === 'VOID') && !paidContracts.has(c.id),
      placed,
      booked: placed && confirmed.has(c.status) && !['PENDING', 'DECLINED'].includes(c.tutorConsent),
      gross: payment?.gross || 0,
      refunded: payment?.refunded || 0,
      due,
      expires: due ? expires || 0 : 0,
    };
    const append = (id: string, counterpart: string) => {
      const lines = groups.get(id) || [];
      lines.push({ ...base, counterpart });
      groups.set(id, lines);
    };
    append(c.tutorId, names.get(c.userId) || c.learnerName || 'Người học');
    append(c.userId, names.get(c.tutorId) || c.tutorName || 'Gia sư');
  }
  return users
    .filter(
      u => ['tutor', 'student', 'parent', 'user'].includes(u.role) && u.usageRole !== 'LINKED_STUDENT',
    )
    .map(u => {
      const lines = (groups.get(u.id) || []).sort((a, b) => b.created - a.created);
      const count = (filter: (l: Line) => boolean) =>
        new Set(lines.filter(filter).map(l => l.group)).size;
      const sum = (key: 'gross' | 'refunded' | 'due') => lines.reduce((n, l) => n + l[key], 0);
      return {
        id: u.id,
        name: u.displayName || u.email || 'Chưa cập nhật',
        email: u.email || '',
        photoURL: u.photoURL || u.avatarBase64 || u.avatarUrl || '',
        tutor: u.role === 'tutor',
        everPaid: everPaid.has(u.id),
        bookings: count(l => l.booked),
        pending: count(l => l.due > 0),
        orders: count(l => l.placed),
        gross: sum('gross'),
        refunded: sum('refunded'),
        due: sum('due'),
        lines,
      };
    });
}
