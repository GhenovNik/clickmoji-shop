import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';

export async function POST(
  request: Request,
  _context: { params: Promise<{ productId: string }> }
): Promise<Response> {
  return NextResponse.json({ error: await apiText(request, 'productNotFound') }, { status: 404 });
}
