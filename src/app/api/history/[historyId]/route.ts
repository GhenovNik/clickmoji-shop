import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/auth-guards';
import { guestRefusal } from '@/lib/guest-refusal';
import { logFailure } from '@/lib/log-failure';

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ historyId: string }> }
) {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;
    const refusal = await guestRefusal(session, request);
    if (refusal) return refusal;

    const { historyId } = await params;

    const history = await prisma.listHistory.findUnique({
      where: { id: historyId, userId: session.user.id },
      select: { id: true },
    });

    if (!history) {
      return NextResponse.json(
        { error: await apiText(request, 'historyNotFound') },
        { status: 404 }
      );
    }

    await prisma.listHistory.delete({ where: { id: historyId } });

    return NextResponse.json({ success: true });
  } catch (error) {
    logFailure('Error deleting history:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteHistoryFailed') },
      { status: 500 }
    );
  }
}
