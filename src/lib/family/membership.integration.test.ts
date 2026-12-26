// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PASSWORD,
  as,
  familyApi,
  mail,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
  type State,
} from '@/test/family-harness';
import { isPhotoPath } from '@/lib/avatars';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/email', async (original) =>
  (await import('@/test/family-harness')).mailMock(original as () => Promise<object>)
);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

type Answer = { status: number; body: Record<string, unknown> };
/** Asks the question first, as a screen does, and returns the consent it names. */
const consentOf = async (ask: () => Promise<Answer>) => {
  const { status, body } = await ask();
  expect(status).toBe(409);
  expect(body.code).toBe('CONSENT_REQUIRED');
  expect(body.consent).toMatch(/^[0-9a-f]{64}$/);
  return body.consent as string;
};

// FR-3 to FR-5, AC-3, AC-4 and AC-11 on real PostgreSQL, through the real routes. Two requests at
// once are two connections; a lock held by the test, never a pause, decides which one is first.
describe.skipIf(!url)('family membership on disposable PostgreSQL', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  const anna = familyApi('anna');
  const boris = familyApi('boris');
  const carl = familyApi('carl');
  const admin = familyApi('admin');

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.db.$disconnect();
  });
  beforeEach(async () => {
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    await h.seedPeople();
  });

  const refusedWithoutChange = async (code: string, run: () => Promise<Answer>) => {
    const before = await h.stateOf();
    const { status, body } = await run();
    expect(body.code).toBe(code);
    expect(await h.stateOf()).toEqual(before);
    return { status, body };
  };

  describe('creating and reading (FR-3)', () => {
    it.each([
      ['F', 200],
      ['Ж'.repeat(60), 200],
      ['Ж'.repeat(61), 400],
      ['   ', 400],
      ['a\u0000b', 400],
      ['a\nb', 400],
      [7, 400],
      [null, 400],
    ])('answers the name %j with %i', async (name, status) => {
      expect((await anna.create(name)).status).toBe(status);
      expect(await h.db.family.count()).toBe(status === 200 ? 1 : 0);
    });

    it('shows a member the family without any email, and tells nobody else of it', async () => {
      const id = await makeFamily('anna', 'boris');
      await h.db.user.update({ where: { id: 'boris' }, data: { name: null } });
      const { family } = (await anna.family()).body;
      expect(family).toMatchObject({
        id,
        name: 'Семья',
        invitationUntil: null,
        members: [
          { id: 'anna', name: 'Anna', me: true, organizer: true },
          { id: 'boris', name: null, me: false, organizer: false },
        ],
      });
      expect(JSON.stringify((await boris.family()).body)).not.toContain('@');
      expect((await carl.family()).body).toEqual({ family: null });
    });

    it('keeps a person in one family at most', async () => {
      await makeFamily('anna');
      expect((await refusedWithoutChange('ALREADY_MEMBER', () => anna.create())).status).toBe(409);
      await makeFamily('boris');
      const { token } = (await boris.invite()).body;
      await refusedWithoutChange('ALREADY_MEMBER', () => anna.join(token));
      // The refusal has not used the invitation up.
      expect((await carl.join(token)).status).toBe(200);
    });

    it('refuses a guest, in the routes and again under the lock', async () => {
      await h.db.user.update({ where: { id: 'dora' }, data: { isGuest: true } });
      const { GET, POST } = await import('@/app/api/family/route');
      for (const run of [
        () => GET(request('GET')),
        () => POST(request('POST', { name: 'Guest' })),
      ]) {
        const response = await as('dora', run, true);
        expect([response.status, (await response.json()).code]).toEqual([403, 'GUEST_ACCOUNT']);
      }
      const { createFamily } = await import('./membership');
      await expect(createFamily('dora', 'Guest')).rejects.toMatchObject({ code: 'GUEST_ACCOUNT' });
      expect(await h.db.family.count()).toBe(0);
    });

    it('answers a caller without a session with 401', async () => {
      const { GET } = await import('@/app/api/family/route');
      expect((await GET(request('GET'))).status).toBe(401);
    });
  });

  describe('invitations (AC-4)', () => {
    it('stores only a hash and gives one identical refusal for every dead invitation', async () => {
      await makeFamily('anna');
      const used = (await anna.invite()).body.token;
      expect((await boris.join(used)).status).toBe(200);
      const replaced = (await anna.invite()).body.token;
      const revoked = (await anna.invite()).body.token;
      expect(JSON.stringify(await h.stateOf())).not.toContain(revoked);
      await refusedWithoutChange('INVITATION_INVALID', () => carl.join(replaced));
      await anna.revoke();
      const refusals = [];
      for (const token of [used, replaced, revoked, 'unknown', '', null, { a: 1 }]) {
        refusals.push(await refusedWithoutChange('INVITATION_INVALID', () => carl.join(token)));
      }
      const { token: expired } = (await anna.invite()).body;
      await h.db
        .$executeRaw`UPDATE families SET "inviteUntil" = clock_timestamp() AT TIME ZONE 'UTC'`;
      refusals.push(await refusedWithoutChange('INVITATION_INVALID', () => carl.join(expired)));
      for (const refusal of refusals) expect(refusal).toEqual(refusals[0]);
      expect(refusals[0].status).toBe(410);
    });

    it('is open for 24 hours, and only the organizer sees and changes it', async () => {
      await makeFamily('anna', 'boris');
      const before = Date.now();
      const { token, until } = (await anna.invite()).body;
      expect(until - before).toBeGreaterThan(24 * 3600_000 - 60_000);
      expect(until - before).toBeLessThan(24 * 3600_000 + 60_000);
      expect((await anna.family()).body.family.invitationUntil).toBe(until);
      expect((await boris.family()).body.family.invitationUntil).toBeNull();
      await refusedWithoutChange('ORGANIZER_ONLY', () => boris.invite());
      await refusedWithoutChange('ORGANIZER_ONLY', () => boris.revoke());
      await h.db
        .$executeRaw`UPDATE families SET "inviteUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '5 seconds'`;
      expect((await carl.join(token)).status).toBe(200);
    });

    it('adds exactly one of two people who accept at once, in both orders', async () => {
      for (const [first, second] of [
        ['boris', 'carl'],
        ['carl', 'boris'],
      ]) {
        await h.seedPeople();
        const family = await makeFamily('anna');
        const { token } = (await anna.invite()).body;
        const [won, lost] = await h.inOrder(
          'families',
          family,
          () => familyApi(first).join(token),
          () => familyApi(second).join(token)
        );
        expect([won.status, lost.status, lost.body.code]).toEqual([200, 410, 'INVITATION_INVALID']);
        const members = await h.db.familyMember.findMany({ orderBy: { joinedAt: 'asc' } });
        expect(members.map(({ userId }) => userId)).toEqual(['anna', first]);
      }
    });

    describe('is judged after the wait for the family, not before it', () => {
      const isOpen = async () => {
        const [row] = await h.db.$queryRaw<{ open: boolean }[]>`
          SELECT "inviteUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AS open FROM families`;
        return row.open;
      };
      // Queued last: everything before it waits already. The clock of the database, not a pause,
      // says that the invitation was open then and has ended since.
      const endOfInvitation = async () => {
        expect(await isOpen()).toBe(true);
        while (await isOpen()) await new Promise((resolve) => setTimeout(resolve, 50));
      };
      const guarded = ({ families, family_members, family_events }: State) => ({
        families,
        family_members,
        joins: family_events.filter(({ type }) => type === 'member_joined'),
      });

      // An ordinary write of a list locks the family and does not change its row.
      it.each([
        ['nothing but the lock', ['join']],
        ['a list write before it', ['write', 'join']],
        ['a list write after it', ['join', 'write']],
      ])('refuses one that ended during the wait: %s', async (_name, order) => {
        const family = await makeFamily('anna');
        const listId = await makeList('anna', 'Общий', ['plum']);
        const { token } = (await anna.invite()).body;
        await h.db.$executeRaw`
          UPDATE families SET "inviteUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '3 seconds'`;
        const before = await h.stateOf();
        const steps: Record<string, () => Promise<Answer>> = {
          write: () => anna.add(listId, { productId: 'apple' }),
          join: () => boris.join(token),
        };
        const answers = (await h.inOrder(
          'families',
          family,
          ...order.map((step) => steps[step]),
          endOfInvitation
        )) as Answer[];
        const joined = answers[order.indexOf('join')];
        expect([joined.status, joined.body.code]).toEqual([410, 'INVITATION_INVALID']);
        const after = await h.stateOf();
        if (order.includes('write')) {
          expect(answers[order.indexOf('write')].status).toBe(200);
          expect(guarded(after)).toEqual(guarded(before));
        } else {
          expect(after).toEqual(before);
        }
      });

      it('accepts a living one next to a list write, in both orders', async () => {
        for (const joinFirst of [false, true]) {
          await h.seedPeople();
          const family = await makeFamily('anna');
          const listId = await makeList('anna', 'Общий', ['plum']);
          const { token } = (await anna.invite()).body;
          const queue = [() => anna.add(listId, { productId: 'apple' }), () => boris.join(token)];
          if (joinFirst) queue.reverse();
          const answers = await h.inOrder('families', family, ...queue);
          expect(answers.map(({ status }) => status)).toEqual([200, 200]);
          expect(await h.db.familyMember.count()).toBe(2);
        }
      });

      it.each([
        ['revoked', () => anna.revoke()],
        ['replaced', () => anna.invite()],
        ['used', (token: string) => carl.join(token)],
      ] as [string, (token: string) => Promise<Answer>][])(
        'refuses one that was %s during the wait, and accepts it before that',
        async (_name, end) => {
          for (const joinFirst of [false, true]) {
            await h.seedPeople();
            const family = await makeFamily('anna');
            const { token } = (await anna.invite()).body;
            const queue = [() => end(token), () => boris.join(token) as Promise<Answer>];
            if (joinFirst) queue.reverse();
            const answers = await h.inOrder('families', family, ...queue);
            const joined = answers[joinFirst ? 0 : 1];
            expect([joined.status, joined.body.code]).toEqual(
              joinFirst ? [200, undefined] : [410, 'INVITATION_INVALID']
            );
            const member = await h.db.familyMember.count({ where: { userId: 'boris' } });
            expect(member).toBe(joinFirst ? 1 : 0);
          }
        }
      );
    });

    it('is closed by any departure', async () => {
      await makeFamily('anna', 'boris');
      const { token } = (await anna.invite()).body;
      await boris.leave(await consentOf(() => boris.leave()));
      await refusedWithoutChange('INVITATION_INVALID', () => carl.join(token));
    });
  });

  // One family of anna (organizer) and boris; both have a draft, boris also a published list.
  async function household() {
    const family = await makeFamily('anna', 'boris');
    const draft = await makeList('boris', 'Черновик Бориса', ['apple'], { publish: false });
    const annas = await makeList('anna', 'Черновик Анны', ['pear'], { publish: false });
    const shared = await makeList('boris', 'Общий', ['plum', 'soap']);
    const { items } = (await boris.list(shared)).body.list;
    await boris.update(shared, items[0].id, { isPurchased: true });
    await h.db.list.create({
      data: { name: 'Личный', userId: 'boris', items: { create: { productId: 'apple' } } },
    });
    return { family, draft, annas, shared, item: items[0].id as string };
  }

  describe('departures (FR-5, AC-3)', () => {
    const personal = (state: State) => [state.lists, state.items, state.favorites];

    it.each([
      ['leaves', 'boris', 'left', () => boris.leave],
      ['is removed', 'anna', 'removed', () => (c?: unknown) => anna.remove('boris', c)],
    ] as [string, string, string, () => (consent?: unknown) => Promise<Answer>][])(
      'a member who %s loses the drafts and the access, nothing else',
      async (_name, actorId, reason, pick) => {
        const act = pick();
        const { family, draft, annas, shared } = await household();
        const before = await h.stateOf();
        const question = await refusedWithoutChange('CONSENT_REQUIRED', () => act());
        expect(question.body.consequences).toEqual({ endsFamily: false });
        expect((await act(question.body.consent)).status).toBe(200);

        const after = await h.stateOf();
        expect(after.family_members.map(({ userId }) => userId)).toEqual(['anna']);
        expect(after.family_lists.map(({ id }) => id).sort()).toEqual([annas, shared].sort());
        // The published list and its marks stay as they were: who added and who bought is kept.
        expect(after.family_items).toEqual(
          before.family_items.filter(({ listId }) => listId !== draft)
        );
        expect(after.users).toEqual(before.users);
        expect(personal(after)).toEqual(personal(before));
        const [event] = (await h.eventsOf(family)).slice(-1);
        expect(event).toMatchObject({ type: `member_${reason}`, actorId, subjectId: 'boris' });
        expect(after.family_events).toHaveLength(before.family_events.length + 1);

        for (const run of [
          () => boris.lists(),
          () => boris.list(shared),
          () => boris.newList('X'),
          () => boris.add(shared, { productId: 'apple' }),
          () => boris.complete(shared),
          () => boris.search('apple'),
          () => boris.leave(question.body.consent),
        ]) {
          expect((await refusedWithoutChange('FAMILY_NOT_FOUND', run)).status).toBe(404);
        }
      }
    );

    it('ends the family with its last member, after saying so', async () => {
      const family = await makeFamily('anna');
      await makeList('anna', 'Общий', ['plum']);
      await h.familyProduct(family);
      const question = await refusedWithoutChange('CONSENT_REQUIRED', () => anna.leave());
      expect(question.body.consequences).toEqual({ endsFamily: true });
      expect((await anna.leave(question.body.consent)).status).toBe(200);
      expect(Object.values(h.familyOf(await h.stateOf())).flat()).toEqual([]);
    });

    it('makes the next member the organizer, by the time of joining and then the id', async () => {
      const family = await makeFamily('anna', 'carl', 'boris', 'dora');
      await h.db.$executeRaw`
        UPDATE family_members SET "joinedAt" = "joinedAt" + interval '1 hour' WHERE "userId" <> 'anna'`;
      await h.db.$executeRaw`
        UPDATE family_members SET "joinedAt" = (SELECT "joinedAt" FROM family_members WHERE "userId" = 'carl')
        WHERE "userId" IN ('boris', 'dora')`;
      await refusedWithoutChange('ORGANIZER_ONLY', () => boris.remove('carl'));
      await anna.leave(await consentOf(() => anna.leave()));
      const { members } = (await carl.family()).body.family;
      expect(members.map((member: { id: string }) => member.id)).toEqual(['boris', 'carl', 'dora']);
      expect(members[0].organizer).toBe(true);
      expect((await boris.remove('carl', await consentOf(() => boris.remove('carl')))).status).toBe(
        200
      );
      expect((await h.eventsOf(family)).at(-1)).toMatchObject({
        type: 'member_removed',
        actorId: 'boris',
        subjectId: 'carl',
      });
    });

    it('accepts no consent of another action, person, family, membership or outcome', async () => {
      await household();
      const own = await consentOf(() => boris.leave());
      const removal = await consentOf(() => anna.remove('boris'));
      const deletion = await consentOf(() => boris.deleteAccount());
      const byAdmin = await consentOf(() => admin.deleteUser('boris'));
      const annas = await consentOf(() => anna.leave());
      expect(new Set([own, removal, deletion, byAdmin, annas]).size).toBe(5);
      const calls: [(consent?: unknown) => Promise<Answer>, string][] = [
        [(consent) => boris.leave(consent), own],
        [(consent) => anna.remove('boris', consent), removal],
        [(consent) => boris.deleteAccount(consent), deletion],
        [(consent) => admin.deleteUser('boris', consent), byAdmin],
      ];
      for (const [call, right] of calls) {
        for (const wrong of [own, removal, deletion, byAdmin, annas, '', true, null, [right]]) {
          if (wrong === right) continue;
          const { status, body } = await refusedWithoutChange('CONSENT_REQUIRED', () =>
            call(wrong)
          );
          expect([status, body.consent]).toEqual([409, right]);
        }
      }
      // A new membership in the same family, and one in another, ask again.
      await boris.leave(own);
      const { token } = (await anna.invite()).body;
      await boris.join(token);
      await refusedWithoutChange('CONSENT_REQUIRED', () => boris.deleteAccount(deletion));
      await boris.leave(await consentOf(() => boris.leave()));
      await makeFamily('carl', 'boris');
      await refusedWithoutChange('CONSENT_REQUIRED', () => boris.deleteAccount(deletion));
      await refusedWithoutChange('CONSENT_REQUIRED', () => admin.deleteUser('boris', byAdmin));
    });

    it('tells the administrator the consequence and no name or id', async () => {
      const { family } = await household();
      const { body } = await refusedWithoutChange('CONSENT_REQUIRED', () =>
        admin.deleteUser('boris')
      );
      expect(Object.keys(body).sort()).toEqual(['code', 'consent', 'consequences', 'error']);
      expect(body.consequences).toEqual({ endsFamily: false });
      expect(JSON.stringify(body)).not.toMatch(new RegExp(`${family}|Семья|Общий|Черновик|anna`));
    });

    it('records who deleted the account, and forgets the deleted person', async () => {
      for (const [call, actorId] of [
        [(consent?: unknown) => boris.deleteAccount(consent), null],
        [(consent?: unknown) => admin.deleteUser('boris', consent), 'admin'],
      ] as const) {
        await h.seedPeople();
        const { family, shared } = await household();
        const annasBefore = (await anna.list(shared)).body.list.items.length;
        expect((await call(await consentOf(() => call()))).status).toBe(200);
        expect((await h.eventsOf(family)).at(-1)).toMatchObject({
          type: 'member_account_deleted',
          actorId,
          subjectId: null,
        });
        expect(JSON.stringify(await h.eventsOf(family))).not.toMatch(/Boris|@/);
        const { list } = (await anna.list(shared)).body;
        expect(list.author).toEqual({ id: null, name: null, image: null });
        expect(list.items).toHaveLength(annasBefore);
        expect(await h.db.list.count({ where: { userId: 'boris' } })).toBe(0);
      }
    });

    it('deletes a person without a family as before, without a question', async () => {
      await household();
      const before = h.familyOf(await h.stateOf());
      expect((await carl.deleteAccount()).status).toBe(200);
      expect((await admin.deleteUser('dora')).status).toBe(200);
      expect((await admin.deleteUser('nobody')).status).toBe(500);
      expect(h.familyOf(await h.stateOf())).toEqual(before);
      expect(await h.db.user.count({ where: { id: { in: ['carl', 'dora'] } } })).toBe(0);
    });

    it('refuses to remove oneself or a stranger', async () => {
      await household();
      await makeFamily('carl');
      await refusedWithoutChange('INVALID_REQUEST', () => anna.remove('anna'));
      await refusedWithoutChange('FAMILY_NOT_FOUND', () => anna.remove('carl'));
      await refusedWithoutChange('FAMILY_NOT_FOUND', () => anna.remove('nobody'));
      await refusedWithoutChange('ORGANIZER_ONLY', () => boris.remove('anna'));
    });

    it('leaves no trace of the first family in the next one, nor of the first membership', async () => {
      const { shared } = await household();
      const old = (await boris.family()).body.family.membership;
      await boris.leave(await consentOf(() => boris.leave()));
      await makeFamily('carl', 'boris');
      expect((await boris.lists()).body.lists).toEqual([]);
      expect((await boris.list(shared)).status).toBe(404);
      const { family } = (await boris.family()).body;
      expect(JSON.stringify(family)).not.toMatch(/anna/i);
      // A tab that still shows the first membership may neither read nor write as the new one.
      const stale = familyApi('boris', old);
      await refusedWithoutChange('FAMILY_NOT_FOUND', () => stale.lists());
      await refusedWithoutChange('FAMILY_NOT_FOUND', () => stale.newList('X'));
      await refusedWithoutChange('FAMILY_NOT_FOUND', () => stale.leave());
      expect((await familyApi('boris', family.membership).lists()).status).toBe(200);
    });
  });

  describe('requests that wait while a departure passes (AC-3, FR-8)', () => {
    const departures = {
      leave: (consent?: unknown) => boris.leave(consent),
      remove: (consent?: unknown) => anna.remove('boris', consent),
      'delete the own account': (consent?: unknown) => boris.deleteAccount(consent),
      'delete by an administrator': (consent?: unknown) => admin.deleteUser('boris', consent),
    };
    const writes: Record<string, (home: Awaited<ReturnType<typeof household>>) => Promise<Answer>> =
      {
        'a new list': () => boris.newList('Поздний'),
        'an added item': ({ shared }) => boris.add(shared, { productId: 'apple' }),
        'a mark': ({ shared, item }) => boris.update(shared, item, { isPurchased: false }),
        'a removed item': ({ shared, item }) => boris.removeItem(shared, item),
        'a publication': ({ draft }) => boris.publish(draft),
        'a completion': ({ shared }) => boris.complete(shared),
        'a deleted list': ({ shared }) => boris.deleteList(shared),
      };

    describe.each(Object.entries(departures))('%s', (_departure, depart) => {
      it.each(Object.entries(writes))('refuses %s that waited behind it', async (_name, write) => {
        const home = await household();
        const consent = await consentOf(() => depart());
        const journal = (await h.eventsOf(home.family)).length;
        const [gone, late] = await h.inOrder(
          'families',
          home.family,
          () => depart(consent),
          () => write(home)
        );
        expect([gone.status, late.status]).toEqual([200, 404]);
        const lists = (await anna.lists()).body.lists as { id: string }[];
        expect(lists.map(({ id }) => id).sort()).toEqual([home.annas, home.shared].sort());
        const { list } = (await anna.list(home.shared)).body;
        expect(list.state).toBe('published');
        expect(list.items.map((item: { isPurchased: boolean }) => item.isPurchased)).toEqual([
          true,
          false,
        ]);
        expect(await h.eventsOf(home.family)).toHaveLength(journal + 1);
      });

      it('keeps a write that was first, and then passes', async () => {
        const home = await household();
        const consent = await consentOf(() => depart());
        const [kept, gone] = await h.inOrder(
          'families',
          home.family,
          () => boris.add(home.shared, { productId: 'apple' }),
          () => depart(consent)
        );
        expect([kept.status, gone.status]).toEqual([200, 200]);
        expect((await anna.list(home.shared)).body.list.items).toHaveLength(3);
      });
    });

    it('reads the membership again after the wait, whoever removed it', async () => {
      const home = await household();
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      // Not the service: a statement that deletes the membership while the write already waits.
      const removal = h.db.$transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM family_members WHERE "userId" = 'boris'`;
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const late = boris.add(home.shared, { productId: 'apple' });
      await h.waitForLocks(1);
      release.resolve();
      await removal;
      expect((await late).status).toBe(404);
      expect((await anna.list(home.shared)).body.list.items).toHaveLength(2);
    });

    it('does not deadlock a removal with the deletion of the organizer, in both orders', async () => {
      const order = [
        () => anna.remove('boris', removal),
        () => anna.deleteAccount(deletion),
      ] as const;
      let removal: string;
      let deletion: string;
      for (const reversed of [false, true]) {
        await h.seedPeople();
        const { family } = await household();
        removal = await consentOf(() => anna.remove('boris'));
        deletion = await consentOf(() => anna.deleteAccount());
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const [first, second] = await h.inOrder(
          'families',
          family,
          order[reversed ? 1 : 0],
          order[reversed ? 0 : 1]
        );
        // Either way the second one is asked again or refused, never failed.
        expect(first.status).toBe(200);
        expect(second.status).toBe(reversed ? 404 : 409);
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      }
    });
  });

  it('runs a removal and the deletion by the removed member without a deadlock, in both orders', async () => {
    for (const deletionFirst of [false, true]) {
      await h.seedPeople();
      const { family } = await household();
      const removal = await consentOf(() => anna.remove('boris'));
      const deletion = await consentOf(() => boris.deleteAccount());
      const queue = [() => anna.remove('boris', removal), () => boris.deleteAccount(deletion)];
      if (deletionFirst) queue.reverse();
      const queries = vi.spyOn(pg.Client.prototype, 'query');
      const [first, second] = await h.inOrder('families', family, ...queue);
      const begun = queries.mock.calls.filter((call) =>
        /"BEGIN/.test(JSON.stringify(call[0]))
      ).length;
      queries.mockRestore();
      expect([first.status, second.status]).toEqual(deletionFirst ? [200, 404] : [200, 409]);
      // The holder and the two requests. A deadlock would be repeated and hidden by a fourth one.
      expect(begun).toBe(3);
    }
  });

  // Every other decision that follows a lock: what changed while the request waited is seen.
  describe('a request that waited is judged by what is true after the wait', () => {
    type Ids = { shared: string; item: string };
    const leave = {
      ask: () => anna.leave(),
      run: (_ids: Ids, consent?: string) => anna.leave(consent),
    };
    const remove = {
      ask: () => anna.remove('boris'),
      run: (_ids: Ids, consent?: string) => anna.remove('boris', consent),
    };
    const apple = { productId: 'apple' };
    type Rival = {
      ask?: () => Promise<Answer>;
      run: (ids: Ids, consent?: string) => Promise<Answer>;
    };
    it.each([
      ['invites once the organizer', leave, () => boris.invite(), 200, undefined],
      ['revokes once the organizer', leave, () => boris.revoke(), 200, undefined],
      ['does not invite once removed', remove, () => boris.invite(), 404, 'FAMILY_NOT_FOUND'],
      ['does not revoke once removed', remove, () => boris.revoke(), 404, 'FAMILY_NOT_FOUND'],
      [
        'adds nothing to a deleted list',
        { run: ({ shared }: Ids) => anna.deleteList(shared) },
        ({ shared }: Ids) => boris.add(shared, apple),
        404,
        'FAMILY_NOT_FOUND',
      ],
      [
        'adds nothing to a completed list',
        { run: ({ shared }: Ids) => anna.complete(shared) },
        ({ shared }: Ids) => boris.add(shared, apple),
        409,
        'LIST_COMPLETED',
      ],
      [
        'marks no removed item',
        { run: ({ shared, item }: Ids) => anna.removeItem(shared, item) },
        ({ shared, item }: Ids) => boris.update(shared, item, { isPurchased: false }),
        404,
        'FAMILY_NOT_FOUND',
      ],
    ] as [string, Rival, (ids: Ids) => Promise<Answer>, number, string | undefined][])(
      '%s',
      async (_name, rival, act, status, code) => {
        const { family, ...ids } = await household();
        const consent = rival.ask && (await consentOf(rival.ask));
        const [first, second] = await h.inOrder(
          'families',
          family,
          () => rival.run(ids, consent),
          () => act(ids)
        );
        expect(first.status).toBe(200);
        expect([second.status, second.body.code]).toEqual([status, code]);
      }
    );

    /** Makes a change in a transaction that ends only after `run` has begun to wait for it. */
    async function whileWaiting<T>(change: string, run: () => Promise<T>): Promise<T> {
      const changed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rival = h.db.$transaction(
        async (tx) => {
          expect(await tx.$executeRawUnsafe(change)).toBe(1);
          changed.resolve();
          await release.promise;
        },
        { timeout: 30_000 }
      );
      await Promise.race([changed.promise, rival]);
      const running = run();
      try {
        await h.waitForLocks(1);
      } finally {
        release.resolve();
        await rival;
      }
      return running;
    }

    it('adds no product that was closed, and no variant that moved', async () => {
      await makeFamily('anna');
      const listId = await makeList('anna', 'Общий', ['plum']);
      const closed = await whileWaiting(
        `UPDATE products SET "isGlobal" = false WHERE id = 'apple'`,
        () => anna.add(listId, apple)
      );
      expect(closed.body.code).toBe('PRODUCT_NOT_FOUND');
      const moved = await whileWaiting(
        `UPDATE product_variants SET "productId" = 'plum' WHERE id = 'conference'`,
        () => anna.add(listId, { productId: 'pear', variantId: 'conference' })
      );
      expect(moved.body.code).toBe('VARIANT_MISMATCH');
      expect(await h.db.familyItem.count()).toBe(1);
    });

    it('starts no family for a person who became a guest, nor a second one', async () => {
      const guest = await whileWaiting(`UPDATE users SET "isGuest" = true WHERE id = 'dora'`, () =>
        familyApi('dora').create()
      );
      expect(guest.body.code).toBe('GUEST_ACCOUNT');
      await makeFamily('anna');
      const { token } = (await anna.invite()).body;
      const [joined, created] = await h.inOrder(
        'users',
        'boris',
        () => boris.join(token),
        () => boris.create()
      );
      expect([joined.status, created.body.code]).toEqual([200, 'ALREADY_MEMBER']);
    });

    it('deletes no user for an administrator who is none any more', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const change of [`role = 'USER'`, `"isGuest" = true`]) {
        await h.seedPeople();
        const refused = await whileWaiting(`UPDATE users SET ${change} WHERE id = 'admin'`, () =>
          admin.deleteUser('dora')
        );
        expect(refused.status).toBe(401);
        expect(await h.db.user.count({ where: { id: 'dora' } })).toBe(1);
      }
      spy.mockRestore();
    });

    it('deletes no account whose password, confirmation or guest state changed', async () => {
      const own = await whileWaiting(`UPDATE users SET password = 'other' WHERE id = 'carl'`, () =>
        carl.deleteAccount()
      );
      expect(own.status).not.toBe(200);
      const { undoRegistration } = await import('@/lib/registration-undo');
      await h.db.user.update({ where: { id: 'boris' }, data: { emailVerified: null } });
      expect(
        await whileWaiting(`UPDATE users SET "emailVerified" = now() WHERE id = 'boris'`, () =>
          undoRegistration('boris')
        )
      ).toBe('kept');
      const { cleanupInactiveGuests } = await import('@/lib/guest-cleanup');
      await h.db.user.update({
        where: { id: 'dora' },
        data: { isGuest: true, guestLastActiveAt: new Date('2020-01-01') },
      });
      const cleaned = await whileWaiting(
        `UPDATE users SET "isGuest" = false WHERE id = 'dora'`,
        () => cleanupInactiveGuests({ inactiveDays: 30 })
      );
      expect(cleaned.deletedCount).toBe(0);
      expect(await h.db.user.count({ where: { id: { in: ['boris', 'carl', 'dora'] } } })).toBe(3);
    });
  });

  // N1 of the review: a tab opened before a departure names a membership that is over.
  describe('a request that names a former membership', () => {
    it('is refused by every route, also about what the present one may see', async () => {
      const { family, shared, item } = await household();
      const old = (await boris.family()).body.family.membership;
      await boris.leave(await consentOf(() => boris.leave()));
      await boris.join((await anna.invite()).body.token);
      // The same family, joined again; and he leads it, so no refusal is about the organizer.
      await h.db.$executeRaw`
        UPDATE family_members SET "joinedAt" = "joinedAt" + interval '1 hour' WHERE "userId" = 'anna'`;
      const present = (await boris.family()).body.family.membership;
      expect([present.split(':')[0], present === old]).toEqual([family, false]);

      const calls: Record<string, (api: typeof boris) => Promise<Answer>> = {
        search: (api) => api.search('apple'),
        'empty search': (api) => api.search(''),
        lists: (api) => api.lists(),
        list: (api) => api.list(shared),
        newList: (api) => api.newList('X'),
        add: (api) => api.add(shared, { productId: 'apple' }),
        update: (api) => api.update(shared, item, { isPurchased: false }),
        removeItem: (api) => api.removeItem(shared, item),
        complete: (api) => api.complete(shared),
        again: (api) => api.again(shared),
        publish: (api) => api.publish(shared),
        deleteList: (api) => api.deleteList(shared),
        invite: (api) => api.invite(),
        revoke: (api) => api.revoke(),
        remove: (api) => api.remove('anna'),
        leave: (api) => api.leave(),
      };
      const answers: Record<string, unknown> = {};
      for (const [name, call] of Object.entries(calls)) {
        const before = await h.stateOf();
        const { status, body } = await call(familyApi('boris', old));
        answers[name] = [status, body.code];
        expect([name, await h.stateOf()]).toEqual([name, before]);
      }
      expect(answers).toEqual(
        Object.fromEntries(Object.keys(calls).map((name) => [name, [404, 'FAMILY_NOT_FOUND']]))
      );
      // The present one is served, so the refusals are about the membership and nothing else.
      const now = familyApi('boris', present);
      expect((await now.search('apple')).body.products[0]).toMatchObject({ id: 'apple' });
      expect((await now.list(shared)).status).toBe(200);
    });

    it('gets no search result when the membership ended while the search waited', async () => {
      await makeFamily('anna', 'boris');
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rival = h.db.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE products IN ACCESS EXCLUSIVE MODE`;
          await tx.$executeRaw`DELETE FROM family_members WHERE "userId" = 'boris'`;
          locked.resolve();
          await release.promise;
        },
        { timeout: 30_000 }
      );
      await Promise.race([locked.promise, rival]);
      const search = boris.search('apple');
      try {
        await h.waitForLocks(1);
      } finally {
        release.resolve();
        await rival;
      }
      const { status, body } = await search;
      expect([status, body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
    });
  });

  // Until PR C the family got null for an own photo; now it gets the path, which only present
  // members can open (journal.integration.test.ts).
  describe('an own photo', () => {
    type Picture = { id: string; image: string | null };
    const GOOGLE = 'https://lh3.googleusercontent.com/a/carl=s96-c';

    it('is in the answers of the family for a present member; other pictures stay', async () => {
      const keep = async (name: string, answer: Promise<Answer>) => {
        const { status, body } = await answer;
        expect([name, status]).toEqual([name, 200]);
        return body as Awaited<ReturnType<typeof anna.family>>['body'];
      };
      const photos = { anna: await h.givePhoto('anna'), boris: await h.givePhoto('boris') };
      await h.db.user.update({ where: { id: 'carl' }, data: { image: GOOGLE } });
      await keep('create', anna.create());
      for (const [name, api] of [
        ['boris', boris],
        ['carl', carl],
        ['dora', familyApi('dora')],
      ] as const) {
        await keep(`join ${name}`, api.join((await anna.invite()).body.token));
      }
      // anna wrote it, everybody with a picture bought from it, and boris completed it.
      const listId = await makeList('anna', 'Общий', ['apple', 'pear', 'plum', 'cherry']);
      const { items } = (await anna.list(listId)).body.list;
      const buyers = [anna, boris, carl, familyApi('dora')];
      for (const [index, buyer] of buyers.entries()) {
        await buyer.update(listId, items[index].id, { isPurchased: true });
      }
      await boris.complete(listId);

      const pictures = { ...photos, carl: GOOGLE, dora: '/avatars/dora.webp' };
      for (const [reader, api] of [
        ['anna', anna],
        ['boris', boris],
        ['carl', carl],
      ] as const) {
        const { family } = await keep(`family of ${reader}`, api.family());
        const { lists } = await keep(`lists of ${reader}`, api.lists());
        const { list } = await keep(`list of ${reader}`, api.list(listId));
        const shown = (people: Picture[]) =>
          Object.fromEntries(people.map(({ id, image }) => [id, image]));
        expect(shown(family.members)).toEqual(pictures);
        expect(shown(list.buyers)).toEqual(pictures);
        expect(lists[0].author).toEqual({ id: 'anna', name: 'Anna', image: photos.anna });
        expect(list.author).toEqual({ id: 'anna', name: 'Anna', image: photos.anna });
        expect(list.completedBy).toEqual({ id: 'boris', name: 'Boris', image: photos.boris });
      }

      // The same people after they left: the names stay, the pictures do not.
      for (const api of [boris, carl]) await api.leave(await consentOf(() => api.leave()));
      const { list } = (await anna.list(listId)).body;
      expect(
        Object.fromEntries(list.buyers.map((buyer: Picture) => [buyer.id, buyer.image]))
      ).toEqual({ ...pictures, boris: null, carl: null });
      expect(list.completedBy).toEqual({ id: 'boris', name: 'Boris', image: null });
    });

    it.each([
      ['by its owner', (consent?: unknown) => boris.deleteAccount(consent)],
      ['by an administrator', (consent?: unknown) => admin.deleteUser('boris', consent)],
    ])('goes with the account deleted %s, and only with the consent', async (_name, remove) => {
      await makeFamily('anna', 'boris');
      await h.givePhoto('anna');
      const image = await h.givePhoto('boris');
      // `refusedWithoutChange` compares every row of every table, the photo with them.
      const { status, body } = await refusedWithoutChange('CONSENT_REQUIRED', () => remove());
      expect(status).toBe(409);
      expect(isPhotoPath(JSON.stringify(body))).toBe(false);
      expect(await h.db.userAvatarPhoto.count({ where: { userId: 'boris' } })).toBe(1);
      expect(await h.db.user.findUnique({ where: { id: 'boris' } })).toMatchObject({ image });

      expect((await remove(body.consent)).status).toBe(200);
      const left = await h.db.userAvatarPhoto.findMany({ select: { userId: true } });
      expect(left).toEqual([{ userId: 'anna' }]);
      expect(await h.db.user.count({ where: { id: 'boris' } })).toBe(0);
    });
  });

  describe('the deletion of an account against a creation or a join (AC-3)', () => {
    const deletions = {
      own: () => boris.deleteAccount(),
      'by an administrator': () => admin.deleteUser('boris'),
    };
    it.each(Object.entries(deletions))('%s: the second one is refused', async (_name, remove) => {
      for (const enter of ['create', 'join'] as const) {
        for (const deletionFirst of [true, false]) {
          await h.seedPeople();
          await makeFamily('anna');
          const { token } = (await anna.invite()).body;
          const queue = [
            remove,
            () => (enter === 'create' ? boris.create('Новая') : boris.join(token)),
          ];
          if (!deletionFirst) queue.reverse();
          const [first, second] = await h.inOrder('users', 'boris', ...queue);
          expect(first.status).toBe(200);
          const members = await h.db.familyMember.findMany({ select: { userId: true } });
          const alive = await h.db.user.count({ where: { id: 'boris' } });
          if (deletionFirst) {
            expect([second.status, alive]).toEqual([404, 0]);
            expect(members).toEqual([{ userId: 'anna' }]);
            // A refused join has not used the invitation up.
            expect((await carl.join(token)).status).toBe(200);
          } else {
            expect([second.status, second.body.code, alive]).toEqual([409, 'CONSENT_REQUIRED', 1]);
            expect(members).toHaveLength(2);
          }
        }
      }
    });
  });

  describe('the undo of a registration (AC-3)', () => {
    it.each([true, false])('with a confirmation in between: %s', async (confirmed) => {
      const tokens: string[] = [];
      const firstMail = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      mail.send = async (sent) => {
        tokens.push((sent as unknown as { token: string }).token);
        if (tokens.length > 1) return;
        reached.resolve();
        await firstMail.promise;
      };
      const email = 'newcomer@example.test';
      const { POST: register } = await import('@/app/api/auth/register/route');
      const { POST: resend } = await import('@/app/api/auth/resend/route');
      const { GET: verify } = await import('@/app/api/auth/verify/route');
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const registration = register(request('POST', { email, password: PASSWORD, name: 'New' }));
      await reached.promise;
      const { id } = await h.db.user.findUniqueOrThrow({ where: { email } });

      if (confirmed) {
        await resend(request('POST', { email }));
        await verify(
          request('GET', undefined, {
            path: `/api/auth/verify?token=${tokens[1]}&email=${encodeURIComponent(email)}`,
          })
        );
        const newcomer = familyApi(id);
        expect((await newcomer.create('Наша')).status).toBe(200);
        await makeList(id, 'Первый', ['apple']);
      }
      const before = await h.stateOf();
      firstMail.reject(new Error('mail failed'));
      expect((await registration).status).toBe(503);
      spy.mockRestore();
      const after = await h.stateOf();
      if (confirmed) {
        expect(after).toEqual(before);
      } else {
        expect(after.users.some((user) => user.id === id)).toBe(false);
        expect(after.email_verification_tokens).toEqual([]);
        expect(after.users).toHaveLength(before.users.length - 1);
      }
    });
  });

  // INV-5, AC-11: every way to delete a user, for a member who is the last one or not, with the
  // switch on and off, alone and against a join or a departure in both orders.
  describe('no deletion of a user takes family data without a consent (AC-11)', () => {
    type Result = 'deleted' | 'refused';
    const byApi = async (run: Promise<Answer>): Promise<Result> => {
      const { status, body } = await run;
      if (status === 200) return 'deleted';
      expect([status, body.code]).toEqual([409, 'CONSENT_REQUIRED']);
      return 'refused';
    };
    const paths: Record<
      string,
      { ask?: () => Promise<Answer>; run: (consent?: string) => Promise<Result> }
    > = {
      'own deletion': {
        ask: () => boris.deleteAccount(),
        run: (consent) => byApi(boris.deleteAccount(consent)),
      },
      administrator: {
        ask: () => admin.deleteUser('boris'),
        run: (consent) => byApi(admin.deleteUser('boris', consent)),
      },
      'undo of a registration': {
        run: async () => {
          const { undoRegistration } = await import('@/lib/registration-undo');
          return (await undoRegistration('boris')) === 'removed' ? 'deleted' : 'refused';
        },
      },
      'guest cleanup': {
        run: async () => {
          const { cleanupInactiveGuests } = await import('@/lib/guest-cleanup');
          const result = await cleanupInactiveGuests({ inactiveDays: 30 });
          // The other forgotten guest goes in every case.
          expect(await h.db.user.count({ where: { id: 'dora' } })).toBe(0);
          return result.refusedCount ? 'refused' : 'deleted';
        },
      },
      'plain SQL': {
        run: async () => {
          try {
            await h.db.$executeRaw`DELETE FROM users WHERE id = 'boris'`;
            return 'deleted';
          } catch (error) {
            expect(JSON.stringify((error as { meta?: unknown }).meta)).toMatch(
              /23503|foreign key/i
            );
            return 'refused';
          }
        },
      },
    };

    const cells = [true, false].flatMap((last) =>
      Object.keys(paths).flatMap((path) =>
        ['1', '0'].flatMap((flag) =>
          ['alone', 'join first', 'join second', 'leaving first', 'leaving second'].map(
            (rival) => ({ last, path, flag, rival })
          )
        )
      )
    );
    it.each(cells)('last member: $last, $path, switch $flag, $rival', async (cell) => {
      const family = await (cell.last ? makeFamily('boris') : makeFamily('anna', 'boris'));
      await makeList('boris', 'Черновик', ['apple'], { publish: false });
      const shared = await makeList('boris', 'Общий', ['plum']);
      await h.familyProduct(family);
      const { token } = (await familyApi(cell.last ? 'boris' : 'anna').invite()).body;
      const path = paths[cell.path];
      const consent = path.ask && (await consentOf(path.ask));
      const leaver = cell.last ? 'boris' : 'anna';
      const leaving = await consentOf(() => familyApi(leaver).leave());
      // The state each path looks for: a guest nobody has seen for long, an unconfirmed address.
      if (cell.path === 'guest cleanup') {
        await h.db.user.updateMany({
          where: { id: { in: ['boris', 'dora'] } },
          data: { isGuest: true, guestLastActiveAt: new Date('2020-01-01') },
        });
      }
      if (cell.path === 'undo of a registration') {
        await h.db.user.update({ where: { id: 'boris' }, data: { emailVerified: null } });
      }

      const { joinFamily, leaveFamily } = await import('./membership');
      // With the switch off no route starts these: they are requests that began before the change.
      const rival = async () => {
        await (cell.rival.startsWith('join')
          ? joinFamily('carl', token)
          : leaveFamily({ userId: leaver }, leaving));
        return 'done' as const;
      };
      const before = h.familyOf(await h.stateOf());
      vi.stubEnv('FAMILY_LISTS_ENABLED', cell.flag);

      const deletion = () => path.run(consent);
      const outcome = async (run: () => Promise<Result | 'done'>) =>
        run().catch((error: { code?: string }) => {
          if (typeof error.code !== 'string') throw error;
          return error.code;
        });
      const first = cell.rival.endsWith('first');
      let result: string;
      let other: string | undefined;
      if (cell.rival === 'alone') result = await outcome(deletion);
      else {
        const answers = await h.inOrder(
          'families',
          family,
          () => outcome(first ? rival : deletion),
          () => outcome(first ? deletion : rival)
        );
        [result, other] = first ? [answers[1], answers[0]] : answers;
      }
      const after = h.familyOf(await h.stateOf());
      const ids = (table: string) => after[table].map(({ id }) => id).sort();
      const members = after.family_members.map(({ userId }) => userId).sort();
      const alive = await h.db.user.count({ where: { id: 'boris' } });
      const asks = consent !== undefined;

      // boris has left on his own before the deletion: he is a person without a family now. The
      // old consent is refused, and the paths without a question delete him as today.
      if (cell.last && cell.rival === 'leaving first') {
        expect([other, result, alive]).toEqual(
          asks ? ['done', 'refused', 1] : ['done', 'deleted', 0]
        );
        expect(Object.values(after).flat()).toEqual([]);
        return;
      }
      // The right consent: the question still holds when the deletion gets its turn. A join or a
      // departure before it changes whether the family ends, except that a third member does not.
      const holds =
        cell.rival === 'alone' ||
        cell.rival.endsWith('second') ||
        (cell.rival === 'join first' && !cell.last);
      if (asks && holds) {
        expect([result, alive]).toEqual(['deleted', 0]);
        expect(other).toBe(
          {
            alone: undefined,
            'join first': 'done',
            'join second': 'INVITATION_INVALID',
            'leaving first': 'done',
            'leaving second': cell.last ? 'FAMILY_NOT_FOUND' : 'CONSENT_REQUIRED',
          }[cell.rival]
        );
        // Exactly the named rows are gone.
        if (cell.last) return expect(Object.values(after).flat()).toEqual([]);
        expect(members).toEqual(cell.rival === 'join first' ? ['anna', 'carl'] : ['anna']);
        expect(ids('family_lists')).toEqual([shared]);
        expect(after.family_items).toEqual(
          before.family_items
            .filter(({ listId }) => listId === shared)
            .map((item) => ({ ...item, addedById: null }))
        );
        expect(after.products).toEqual(before.products);
        return;
      }

      // Every other cell: the user stays and zero family rows are lost, whatever the rival did.
      expect([result, alive]).toEqual(['refused', 1]);
      expect(other).toBe(cell.rival === 'alone' ? undefined : 'done');
      if (cell.last && cell.rival === 'leaving second') {
        // boris agreed to that himself, in the request after the refused deletion.
        return expect(Object.values(after).flat()).toEqual([]);
      }
      expect(members).toEqual([
        ...(cell.last || cell.rival.startsWith('leaving') ? [] : ['anna']),
        'boris',
        ...(cell.rival.startsWith('join') ? ['carl'] : []),
      ]);
      for (const table of ['family_lists', 'family_items', 'products']) {
        expect(after[table]).toEqual(before[table]);
      }
      for (const event of before.family_events) expect(after.family_events).toContainEqual(event);
      if (cell.rival === 'alone') expect(after).toEqual(before);
    });
  });
});
