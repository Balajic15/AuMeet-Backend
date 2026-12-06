import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { AuthService } from './auth.service';
import { GateService } from './gate.service';

/** Only signed-in users; others go to /login (via the invitation gate) and come back afterwards. */
export const authGuard: CanActivateFn = (_route, state) => {
  const auth = inject(AuthService);
  if (auth.isAuthenticated()) return true;
  return inject(Router).createUrlTree(['/login'], { queryParams: { returnUrl: state.url } });
};

/** Login/signup pages: already signed-in users skip straight to the app. */
export const guestGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  return auth.isAuthenticated() ? inject(Router).createUrlTree(['/']) : true;
};

/**
 * Sign-in pages: only after a valid invitation key (the server enforces this on every sign-in request; this only
 * spares the visitor a form that cannot work). Signed-in users pass.
 */
export const gateGuard: CanActivateFn = async (_route, state) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  if (auth.isAuthenticated()) return true;
  try {
    const s = await inject(GateService).refresh();
    if (!s.required || s.granted) {
      void auth.loadProviders();
      return true;
    }
  } catch {
    /* unreachable or blocked: the gate page explains */
  }
  return router.createUrlTree(['/gate'], { queryParams: { returnUrl: state.url } });
};

/** Administrators only (the server checks again on every request). */
export const adminGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  return auth.user()?.isAdmin ? true : inject(Router).createUrlTree(['/']);
};
