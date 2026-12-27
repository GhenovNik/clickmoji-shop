import { answerSave } from '@/lib/services/personal-emoji-request';

// POST /api/personal-emoji/save - the private product of a draft.
export async function POST(request: Request) {
  return answerSave(request);
}
