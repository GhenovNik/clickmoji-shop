/** What a member may still lose, as the confirmation has to say it. No name of a family or a list. */
export type FamilyConsequences = {
  /** Nobody else is in the family: it goes with its lists, journal and products. */
  endsFamily: boolean;
};

export const FAMILY_ERROR_STATUS = {
  FAMILY_OFF: 503,
  GUEST_ACCOUNT: 403,
  // One answer for a missing id, an id of another family and an unpublished list of another member.
  FAMILY_NOT_FOUND: 404,
  ORGANIZER_ONLY: 403,
  LIST_DELETE_FORBIDDEN: 403,
  ALREADY_MEMBER: 409,
  // One answer for a used, revoked, expired, replaced and unknown invitation.
  INVITATION_INVALID: 410,
  CONSENT_REQUIRED: 409,
  LIST_EMPTY: 409,
  LIST_DRAFT: 409,
  LIST_COMPLETED: 409,
  LIST_NOT_COMPLETED: 409,
  PRODUCT_NOT_FOUND: 404,
  VARIANT_MISMATCH: 400,
  INVALID_REQUEST: 400,
  FAMILY_FAILED: 500,
} as const;
export type FamilyErrorCode = keyof typeof FAMILY_ERROR_STATUS;

/** A refusal of the family service. Thrown inside a transaction, so nothing of it is kept. */
export class FamilyError extends Error {
  constructor(readonly code: FamilyErrorCode) {
    super(`Family request refused: ${code}`);
    this.name = 'FamilyError';
  }
}

/**
 * The person has not agreed to what would be lost now. `consent` is the value to send back after
 * the question was shown; it is null when nothing of a family would be lost any more.
 */
export class FamilyConsentError extends FamilyError {
  constructor(
    readonly consequences: FamilyConsequences | null,
    readonly consent: string | null
  ) {
    super('CONSENT_REQUIRED');
    this.name = 'FamilyConsentError';
  }
}
