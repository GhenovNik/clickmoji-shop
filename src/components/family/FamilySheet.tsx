'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { Link2, LockKeyhole, Plus, ScanLine, Share2, UserMinus, UserPlus } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import AccountSheet, {
  SheetButton,
  SheetError,
  sheetInputClassName,
} from '@/components/account/AccountSheet';
import { Avatar } from '@/components/ui/Avatar';
import LoadFailed from '@/components/ui/LoadFailed';
import {
  familyRequest,
  FamilyRequestError,
  type ConsentQuestion,
} from '@/hooks/family/family-request';
import {
  adoptFamily,
  useFamily,
  useFamilyErrorText,
  useFamilyRefusal,
} from '@/hooks/family/useFamily';
import type { FamilyView } from '@/lib/family/membership';
import { FAMILY_NAME_MAX_LENGTH, invitationLink, invitationToken } from '@/lib/family/protocol';
import FamilyJournal from './FamilyJournal';
import FamilyNotifications from './FamilyNotifications';

type Member = FamilyView['members'][number];
type View = 'main' | 'create' | 'join' | 'invite' | 'leave' | { remove: Member };

/** Runs one request of the sheet at a time and keeps its refusal for the screen. */
function useSheetRequest() {
  const refuse = useFamilyRefusal();
  const errorText = useFamilyErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async (request: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await request();
    } catch (caught) {
      refuse(caught);
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error: error ? <SheetError>{errorText(error)}</SheetError> : null, run };
}

type StepProps = { onBusy: (busy: boolean) => void; onBack: () => void };

/** The step tells the sheet that a request runs, so that nothing closes it before the answer. */
function useStep(onBusy: StepProps['onBusy']) {
  const request = useSheetRequest();
  const { busy } = request;
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
  return request;
}

export default function FamilySheet({ onClose }: { onClose: () => void }) {
  const t = useTranslations('family');
  const tCommon = useTranslations('common');
  const { allowed, family, failed, retry } = useFamily({ live: true });
  const [view, setView] = useState<View>('main');
  const [busy, setBusy] = useState(false);
  const back = () => setView('main');

  // The switch was turned off while the sheet was open.
  useEffect(() => {
    if (!allowed) onClose();
  }, [allowed, onClose]);

  const membership = family?.membership ?? null;
  // A step belongs to the membership it was opened for: another one starts at the first page.
  const [shownFor, setShownFor] = useState(membership);
  if (family !== undefined && shownFor !== membership) {
    setShownFor(membership);
    setView('main');
  }

  let title = family?.name ?? t('sheet.title');
  let body: ReactNode;
  if (family === undefined) {
    body = failed ? (
      <LoadFailed onRetry={retry} />
    ) : (
      <p role="status" className="py-4 text-center text-muted-foreground">
        {tCommon('loading')}
      </p>
    );
  } else if (view === 'main') {
    body = family ? (
      <Members family={family} onOpen={setView} />
    ) : (
      <div className="space-y-2.5">
        <p className="pb-1 text-muted-foreground">{t('sheet.intro')}</p>
        <SheetButton onClick={() => setView('create')}>
          <Plus className="size-5 shrink-0" aria-hidden="true" />
          {t('sheet.create')}
        </SheetButton>
        <SheetButton tone="light" onClick={() => setView('join')}>
          <ScanLine className="size-5 shrink-0" aria-hidden="true" />
          {t('sheet.join')}
        </SheetButton>
      </div>
    );
  } else if (view === 'create') {
    title = t('sheet.create');
    body = <CreateFamily onBusy={setBusy} onBack={back} />;
  } else if (view === 'join') {
    title = t('sheet.join');
    body = <JoinByLink onBusy={setBusy} onBack={back} />;
  } else if (view === 'invite' && family) {
    title = t('sheet.invite');
    body = <Invite family={family} onBusy={setBusy} onBack={back} />;
  } else if (view === 'leave') {
    title = t('leave.title');
    body = <Departure membership={membership} onBusy={setBusy} onBack={back} />;
  } else if (typeof view === 'object') {
    title = t('remove.title');
    body = (
      <Departure membership={membership} member={view.remove} onBusy={setBusy} onBack={back} />
    );
  }

  return (
    <AccountSheet
      title={title}
      onClose={onClose}
      busy={busy}
      view={typeof view === 'object' ? `remove:${view.remove.id}` : view}
    >
      {body}
    </AccountSheet>
  );
}

