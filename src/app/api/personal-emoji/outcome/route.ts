import { answerOutcome } from '@/lib/services/personal-emoji-request';

// POST /api/personal-emoji/outcome - what became of a press whose answer was lost. It never pays.
export async function POST(request: Request) {
  return answerOutcome(request);
}
