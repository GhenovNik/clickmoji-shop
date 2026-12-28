import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { imageWithoutPhoto, isPhotoPath } from '@/lib/avatars';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guards';
import { adminOwnerRefusal } from '@/lib/admin-owner';
import bcrypt from 'bcryptjs';
import { getRequestLocale, normalizeEmail } from '@/lib/auth-security';
import { getPasswordValidationError } from '@/lib/validation/password';
import { FamilyConsentError } from '@/lib/family/errors';
import { familyErrorResponse } from '@/lib/family/http';
import { deleteUserAsAdministrator } from '@/lib/family/membership';
import { logFailure } from '@/lib/log-failure';
import { isPersonalPicturePath } from '@/lib/personal-picture-path';

async function ownerTransferRequired(request: Request) {
  return NextResponse.json(
    { error: await apiText(request, 'ownerTransferRequired'), code: 'OWNER_TRANSFER_REQUIRED' },
    { status: 409 }
  );
}

export async function PUT(request: Request, { params }: { params: Promise<{ userId: string }> }) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;
    const { userId } = await params;
    const body = await request.json();
    const { email, name, password, role, image } = body;

    if (role !== undefined && role !== 'ADMIN' && adminOwnerRefusal(userId) === null) {
      return ownerTransferRequired(request);
    }

    // Build an explicit update payload from accepted fields.
    const updateData: {
      email?: string;
      name?: string | null;
      password?: string;
      role?: 'USER' | 'ADMIN';
      image?: string | null;
    } = {};

    if (email) {
      const normalizedEmail = typeof email === 'string' ? normalizeEmail(email) : '';
      if (!normalizedEmail) {
        return NextResponse.json(
          { error: await apiText(request, 'invalidRequest') },
          { status: 400 }
        );
      }

      const conflicts = await prisma.$queryRaw<Array<{ found: number }>>`
        SELECT 1 AS found FROM users WHERE lower(email) = ${normalizedEmail} AND id <> ${userId} LIMIT 1
      `;

      if (conflicts.length > 0) {
        return NextResponse.json({ error: await apiText(request, 'emailTaken') }, { status: 400 });
      }

      updateData.email = normalizedEmail;
    }

    if (name !== undefined) updateData.name = name;
    if (role !== undefined) updateData.role = role;
    if (image !== undefined) {
      // The path of a photo belongs to the row of that photo; only its owner's upload writes it.
      // The address of a personal picture belongs to its product, and others see this field.
      if (typeof image === 'string' && (isPhotoPath(image) || isPersonalPicturePath(image))) {
        return NextResponse.json(
          { error: await apiText(request, 'invalidRequest') },
          { status: 400 }
        );
      }
      updateData.image = image;
    }

    // Hash a replacement password when one is provided.
    if (password) {
      const passwordError = getPasswordValidationError(password, getRequestLocale(request));
      if (passwordError) {
        return NextResponse.json({ error: passwordError }, { status: 400 });
      }

      updateData.password = await bcrypt.hash(password, 10);
    }

    const update = prisma.user.update({
      where: { id: userId },
      data: updateData,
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
    // Another picture takes the place of the own photo. The user comes first, as in avatar-photo.ts.
    const [user] =
      image === undefined
        ? [await update]
        : await prisma.$transaction([
            update,
            prisma.userAvatarPhoto.deleteMany({ where: { userId } }),
          ]);

    return NextResponse.json({ ...user, image: imageWithoutPhoto(user.image) });
  } catch (error) {
    logFailure('Error updating user:', error);
    return NextResponse.json(
      { error: await apiText(request, 'updateUserFailed') },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const { userId } = await params;

    if (adminOwnerRefusal(userId) === null) return ownerTransferRequired(request);

    // Prevent administrators from deleting their own account.
    if (session.user.id === userId) {
      return NextResponse.json(
        { error: await apiText(request, 'cannotDeleteSelf') },
        { status: 400 }
      );
    }

    // The consent is the only part of the body; a request without one is the first question.
    const body = (await request.json().catch(() => null)) as { familyConsent?: unknown } | null;
    const deleted = await deleteUserAsAdministrator({
      userId,
      actorId: session.user.id,
      consent: body?.familyConsent,
    });
    if (!deleted) {
      return NextResponse.json({ error: await apiText(request, 'unauthorized') }, { status: 401 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof FamilyConsentError) return familyErrorResponse(request, error);
    logFailure('Error deleting user:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteUserFailed') },
      { status: 500 }
    );
  }
}