function Members({ family, onOpen }: { family: FamilyView; onOpen: (view: View) => void }) {
  const t = useTranslations('family.sheet');
  const organizer = family.members.some(({ me, organizer: first }) => me && first);

  return (
    <div className="space-y-4">
      <FamilyNotifications membership={family.membership} />
      <section aria-labelledby="family-members">
        <h3 id="family-members" className="mb-1 font-heading text-[1.0625rem] font-bold">
          {t('members')}
        </h3>
        <ul>
          {family.members.map((member) => (
            <li key={member.id} className="flex min-h-14 items-center gap-[12px] py-1.5">
              <Avatar userId={member.id} image={member.image} />
              <span className="min-w-0 flex-1 leading-snug">
                <b className="block hyphens-none">
                  {member.name?.trim() || t('member')}
                  {member.me && ` · ${t('you')}`}
                </b>
                <small className="block text-[0.875rem] text-muted-foreground">
                  {t(member.organizer ? 'organizer' : 'member')}
                </small>
              </span>
              {organizer && !member.me && (
                <button
                  type="button"
                  aria-label={t('remove', { name: member.name?.trim() || t('member') })}
                  onClick={() => onOpen({ remove: member })}
                  className="flex size-[44px] shrink-0 items-center justify-center rounded-full text-red-700 transition-colors hover:bg-red-50"
                >
                  <UserMinus size={20} aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>
      <p className="flex items-start gap-2.5 text-[0.9375rem] text-muted-foreground">
        <LockKeyhole className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
        <span className="min-w-0">{t('privacy')}</span>
      </p>
      <div className="space-y-2.5">
        {organizer && (
          <SheetButton tone="light" onClick={() => onOpen('invite')}>
            <UserPlus className="size-5 shrink-0" aria-hidden="true" />
            {t('invite')}
          </SheetButton>
        )}
        <SheetButton tone="plain" onClick={() => onOpen('leave')}>
          {t('leave')}
        </SheetButton>
      </div>
      <FamilyJournal membership={family.membership} />
    </div>
  );
}

function CreateFamily({ onBusy, onBack }: StepProps) {
  const t = useTranslations('family.sheet');
  const client = useQueryClient();
  const [name, setName] = useState('');
  const { busy, error, run } = useStep(onBusy);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim()) return;
    void run(async () => {
      const { family } = await familyRequest<{ family: FamilyView | null }>('', {
        method: 'POST',
        body: { name },
      });
      await adoptFamily(client, family);
    });
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-3.5">
      <div>
        <label htmlFor="familyName" className="mb-1.5 block font-bold text-foreground">
          {t('nameLabel')}
        </label>
        <input
          id="familyName"
          name="familyName"
          type="text"
          autoComplete="off"
          maxLength={FAMILY_NAME_MAX_LENGTH}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={sheetInputClassName}
        />
      </div>
      {error}
      <div className="space-y-2.5">
        <SheetButton type="submit" disabled={busy || !name.trim()}>
          {t(busy ? 'creating' : 'create')}
        </SheetButton>
        <SheetButton tone="plain" onClick={onBack} disabled={busy}>
          {t('back')}
        </SheetButton>
      </div>
    </form>
  );
}

function JoinByLink({ onBusy, onBack }: StepProps) {
  const t = useTranslations('family');
  const client = useQueryClient();
  const [link, setLink] = useState('');
  const [badLink, setBadLink] = useState(false);
  const { busy, error, run } = useStep(onBusy);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !link.trim()) return;
    const token = invitationToken(link);
    setBadLink(!token);
    if (!token) return;
    void run(async () => {
      const { family } = await familyRequest<{ family: FamilyView | null }>('/join', {
        method: 'POST',
        body: { token },
      });
      await adoptFamily(client, family);
    });
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-3.5">
      <p className="text-muted-foreground">{t('join.scan')}</p>
      <div>
        <label htmlFor="familyLink" className="mb-1.5 block font-bold text-foreground">
          {t('join.linkLabel')}
        </label>
        <input
          id="familyLink"
          name="familyLink"
          type="url"
          autoComplete="off"
          aria-invalid={badLink}
          value={link}
          onChange={(event) => {
            setLink(event.target.value);
            setBadLink(false);
          }}
          className={sheetInputClassName}
        />
      </div>
      <p className="text-[0.9375rem] text-muted-foreground">{t('join.description')}</p>
      {badLink ? <SheetError>{t('join.badLink')}</SheetError> : error}
      <div className="space-y-2.5">
        <SheetButton type="submit" disabled={busy || !link.trim()}>
          {t(busy ? 'join.joining' : 'join.submit')}
        </SheetButton>
        <SheetButton tone="plain" onClick={onBack} disabled={busy}>
          {t('sheet.back')}
        </SheetButton>
      </div>
    </form>
  );
}

type InviteResult = 'copied' | 'manual' | 'failed' | 'revoked';

/** The link exists only here: the server keeps a digest and cannot show it a second time. */
function Invite({ family, onBusy, onBack }: StepProps & { family: FamilyView }) {
  const t = useTranslations('family');
  const tShare = useTranslations('account.share');
  const client = useQueryClient();
  const { membership } = family;
  const [link, setLink] = useState<string | null>(null);
  const [result, setResult] = useState<InviteResult | null>(null);
  const linkRef = useRef<HTMLParagraphElement>(null);
  const { busy, error, run } = useStep(onBusy);
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  useEffect(() => {
    if (result === 'manual' && linkRef.current) {
      window.getSelection()?.selectAllChildren(linkRef.current);
      linkRef.current.scrollIntoView?.({ block: 'nearest' });
    }
  }, [result]);

  const create = () =>
    run(async () => {
      setResult(null);
      const { token, until } = await familyRequest<{ token: string; until: number }>(
        '/invitation',
        { method: 'POST', membership }
      );
      // The address of this deployment: another one may have another database.
      setLink(invitationLink(window.location.origin, token));
      await adoptFamily(client, { ...family, invitationUntil: until });
    });
  const revoke = () =>
    run(async () => {
      await familyRequest('/invitation', { method: 'DELETE', membership });
      setLink(null);
      setResult('revoked');
      await adoptFamily(client, { ...family, invitationUntil: null });
    });

  async function share() {
    if (!link) return;
    setResult(null);
    try {
      await navigator.share({ title: t('join.title'), url: link });
    } catch (caught) {
      // The person closed the system menu.
      if ((caught as { name?: unknown } | null)?.name !== 'AbortError') setResult('failed');
    }
  }
  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setResult('copied');
    } catch {
      setResult('manual');
    }
  }

  // Somebody used the link that is shown here, or its time is over.
  const shown = family.invitationUntil === null ? null : link;
  const open = family.invitationUntil !== null;
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">{t('invite.description')}</p>
      {shown && (
        <QRCodeSVG
          value={shown}
          size={224}
          level="M"
          marginSize={4}
          title={t('invite.qrLabel')}
          className="mx-auto h-auto max-w-full"
        />
      )}
      {open && !shown && (
        <p className="text-[0.9375rem]">
          {t('invite.open')} {t('invite.replaces')}
        </p>
      )}
      <p className="text-[0.9375rem] text-muted-foreground">{t('invite.validity')}</p>
      {error}
      <div role="status" className="text-center text-[0.9375rem]">
        {result === 'copied' && <p className="font-semibold text-green-800">{tShare('copied')}</p>}
        {result === 'revoked' && (
          <p className="font-semibold text-green-800">{t('invite.revoked')}</p>
        )}
        {result === 'failed' && <p className="text-red-700">{tShare('failed')}</p>}
        {result === 'manual' && shown && (
          <>
            <p className="text-muted-foreground">{tShare('manual')}</p>
            <p
              ref={linkRef}
              className="mt-1 select-all rounded-xl bg-slate-100 px-3 py-2.5 font-semibold wrap-anywhere hyphens-none"
            >
              {shown}
            </p>
          </>
        )}
      </div>
      <div className="space-y-2.5">
        {shown ? (
          <>
            {canShare && (
              <SheetButton onClick={() => void share()} disabled={busy}>
                <Share2 className="size-5 shrink-0" aria-hidden="true" />
                {t('invite.send')}
              </SheetButton>
            )}
            <SheetButton
              tone={canShare ? 'light' : 'primary'}
              onClick={() => void copy()}
              disabled={busy}
            >
              <Link2 className="size-5 shrink-0" aria-hidden="true" />
              {tShare('copy')}
            </SheetButton>
          </>
        ) : (
          <SheetButton onClick={() => void create()} disabled={busy}>
            {t('invite.create')}
          </SheetButton>
        )}
        {open && (
          <SheetButton tone="danger" onClick={() => void revoke()} disabled={busy}>
            {t('invite.revoke')}
          </SheetButton>
        )}
        <SheetButton tone="plain" onClick={onBack} disabled={busy}>
          {t('sheet.back')}
        </SheetButton>
      </div>
    </div>
  );
}

