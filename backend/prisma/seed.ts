// Order matters: the module hook and the shifted clock come before any
// server module, so the services and the Prisma client see both.
import './seed/resolve-ts';
import { realNow, setNow, useRealClock } from './seed/clock';
import 'dotenv/config';
import { TZDate } from '@date-fns/tz';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import type { SignUpLanguage } from '../src/auth/default-categories';
import { CategoryService } from '../src/category/category.service';
import { FriendRequestsService } from '../src/friends/friend-requests.service';
import { FriendsService } from '../src/friends/friends.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { ProfileService } from '../src/profile/profile.service';
import { StatsService } from '../src/stats/stats.service';
import { StreakGoalsService } from '../src/streak-goals/streak-goals.service';
import { TaskService } from '../src/task/task.service';
import { TutorialService } from '../src/tutorial/tutorial.service';
import { levelForXp } from '../src/xp/xp.logic';

/*
 * Sample data: four made-up accounts with a few weeks of use behind them.
 * Run from backend/: `pnpm db:seed`
 * (that is `prisma db seed --config prisma7.config.ts`).
 *
 * How the data is made. Nothing is written to the tables by hand: the script
 * starts the server's own AppModule (NestFactory.createApplicationContext)
 * and calls the same services the controllers call - sign-up, tasks,
 * categories, quit streaks, friends, showcase, tutorial. The history of the
 * last five weeks is replayed event by event with a shifted clock
 * (seed/clock.ts): before each event "now" is set to the moment the user did
 * it. Every row therefore gets its date from that moment, including the
 * @default(now()) and @updatedAt fields, which Prisma 7 fills in on the
 * client side; and XP, streak multipliers, full days and weeks, badges,
 * levels and quit-streak payouts are all computed by the system itself.
 * The check at the end proves it: no row of these accounts may carry the
 * time the script ran, and every account's XP must add up.
 *
 * The history is relative to the day the seed runs and ends yesterday, so
 * the streaks are current whenever it is run.
 *
 * Re-running is safe: first the four accounts below (found by e-mail) are
 * removed with everything they own, then made again. Other accounts are not
 * touched, except that a friendship of theirs with one of these goes too.
 */

const TIMEZONE = 'Europe/Warsaw';
const PASSWORD = 'Haslo1234!';

const ACCOUNTS = {
  ola: { email: 'ola@example.com', username: 'Ola', language: 'pl' },
  kuba: { email: 'kuba@example.com', username: 'Kuba', language: 'pl' },
  marta: { email: 'marta@example.com', username: 'Marta', language: 'pl' },
  zosia: { email: 'zosia@example.com', username: 'Zosia', language: 'en' },
} satisfies Record<
  string,
  { email: string; username: string; language: SignUpLanguage }
>;
type Account = keyof typeof ACCOUNTS;
const EMAILS = Object.values(ACCOUNTS).map((account) => account.email);

// ------------------------------------------------------------------ time

