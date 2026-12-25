import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';

type Context = { params: Promise<{ productId: string; variantId: string }> };

const closed = async (request: Request, _context: Context): Promise<Response> =>
  NextResponse.json({ error: await apiText(request, 'productNotFound') }, { status: 404 });

export const PATCH = closed;
export const DELETE = closed;
