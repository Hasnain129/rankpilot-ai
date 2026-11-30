import { auth } from './firebase';
import { ApiRequestError, performAuthorizedFetch } from './apiClientCore';

export { ApiRequestError };

export async function apiFetch<T = unknown>(
  url: string,
  options: RequestInit & { googleAccessToken?: string | null; timeoutMs?: number } = {}
): Promise<T> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error(
      'Sign in with a verified RankPilot account to run live server crawls, AI optimizations, or API integrations.'
    );
  }
  if (!user.emailVerified) {
    throw new Error('Please verify your email address before running live SEO actions.');
  }

  const idToken = await user.getIdToken();
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('Authorization', `Bearer ${idToken}`);

  if (options.googleAccessToken) {
    headers.set('X-Google-Access-Token', options.googleAccessToken);
  }

  const { googleAccessToken: _gsc, ...restOptions } = options;
  return performAuthorizedFetch<T>(url, { ...restOptions, headers });
}
