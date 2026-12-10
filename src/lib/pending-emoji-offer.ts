export type PendingEmojiOffer = {
  scope: string | null;
  available: boolean;
  reason: 'provider' | 'scope' | null;
};
