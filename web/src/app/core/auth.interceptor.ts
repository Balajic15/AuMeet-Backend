import { HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, from, switchMap, throwError } from 'rxjs';
import { AuthService } from './auth.service';
import { GateService } from './gate.service';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const CREDENTIAL_CHECKS = ['/api/auth/login', '/api/auth/register', '/api/auth/password/', '/api/auth/me'];

const codeOf = (err: HttpErrorResponse) => (err.error as { details?: { code?: string } } | null)?.details?.code;

/**
 * API calls: the session cookie travels automatically (same origin). Writes carry the CSRF
 * header the server requires for cookie sessions. A 401 elsewhere means the session ended.
 *
 * The invitation gate: "invitation required" sends the visitor to the gate page (and back afterwards); a request the
 * server holds back for a challenge (428) is retried once with the solved challenge.
 */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(AuthService);
  const gate = inject(GateService);
  const router = inject(Router);
  if (!req.url.startsWith('/api/')) return next(req);

  const withCsrf = SAFE.has(req.method) ? req : req.clone({ setHeaders: { 'X-AuMeet-CSRF': '1' } });

  return next(withCsrf).pipe(
    catchError((err: unknown) => {
      if (!(err instanceof HttpErrorResponse)) return throwError(() => err);
      if (err.status === 428 && codeOf(err) === 'challenge_required' && !req.headers.has('X-AuMeet-Challenge') && !req.url.startsWith('/api/gate/challenge')) {
        return from(gate.solveChallenge()).pipe(switchMap((answer) => next(withCsrf.clone({ setHeaders: { 'X-AuMeet-Challenge': answer } }))));
      }
      if (err.status === 401 && codeOf(err) === 'invitation_required' && !req.url.startsWith('/api/auth/me') && !req.url.startsWith('/api/gate/')) {
        if (!router.url.startsWith('/gate')) void router.navigate(['/gate'], { queryParams: { returnUrl: router.url === '/' ? null : router.url } });
        return throwError(() => err);
      }
      // 401 from login means "wrong password", and /me is how we discover we're signed out.
      const isCredentialCheck = CREDENTIAL_CHECKS.some((p) => req.url.startsWith(p));
      if (err.status === 401 && !isCredentialCheck) auth.handleUnauthorized();
      return throwError(() => err);
    }),
  );
};