/**
 * Leaving, and the removal of another member. The server is asked first what would be lost now;
 * its answer is the text of this step, and the press agrees to exactly that.
 */
function Departure({
  membership,
  member,
  onBusy,
  onBack,
}: StepProps & { membership: string | null; member?: Member }) {
  const t = useTranslations('family');
  const client = useQueryClient();
  const { busy, error, run } = useStep(onBusy);
  const [question, setQuestion] = useState<ConsentQuestion | null>(null);
  const [changed, setChanged] = useState(false);

  const send = async (consent: string | null) => {
    await familyRequest(member ? `/members/${encodeURIComponent(member.id)}` : '/leave', {
      method: member ? 'DELETE' : 'POST',
      body: { consent },
      membership,
    });
    await adoptFamily(client, member ? undefined : null);
    if (member) onBack();
  };
  const ask = (consent: string | null) =>
    run(async () => {
      try {
        await send(consent);
      } catch (caught) {
        if (!(caught instanceof FamilyRequestError) || !caught.question?.consent) throw caught;
        setChanged(consent !== null);
        setQuestion(caught.question);
      }
    });

  const askRef = useRef(ask);
  askRef.current = ask;
  useEffect(() => void askRef.current(null), []);

  const ends = !member && Boolean(question?.consequences?.endsFamily);
  return (
    <div className="space-y-3.5">
      {question && (
        <p className="text-muted-foreground">
          {member
            ? t('remove.keeps', { name: member.name?.trim() || t('sheet.member') })
            : t(ends ? 'leave.ends' : 'leave.keeps')}
        </p>
      )}
      {changed ? <SheetError>{t('errors.consentRequired')}</SheetError> : error}
      <div className="space-y-2.5">
        <SheetButton
          tone="danger"
          disabled={busy || !question}
          onClick={() => void ask(question?.consent ?? null)}
        >
          {t(member ? 'remove.submit' : ends ? 'leave.submitEnds' : 'leave.submit')}
        </SheetButton>
        <SheetButton tone="light" onClick={onBack} disabled={busy}>
          {t('sheet.back')}
        </SheetButton>
      </div>
    </div>
  );
}
