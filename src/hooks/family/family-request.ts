import {
  FAMILY_ERROR_TEXT,
  type FamilyConsequences,
  type FamilyErrorCode,
} from '@/lib/family/errors';
import { MEMBERSHIP_HEADER } from '@/lib/family/protocol';

/** What a refused request was about: the membership it named, and one list or member of it. */
type FamilyRequestSubject = { membership: string | null; part: boolean };

/** A refusal of a family request; no answer at all is `FAMILY_FAILED` too. */
export class FamilyRequestError extends Error {
  constructor(
    readonly code: FamilyErrorCode,
    readonly question: ConsentQuestion | null = null,
    readonly subject: FamilyRequestSubject = { membership: null, part: false }
  ) {
    super(`Family request refused: ${code}`);
    this.name = 'FamilyRequestError';
  }
}

/** What would be lost now, and the value that agrees to exactly that. Null: nothing any more. */
export type ConsentQuestion = { consequences: FamilyConsequences | null; consent: string | null };

/** The question of a 409 about a consent; null for any other body. */
export function consentQuestion(body: unknown): ConsentQuestion | null {
  const { code, consequences, consent } = (body ?? {}) as Record<string, unknown>;
  if (code !== 'CONSENT_REQUIRED') return null;
  const endsFamily = (consequences as FamilyConsequences | null | undefined)?.endsFamily;
  // An unreadable question is not one a person can agree to.
  if (typeof endsFamily !== 'boolean' || typeof consent !== 'string') {
    return { consequences: null, consent: null };
  }
  return { consequences: { endsFamily }, consent };
}

type FamilyRequest = {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: object;
  /** The membership the screen shows. The server refuses the request when it is a former one. */
  membership?: string | null;
  signal?: AbortSignal;
};

/** `/api/family` + `path`. Throws only FamilyRequestError, except for an aborted request. */
export async function familyRequest<T>(
  path: string,
  { method = 'GET', body, membership, signal }: FamilyRequest = {}
): Promise<T> {
  let response: Response;
  let answer: unknown;
  try {
    response = await fetch(`/api/family${path}`, {
      method,
      signal,
      cache: 'no-store',
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(membership && { [MEMBERSHIP_HEADER]: membership }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    answer = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new FamilyRequestError('FAMILY_FAILED');
  }
  if (response.ok) return answer as T;
  throw (
    familyRefusal(answer, path, membership) ??
    new FamilyRequestError('FAMILY_FAILED', null, subjectOf(path, membership))
  );
}

const subjectOf = (path: string, membership?: string | null): FamilyRequestSubject => ({
  membership: membership ?? null,
  part: /^\/(lists|members)\/./.test(path),
});

/** The refusal of the family service in the body of an answer; null for any other body. */
export function familyRefusal(
  answer: unknown,
  path: string,
  membership?: string | null
): FamilyRequestError | null {
  const code = (answer as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !Object.hasOwn(FAMILY_ERROR_TEXT, code)) return null;
  return new FamilyRequestError(
    code as FamilyErrorCode,
    consentQuestion(answer),
    subjectOf(path, membership)
  );
}
