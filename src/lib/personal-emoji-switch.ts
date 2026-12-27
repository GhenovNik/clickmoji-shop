/**
 * The only place that reads the switch of the personal pictures (AGE-2098, FR-19). It is read on every
 * call: `1` is on for every account, `admin` for administrators, and everything else is off. It stops
 * new pictures only. Showing a picture, saving a draft and every deletion do not ask it.
 */
export function personalPicturesEnabled(role: string | null | undefined): boolean {
  const value = process.env.PERSONAL_EMOJI_ENABLED;
  return value === '1' || (value === 'admin' && role === 'ADMIN');
}