/** Today's local date, "yyyy-MM-dd". */
function localToday(): string {
  const now = new TZDate(realNow(), TIMEZONE);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const TODAY = localToday();

/** The local date `offset` days from today (negative: the past). */
function day(offset: number): string {
  const [y, m, d] = TODAY.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
}

/** Days from today back to the Monday of this week (0 on a Monday). */
const DAYS_SINCE_MONDAY = (new Date(`${TODAY}T12:00:00Z`).getUTCDay() + 6) % 7;

/** A day of a week: `weeksAgo` 0 is this week, weekday 0 is Monday. */
function weekDay(weeksAgo: number, weekday: number): number {
  return -DAYS_SINCE_MONDAY - 7 * weeksAgo + weekday;
}

/** A local Europe/Warsaw moment. */
function at(date: string, time: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new TZDate(y, m - 1, d, hh, mm, 0, 0, TIMEZONE).getTime();
}

/** A fixed pseudo-random sequence (mulberry32): every run is the same. */
function sequence(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = sequence(20261220);

/** "HH:mm" moved later by 0..spread minutes, so days do not look copied. */
function jitter(time: string, spread: number): string {
  const [hh, mm] = time.split(':').map(Number);
  const total = hh * 60 + mm + Math.floor(random() * (spread + 1));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

// ------------------------------------------------------------------ events

type SeedEvent = { at: number; label: string; run: () => Promise<unknown> };
const events: SeedEvent[] = [];

/** One thing a user does, `offset` days from today at local `time`. */
function on(
  offset: number,
  time: string,
  label: string,
  run: () => Promise<unknown>,
): void {
  events.push({ at: at(day(offset), time), label, run });
}

// ------------------------------------------------------------------ main

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const prisma = app.get(PrismaService);
  const auth = app.get(AuthService);
  const tasks = app.get(TaskService);
  const categories = app.get(CategoryService);
  const streakGoals = app.get(StreakGoalsService);
  const friends = app.get(FriendsService);
  const requests = app.get(FriendRequestsService);
  const profile = app.get(ProfileService);
  const tutorial = app.get(TutorialService);
  const stats = app.get(StatsService);

  try {
    const removed = await removeSampleAccounts(prisma);
    console.log(`Usunięte wcześniejsze konta przykładowe: ${removed}`);

    // -------------------------------------------------------- helpers

    const ids = new Map<Account, string>();
    const id = (user: Account): string => {
      const found = ids.get(user);
      if (!found) throw new Error(`${user}: konto jeszcze nie istnieje`);
      return found;
    };

    const register = async (user: Account) => {
      const { email, username, language } = ACCOUNTS[user];
      await auth.register({
        email,
        username,
        password: PASSWORD,
        timezone: TIMEZONE,
        language,
      });
      const created = await prisma.user.findUniqueOrThrow({
        where: { email },
        select: { id: true },
      });
      ids.set(user, created.id);
    };

    const taskId = async (user: Account, title: string) =>
      (
        await prisma.task.findFirstOrThrow({
          where: { userId: id(user), title },
          select: { id: true },
        })
      ).id;
    const complete = async (user: Account, title: string) =>
      tasks.update(id(user), await taskId(user, title), {
        status: 'COMPLETED',
      });
    const progress = async (user: Account, title: string, value: number) =>
      tasks.update(id(user), await taskId(user, title), {
        progressCurrent: value,
      });
    // Opening the app syncs the quit streaks (the tab layout does it).
    const openApp = (user: Account) => streakGoals.sync(id(user));
    const relapse = (user: Account, name: string) => async () => {
      await openApp(user);
      const goal = await prisma.streakGoal.findFirstOrThrow({
        where: { userId: id(user), name },
        select: { id: true },
      });
      await streakGoals.relapse(id(user), goal.id);
    };
    // The sender types in the friend code of the other user.
    const invite = async (from: Account, to: Account) => {
      const { code } = await friends.getCode(id(to));
      await requests.send(id(from), code);
    };
    const accept = async (user: Account, from: Account) => {
      const request = await prisma.friendship.findFirstOrThrow({
        where: {
          requesterId: id(from),
          addresseeId: id(user),
          status: 'PENDING',
        },
        select: { id: true },
      });
      await requests.accept(id(user), request.id);
    };
    const ownCategory = async (
      user: Account,
      category: Parameters<CategoryService['create']>[1],
      taskList: Omit<Parameters<TaskService['create']>[1], 'categoryId'>[],
    ) => {
      const created = await categories.create(id(user), category);
      for (const task of taskList) {
        await tasks.create(id(user), { ...task, categoryId: created.id });
      }
    };

    // -------------------------------------------------------- daily tasks

    // The example tasks every Polish account gets at sign-up.
    const DOG = 'Wyprowadź psa'; // DAILY, progress 0..3
    const PILLS = 'Weź tabletki'; // DAILY
    const LAUNDRY = 'Zrób pranie'; // WEEKLY
    const SHOPPING = 'Zrób zakupy'; // WEEKLY
    const GYM = 'Idź na siłownię'; // WEEKLY, progress 0..3

    /**
     * One day of daily tasks: F - all done (dog 3/3 and pills, a full day),
     * P - pills only, p1/p2 - pills and dog 1/3 or 2/3, D - dog 3/3 only,
     * 0 - the app opened in the evening, nothing done.
     */
    function dailyDay(user: Account, offset: number, kind: string): void {
      const visit = kind === '0' ? jitter('20:00', 60) : jitter('07:00', 15);
      on(offset, visit, `${user}: wejście`, () => openApp(user));
      if (kind === '0') return;

      const walks = { F: 3, D: 3, p2: 2, p1: 1 }[kind] ?? 0;
      const times = [
        jitter('07:30', 25),
        jitter('12:40', 80),
        jitter('18:30', 90),
      ];
      for (let i = 0; i < walks; i++) {
        on(offset, times[i], `${user}: pies ${i + 1}/3`, () =>
          progress(user, DOG, i + 1),
        );
      }
      if (kind !== 'D') {
        on(offset, jitter('07:58', 30), `${user}: tabletki`, () =>
          complete(user, PILLS),
        );
      }
    }

    /** Weekly tasks by real weeks; a day not yet over is left out. */
    function weekly(
      user: Account,
      entries: [
        weeksAgo: number,
        weekday: number,
        time: string,
        run: () => Promise<unknown>,
      ][],
    ): void {
      for (const [weeksAgo, weekday, time, run] of entries) {
        const offset = weekDay(weeksAgo, weekday);
        if (offset < 0) on(offset, time, `${user}: tygodniowe`, run);
      }
    }

    // -------------------------------------------------------- Ola
    // The most active: five weeks, a running streak, badges, a showcase,
    // two quit streaks, her own category with a progress task.

    on(-36, '18:30', 'Ola: rejestracja', () => register('ola'));
    on(-36, '18:42', 'Ola: samouczek', () => tutorial.complete(id('ola')));

    // Days -35..-1, oldest first.
    const olaDays = [
      'P',
      'F',
      'P', // -35..-33
      'F',
      'F',
      'F',
      'F',
      'F',
      'F',
      'F',
      'F',
      'F',
      'F',
      'F',
      'F', // -32..-21
      'p2',
      '0',
      'F',
      'F',
      '0',
      'F',
      'F',
      'p1',
      'D',
      'F',
      'F',
      'F',
      '0',
      'F',
      '0', // -20..-6
      'F',
      'F',
      'F',
      'F',
      'F', // -5..-1: the current streak
    ];
    olaDays.forEach((kind, i) => dailyDay('ola', i - olaDays.length, kind));

    weekly('ola', [
      [4, 0, '18:10', () => progress('ola', GYM, 1)],
      [4, 1, '19:30', () => complete('ola', LAUNDRY)],
      [4, 2, '18:05', () => progress('ola', GYM, 2)],
      [4, 4, '17:40', () => progress('ola', GYM, 3)],
      [4, 5, '11:15', () => complete('ola', SHOPPING)],
      // A busy week: one visit to the gym, the rest left undone.
      [3, 2, '18:20', () => progress('ola', GYM, 1)],
      [2, 0, '18:00', () => progress('ola', GYM, 1)],
      [2, 1, '19:45', () => complete('ola', LAUNDRY)],
      [2, 2, '18:10', () => progress('ola', GYM, 2)],
      [2, 3, '17:30', () => complete('ola', SHOPPING)],
      [2, 4, '17:50', () => progress('ola', GYM, 3)],
      [1, 0, '18:15', () => progress('ola', GYM, 1)],
      [1, 1, '19:20', () => complete('ola', LAUNDRY)],
      [1, 2, '18:00', () => progress('ola', GYM, 2)],
      [1, 4, '17:45', () => progress('ola', GYM, 3)],
      [1, 5, '10:50', () => complete('ola', SHOPPING)],
      [0, 0, '18:05', () => progress('ola', GYM, 1)],
      [0, 1, '19:35', () => complete('ola', LAUNDRY)],
      [0, 2, '18:15', () => progress('ola', GYM, 2)],
    ]);

    const SWEETS = 'Bez słodyczy';
    const PHONE = 'Bez telefonu po 22:00';
    on(-20, '18:00', 'Ola: ciąg słodycze', () =>
      streakGoals.create(id('ola'), { name: SWEETS }),
    );
    on(-17, '22:05', 'Ola: ciąg telefon', () =>
      streakGoals.create(id('ola'), { name: PHONE }),
    );
    on(-13, '23:50', 'Ola: potknięcie (słodycze)', relapse('ola', SWEETS));
    on(-11, '23:15', 'Ola: potknięcie (telefon)', relapse('ola', PHONE));
    on(-5, '23:55', 'Ola: potknięcie (telefon)', relapse('ola', PHONE));

    const READ = 'Przeczytaj 3 rozdziały';
    const FLASHCARDS = 'Powtórz fiszki z angielskiego';
    on(-4, '19:30', 'Ola: kategoria Nauka', () =>
      ownCategory('ola', { name: 'Nauka', icon: '📚', color: 'BLUE' }, [
        { title: READ, completionMode: 'PROGRESS', progressTarget: 3 },
        { title: 'Przygotuj prezentację na seminarium' },
        { title: FLASHCARDS },
      ]),
    );
    on(-2, '21:10', 'Ola: postęp 1/3', () => progress('ola', READ, 1));
    on(-1, '20:30', 'Ola: fiszki', () => complete('ola', FLASHCARDS));

    on(-3, '20:30', 'Ola: gablotka', () =>
      profile.setFavorites(id('ola'), {
        slots: [
          { badgeKey: 'daily_streak', tier: 'BRONZE' },
          { badgeKey: 'streak_days', tier: 'BRONZE' },
          { badgeKey: 'first_week', tier: 'BRONZE' },
        ],
      }),
    );

    // -------------------------------------------------------- Kuba
    // Moderately active: three weeks, gaps, one quit streak, own category.

    on(-21, '17:00', 'Kuba: rejestracja', () => register('kuba'));
    on(-21, '17:12', 'Kuba: samouczek', () => tutorial.complete(id('kuba')));

    // Days -20..-1, oldest first.
    const kubaDays = [
      'F',
      'F',
      'P',
      '0',
      'F',
      'p2',
      'F',
      'F',
      '0',
      'P',
      'F',
      'F',
      'D',
      '0',
      'F',
      'P',
      'F',
      'F',
      'p1',
      'F',
    ];
    kubaDays.forEach((kind, i) => dailyDay('kuba', i - kubaDays.length, kind));

    weekly('kuba', [
      [2, 1, '19:00', () => complete('kuba', LAUNDRY)],
      [2, 2, '18:30', () => progress('kuba', GYM, 1)],
      [1, 0, '18:40', () => progress('kuba', GYM, 1)],
      [1, 2, '18:40', () => progress('kuba', GYM, 2)],
      [1, 3, '17:00', () => complete('kuba', SHOPPING)],
      [0, 0, '20:00', () => complete('kuba', LAUNDRY)],
    ]);

    on(-12, '12:00', 'Kuba: ciąg', () =>
      streakGoals.create(id('kuba'), { name: 'Bez napojów gazowanych' }),
    );

    const CHORDS = 'Naucz się 3 nowych akordów';
    on(-10, '18:00', 'Kuba: kategoria Gitara', () =>
      ownCategory('kuba', { name: 'Gitara', icon: '🎸', color: 'ORANGE' }, [
        { title: CHORDS, completionMode: 'PROGRESS', progressTarget: 3 },
        { title: 'Nagraj krótki cover' },
      ]),
    );
    on(-8, '20:15', 'Kuba: akordy 1/3', () => progress('kuba', CHORDS, 1));
    on(-5, '20:40', 'Kuba: akordy 2/3', () => progress('kuba', CHORDS, 2));
    on(-2, '19:50', 'Kuba: akordy 3/3', () => progress('kuba', CHORDS, 3));

    // Ola types in Kuba's code; he accepts the next morning.
    on(-14, '20:15', 'Ola zaprasza Kubę', () => invite('ola', 'kuba'));
    on(-13, '07:50', 'Kuba przyjmuje', () => accept('kuba', 'ola'));

    // -------------------------------------------------------- Marta
    // A beginner: signed up three days ago, finished the tutorial.

    on(-3, '19:00', 'Marta: rejestracja', () => register('marta'));
    on(-3, '19:10', 'Marta: samouczek', () => tutorial.complete(id('marta')));
    dailyDay('marta', -2, 'F');
    dailyDay('marta', -1, 'P');
    on(-2, '20:00', 'Marta zaprasza Olę', () => invite('marta', 'ola'));
    on(-1, '07:45', 'Ola przyjmuje Martę', () => accept('ola', 'marta'));

    // -------------------------------------------------------- Zosia
    // A fresh account in English: example data only, tutorial not started,
    // and a friend request to Ola still waiting.

    on(-1, '21:30', 'Zosia: rejestracja', () => register('zosia'));
    on(-1, '21:40', 'Zosia zaprasza Olę', () => invite('zosia', 'ola'));

    // -------------------------------------------------------- replay

    events.sort((a, b) => a.at - b.at);
    const startedAt = realNow();
    if (events[events.length - 1].at >= startedAt) {
      throw new Error('Zdarzenie w przyszłości');
    }
    console.log(`Odtwarzanie ${events.length} zdarzeń od ${day(-36)}...`);
    for (const event of events) {
      setNow(event.at);
      try {
        await event.run();
      } catch (error) {
        console.error(
          `Błąd w zdarzeniu "${event.label}" (${new Date(event.at).toISOString()})`,
        );
        throw error;
      }
    }
    useRealClock();

    await checkDates(prisma, [...ids.values()], startedAt);

    // -------------------------------------------------------- summary

    console.log('Konto | poziom | XP | zadania | odznaki | znajomi');
    for (const user of Object.keys(ACCOUNTS) as Account[]) {
      const userId = id(user);
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { xpTotal: true, level: true },
      });
      const sum = await prisma.xpEvent.aggregate({
        where: { userId },
        _sum: { amount: true },
      });
      if (
        (sum._sum.amount ?? 0) !== row.xpTotal ||
        levelForXp(row.xpTotal) !== row.level
      ) {
        throw new Error(`${user}: XP lub poziom niezgodny ze zdarzeniami XP`);
      }
      const taskCount = await prisma.task.count({ where: { userId } });
      const badges = await prisma.userBadge.findMany({
        where: { userId },
        select: { badgeKey: true, tier: true },
        orderBy: { earnedAt: 'asc' },
      });
      const friendList = await friends.list(userId);
      console.log(
        `${ACCOUNTS[user].username} | ${row.level} | ${row.xpTotal} | ${taskCount} | ` +
          `${badges.map((b) => `${b.badgeKey}/${b.tier}`).join(', ') || '-'} | ` +
          `${friendList.map((f) => f.username).join(', ') || '-'}`,
      );
    }
    const olaStats = await stats.getStats(id('ola'));
    console.log(
      `Ola: seria dzienna ${olaStats.summary.currentStreak}, ` +
        `pełne dni ${olaStats.summary.fullDaysTotal}`,
    );
    console.log(`Hasło wszystkich kont: ${PASSWORD}`);
  } finally {
    await app.close();
  }
}

