import { Routes } from '@angular/router';
import { adminGuard, authGuard, gateGuard, guestGuard } from './core/auth.guards';
import { MEETING_CODE_RE } from './core/meetings.service';

export const routes: Routes = [
  {
    path: '',
    canActivate: [authGuard],
    title: 'AuMeet',
    loadComponent: () => import('./pages/dashboard/dashboard').then((m) => m.Dashboard),
  },
  {
    // The first stop for anyone not signed in: the invitation key.
    path: 'gate',
    canActivate: [guestGuard],
    title: 'Invitation · AuMeet',
    loadComponent: () => import('./auth/gate').then((m) => m.Gate),
  },
  {
    path: 'admin/security',
    canActivate: [authGuard, adminGuard],
    title: 'Security · AuMeet',
    loadComponent: () => import('./pages/admin/security-page').then((m) => m.SecurityPage),
  },
  {
    path: 'login',
    canActivate: [guestGuard, gateGuard],
    title: 'Sign in · AuMeet',
    loadComponent: () => import('./auth/login').then((m) => m.Login),
  },
  {
    path: 'signup',
    canActivate: [guestGuard, gateGuard],
    title: 'Sign up · AuMeet',
    loadComponent: () => import('./auth/signup').then((m) => m.Signup),
  },
  {
    path: 'forgot-password',
    canActivate: [guestGuard, gateGuard],
    title: 'Reset password · AuMeet',
    loadComponent: () => import('./auth/forgot-password').then((m) => m.ForgotPassword),
  },
  {
    path: 'verify-email',
    title: 'Confirm email · AuMeet',
    loadComponent: () => import('./auth/verify-email').then((m) => m.VerifyEmail),
  },
  {
    path: 'reset-password',
    canActivate: [gateGuard],
    title: 'Choose a new password · AuMeet',
    loadComponent: () => import('./auth/reset-password').then((m) => m.ResetPassword),
  },
  {
    path: 'account',
    canActivate: [authGuard],
    title: 'Account · AuMeet',
    loadComponent: () => import('./pages/account/account-page').then((m) => m.AccountPage),
  },
  {
    // The same component as home, showing the full list (it owns the meeting actions and dialogs).
    path: 'meetings',
    canActivate: [authGuard],
    title: 'Meetings · AuMeet',
    data: { view: 'meetings' },
    loadComponent: () => import('./pages/dashboard/dashboard').then((m) => m.Dashboard),
  },
  {
    path: 'memory',
    canActivate: [authGuard],
    title: 'Memory · AuMeet',
    loadComponent: () => import('./pages/memory/memory-page').then((m) => m.MemoryPage),
  },
  {
    path: 'tasks',
    canActivate: [authGuard],
    title: 'Tasks · AuMeet',
    loadComponent: () => import('./pages/tasks/tasks-page').then((m) => m.TasksPage),
  },
  {
    path: 'analytics',
    canActivate: [authGuard, adminGuard],
    title: 'Analytics · AuMeet',
    loadComponent: () => import('./pages/analytics/analytics-page').then((m) => m.AnalyticsPage),
  },
  {
    path: ':code/insights',
    canMatch: [(_r: unknown, segments: { path: string }[]) => MEETING_CODE_RE.test(segments[0]?.path ?? '')],
    canActivate: [authGuard],
    title: 'Meeting notes · AuMeet',
    loadComponent: () => import('./pages/insights/insights-page').then((m) => m.InsightsPage),
  },
  {
    // Invite links: aumeet.app/abc-defg-hij (open to guests; the lobby handles sign-in rules)
    path: ':code',
    canMatch: [(_r: unknown, segments: { path: string }[]) => MEETING_CODE_RE.test(segments[0]?.path ?? '')],
    title: 'Meeting · AuMeet',
    loadComponent: () => import('./room/meeting-page').then((m) => m.MeetingPage),
  },
  { path: '**', redirectTo: '' },
];
