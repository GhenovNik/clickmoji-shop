// `localhost`, because `next start` puts that name into the redirect after a letter.
export const GUEST_DB_ENV = 'GUEST_E2E_DATABASE_URL';
/** Registration signs in at once; the family lists are switched on, as in Production. */
export const PLAIN_ORIGIN = 'http://localhost:3207';
/** Registration asks for a confirmed address; the family lists are switched off. */
export const LETTER_ORIGIN = 'http://localhost:3208';
/** Letters and Google, see guest-provider.cjs. */
export const GUEST_PROVIDER_ORIGIN = 'http://127.0.0.1:4139';
