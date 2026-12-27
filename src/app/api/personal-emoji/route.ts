import { answerPress, answerState } from '@/lib/services/personal-emoji-request';

export const maxDuration = 60;

// GET /api/personal-emoji - the draft of the person and what is left of the month.
export async function GET(request: Request) {
  return answerState(request);
}

// POST /api/personal-emoji - one paid picture by a name or by a photo.
export async function POST(request: Request) {
  return answerPress(request);
}
