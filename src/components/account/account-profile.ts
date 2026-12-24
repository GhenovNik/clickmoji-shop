export type AccountProfile = {
  id: string;
  email: string;
  name: string | null;
  image?: string | null;
  role: 'USER' | 'ADMIN';
  createdAt: string;
  hasPassword: boolean;
  hasGoogle: boolean;
  isGuest: boolean;
  isOnlyAdmin?: boolean;
};