/**
 * Removes the sample accounts and all they own. Tasks and categories do not
 * cascade from a user, so they go first (subtasks before their parents); the
 * rest - completions, XP, badges, showcase, quit streaks, friendships,
 * reminders - cascades with the user.
 */
async function removeSampleAccounts(prisma: PrismaService): Promise<number> {
  const users = await prisma.user.findMany({
    where: { email: { in: EMAILS } },
    select: { id: true },
  });
  const userId = { in: users.map((user) => user.id) };
  await prisma.$transaction([
    prisma.task.deleteMany({ where: { userId, parentTaskId: { not: null } } }),
    prisma.task.deleteMany({ where: { userId } }),
    prisma.category.deleteMany({ where: { userId } }),
    prisma.user.deleteMany({ where: { id: userId } }),
  ]);
  return users.length;
}

/**
 * Every date of the sample accounts must come from the replayed history. A
 * row stamped at or after the start of the replay would mean a date filled
 * in by the database or the real clock, not by the shifted one; the streak
 * and full days would then be wrong, so the seed stops.
 */
async function checkDates(
  prisma: PrismaService,
  ids: string[],
  startedAt: number,
): Promise<void> {
  const gte = new Date(startedAt);
  const mine = { in: ids };
  const counts: Record<string, number> = {
    users: await prisma.user.count({
      where: { id: mine, OR: [{ createdAt: { gte } }, { updatedAt: { gte } }] },
    }),
    categories: await prisma.category.count({
      where: {
        userId: mine,
        OR: [{ createdAt: { gte } }, { updatedAt: { gte } }],
      },
    }),
    tasks: await prisma.task.count({
      where: {
        userId: mine,
        OR: [{ createdAt: { gte } }, { updatedAt: { gte } }],
      },
    }),
    task_completions: await prisma.taskCompletion.count({
      where: {
        task: { userId: mine },
        OR: [
          { createdAt: { gte } },
          { updatedAt: { gte } },
          { completedAt: { gte } },
          { firstCompletedAt: { gte } },
        ],
      },
    }),
    xp_events: await prisma.xpEvent.count({
      where: { userId: mine, createdAt: { gte } },
    }),
    user_badges: await prisma.userBadge.count({
      where: { userId: mine, earnedAt: { gte } },
    }),
    favorite_badges: await prisma.favoriteBadge.count({
      where: { userId: mine, createdAt: { gte } },
    }),
    completed_periods: await prisma.completedPeriod.count({
      where: { userId: mine, completedAt: { gte } },
    }),
    friendships: await prisma.friendship.count({
      where: {
        OR: [{ requesterId: mine }, { addresseeId: mine }],
        AND: [{ OR: [{ createdAt: { gte } }, { respondedAt: { gte } }] }],
      },
    }),
    streak_goals: await prisma.streakGoal.count({
      where: {
        userId: mine,
        OR: [{ createdAt: { gte } }, { startedAt: { gte } }],
      },
    }),
    streak_attempts: await prisma.streakAttempt.count({
      where: {
        goal: { userId: mine },
        OR: [{ startedAt: { gte } }, { endedAt: { gte } }],
      },
    }),
  };
  const wrong = Object.entries(counts).filter(([, n]) => n > 0);
  if (wrong.length > 0) {
    throw new Error(
      `Wiersze z bieżącą datą zamiast daty z historii: ${JSON.stringify(Object.fromEntries(wrong))}`,
    );
  }
  console.log(
    'Daty: wszystkie wiersze kont przykładowych pochodzą z historii.',
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
