import type {NextFunction, Request, Response} from 'express';
import {requireAuth} from './auth.js';
import {db} from '../config/firebase.js';

const adminEmails = new Set(
  (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map(email => email.trim().toLowerCase())
    .filter(Boolean),
);

const superAdminEmails = new Set(
  (process.env.SUPER_ADMIN_EMAILS || '')
    .split(',')
    .map(email => email.trim().toLowerCase())
    .filter(Boolean),
);

// Existing admin profiles are operations staff. Only the owner can grant finance access.
export const isStaffRole = (role: unknown) => role === 'admin' || role === 'finance_admin';
export const configuredAdmin = (email: string) =>
  superAdminEmails.has(email.trim().toLowerCase()) || adminEmails.has(email.trim().toLowerCase());

const resolveAdmin = async (request: Request) => {
  const email = request.firebaseUser?.email?.toLowerCase();
  if (!email) return null;

  if (superAdminEmails.has(email) || adminEmails.has(email)) {
    const role: 'admin' | 'super_admin' = superAdminEmails.has(email)
      ? 'super_admin'
      : 'admin';
    return {role, email};
  }

  const snapshot = await db.collection('adminProfiles').doc(request.firebaseUser!.uid).get();
  if (!snapshot.exists || snapshot.data()?.disabled || snapshot.data()?.accountStatus === 'locked') return null;
  const role = snapshot.data()?.role ?? 'admin';
  if (!isStaffRole(role) && role !== 'super_admin') return null;
  return {role, email};
};

export const requireAdmin = [
  requireAuth,
  async (request: Request, response: Response, next: NextFunction) => {
    const admin = await resolveAdmin(request);
    if (!admin) {
      response.status(403).json({message: 'Bạn chưa có quyền truy cập trang quản trị.'});
      return;
    }

    request.admin = admin;
    next();
  },
];

export const requireFinanceAdmin = [
  ...requireAdmin,
  (request: Request, response: Response, next: NextFunction) => {
    if (request.admin?.role !== 'finance_admin' && request.admin?.role !== 'super_admin') {
      response.status(403).json({message: 'Nhân viên không có quyền truy cập tài chính.'});
      return;
    }
    next();
  },
];

export const requireSuperAdmin = [
  ...requireAdmin,
  (request: Request, response: Response, next: NextFunction) => {
    if (request.admin?.role !== 'super_admin') {
      response.status(403).json({message: 'Chỉ quản trị cấp cao được quản lý nhân sự.'});
      return;
    }
    next();
  },
];

declare global {
  namespace Express {
    interface Request {
      admin?: {role: 'admin' | 'finance_admin' | 'super_admin'; email: string; [key: string]: unknown};
    }
  }
}
