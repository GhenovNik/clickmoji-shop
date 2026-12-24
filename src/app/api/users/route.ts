import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { imageWithoutPhoto, pictureForNewUser } from '@/lib/avatars';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guards';
import bcrypt from 'bcryptjs';
import { getRequestLocale, normalizeEmail } from '@/lib/auth-security';
import { getPasswordValidationError } from '@/lib/validation/password';
import { logFailure } from '@/lib/log-failure';

export async function GET(request?: Request) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const users = await prisma.user.findMany({
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        id: true,
        email: true,
        name: true,
        image: true,
        role: true,
        createdAt: true,
        updatedAt: true,
        lists: {
          select: {
            id: true,
            isActive: true,
          },
        },
        _count: {
          select: {
            lists: true,
            favorites: true,
          },
        },
      },
    });

    // Include the number of completed shopping sessions.
    const usersWithStats = users.map((user) => ({
      ...user,
      image: imageWithoutPhoto(user.image),
      completedSessions: user.lists.filter((list) => !list.isActive).length,
      lists: undefined,
    }));

    return NextResponse.json(usersWithStats);
  } catch (error) {
    logFailure('Error fetching users:', error);
    return NextResponse.json(
      { error: await apiText(request, 'fetchUsersFailed') },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const body = await request.json();
    const { name, password, role } = body;
    const email = typeof body.email === 'string' ? normalizeEmail(body.email) : '';

    if (!email || !password) {
      return NextResponse.json(
        { error: await apiText(request, 'emailPasswordRequired') },
        { status: 400 }
      );
    }

    const passwordError = getPasswordValidationError(password, getRequestLocale(request));
    if (passwordError) {
      return NextResponse.json({ error: passwordError }, { status: 400 });
    }

    const existingUsers = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users WHERE lower(email) = ${email} LIMIT 1
    `;

    if (existingUsers.length > 0) {
      return NextResponse.json({ error: await apiText(request, 'userExists') }, { status: 400 });
    }

    // Hash the password before persistence.
    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await prisma.user.create({
      data: {
        email,
        name: name || null,
        image: pictureForNewUser(),
        password: hashedPassword,
        role: role || 'USER',
      },
      select: {
        id: true,
        email: true,
        name: true,
        image: true,
        role: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return NextResponse.json(user);
  } catch (error) {
    logFailure('Error creating user:', error);
    return NextResponse.json(
      { error: await apiText(request, 'createUserFailed') },
      { status: 500 }
    );
  }
}
