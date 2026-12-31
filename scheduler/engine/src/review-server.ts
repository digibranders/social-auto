/**
 * The review queue as a small JSON service for the dashboard (which holds the signed-in session and adds the secret), listening on the local address only:
 *
 *   REVIEW_SECRET=... BRANDS_ROOT=brands node src/review-server.ts        (PORT defaults to 4012, HOST to 127.0.0.1)
 *
 *   GET  /review/posts?status=open|pending|held|approved|rejected|blocked|superseded|all     the queue, every brand (open = pending and held)
 *   GET  /review/posts/<versionId>                                                 one version with its evidence and history
 *   GET  /review/posts/<versionId>/image                                           the picture, for looking at (any status)
 *   GET  /review/posts/<versionId>/download                                        the picture, approved versions only
 *   POST /review/posts/<versionId>/approve   {"by":"..."}
 *   POST /review/posts/<versionId>/reject    {"by":"...","reason":"...","comment":"..."}
 *   POST /review/topics/<brand>/<week-NN.json>/<postId>/approve {"by":"..."}   approve every network's waiting picture of one topic
 *   GET  /review/brands/<brand>/facts      the facts found on the site; POST .../facts/<factId>/confirm|remove|restore {"by":"..."}
 *   GET  /review/copy                                                              the written posts waiting to be kept or dropped, before any picture is bought
 *   POST /review/copy/<brand>/<week-NN.json>/<postId>/keep|drop   {"by":"..."}
 *   PUT  /review/copy/<brand>/<week-NN.json>/<postId>/edit   {"by":"...","headline":"...","caption":"...","network":"linkedin"}   (network optional: the caption of that network; checked like the writer's own words; 422 when refused)
 *   POST /review/copy/<brand>/<week-NN.json>/close   {"by":"..."}   put a batch away without drawing it
 *   POST /review/copy/<brand>/<week-NN.json>/draw   {"by":"...","client":"name its channels are connected under (default: the site's name)"}   ask for the kept posts to be drawn (202 with a job; the same batch is only ever drawn once; after a failed draw, "retry":true draws only the kept posts that still have no picture)
 *   POST /review/jobs   {"kind":"copy","site":"https://...","networks":["instagram","linkedin"],"weeks":1,"postsPerWeek":2,"by":"..."} ("days" instead gives that many posts on consecutive days; optional "startDate":"YYYY-MM-DD" (tomorrow or later, India time) puts the first post on that day and "time":"HH:MM" sets the time of day, India time, 10:00 by default)   read a website and write its posts (202 with a job)
 *   GET  /review/jobs?brand=&state=      the jobs, newest first;  GET /review/jobs/<jobId>   one job: state, step 1-4, the plan file, the error, the last lines
 *
 * Everything is decided here, on the server, by the review store: the browser never says what is approvable. A version id names its brand
 * ("<brand>.<hash>"), and only folders directly under the brands root are ever opened.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { addLine, allLines, decideFact as decidePersonFact, editFact, ensurePersonBrand, isPersonBrand, linesLeft, PersonSetupError, personView, readPerson, savePerson, saveView, setMaterial, shareLinks, viewIsWritten, personFacts, saveStories, writtenSoFar, type PersonRecord } from './person-store.ts';
import { readTrends, type TrendIdea } from './person-trends.ts';
import { linesToAsk, MAX_QUESTIONS, readQuestions, type PersonQuestion } from './person-questions.ts';
import { cleanPhoto, PhotoError } from './own-photo.ts';
import { DEFAULT_PERSON_COUNT, MAX_PERSON_COUNT } from './person-job.ts';
import { MAX_MATERIAL_BYTES, readMaterialText, suggestFromResume } from './person-material.ts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { handleStore } from './store-routes.ts';
import { liveDeps, type BatchDeps } from './store-batch.ts';
import { acquireLock, LockError } from './file-lock.ts';
import { listCampaigns } from './campaign-runner.ts';
import { REJECTION_REASONS, ReviewError, ReviewStore, type ReviewItem, type ReviewStatus } from './review-store.ts';
import { CopyStage, CopyStageError, drawCandidates, type CopyBatch, MAX_REPLACEMENTS_PER_WEEK, openPosts, postLocked, replaceProblem, weekOfPost, weeksOf } from './copy-stage.ts';
import { editCopy, type SignoffDefaults } from './copy-edit.ts';
import { displayDomain } from './ai-creative.ts';
import { loadFacts } from './evidence-pipeline.ts';
import { decideFact, FactsError, factsView } from './facts-view.ts';
import { checkCopyWords, checkNewWords, type OwnWords } from './copy-edit.ts';
import { recheckPosts } from './person-recheck.ts';
import { JobError, JobStore, keyOf, type Job, type JobState } from './job-store.ts';
import { CLIENT_NAME, registerManualRelease } from './manual-release.ts';
import { requestRelease } from './release-request.ts';
import { AutoPostingError, isAutomaticBatch, readAutoPosting, runAutoPosting, writeAutoPosting } from './auto-posting.ts';
import { slugFromSite } from './analyze.ts';
import { captionRulesView, composeVariant, isNetwork, NETWORKS, type Network } from './networks.ts';
import { foldLedgerFile } from './paid-ledger.ts';
import { readConnected, writeConnected } from './connected-networks.ts';
import { isRealDay, planEnded, readPlanEnd, writePlanEnd } from './plan-end.ts';
import { customerTextProblem, readStatements, saveStatement } from './customer-facts.ts';
import { topicRequests } from './topic-requests.ts';
import { carouselRoom } from './carousel-limit.ts';
import { productLimitsOff } from './limits-switch.ts';
import { readHistory as readCarouselHistory } from './carousel-run.ts';
import { CarouselMoveError, moveCarousel } from './carousel-move.ts';
import { carouselStatusOf, CarouselStageError, countedCarousels, decideCarousel, drawProblem, isTopicStage, topicWords } from './carousel-stage.ts';
import { tomorrowAt } from './posting-plan.ts';
import { retimeIfPassed } from './same-day.ts';
import { neededPictures, runCatchUpDraws, runWeeklyDraws } from './weekly-draw.ts';
import { readCarouselWeekly, runWeeklyCarousels, writeCarouselWeekly } from './weekly-carousel.ts';
import { pictureRoomFor } from './picture-room.ts';
import type { NotDrawn } from './not-drawn.ts';
import { channelPicturesUsed, ledgerPathFor, pictureLimitMessage, PictureLimitError, mondayOf, pictureWeek, weeklyLimitFromEnv, type PictureWeek } from './picture-limit.ts';
import { splitTrailingHashtags } from './caption-text.ts';
import { checkStartDate, checkTime, RhythmError, weeklyRhythm } from './rhythm.ts';
import { ProductBrands, PRODUCT_ID } from './product-brands.ts';
import { EXPIRY_DAYS, readExpiry, recordExpiry, sweepExpired } from './expiry.ts';

const BRAND = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_PERSON_BYTES = 32 * 1024;
const STATUSES: readonly (ReviewStatus | 'all' | 'open')[] = ['pending', 'approved', 'rejected', 'blocked', 'superseded', 'held', 'all', 'open'];

export interface ReviewServerOptions {
  brandsRoot: string;
  /** How store posts are fetched and drawn; the real network and Chrome when left out. */
  storeDeps?: BatchDeps;
  secret: string;
  /** How long a change waits for another process's lock before the request is answered "busy" (tests shorten it). */
  lockTimeoutMs?: number;
  /** Where the job files live; the job runner reads the same folder. Defaults to "jobs" beside the brands folder. */
  jobsRoot?: string;
  /**
   * Outside products whose customers decide their own brands' posters. Each has its own secret and is let in only for the one brand it names in the
   * X-Brand header, as the person named in X-Actor. A brand a product owns can no longer be changed with the staff secret.
   */
  products?: Array<{ id: string; secret: string }>;
  /** How many times one poster (one network of one post) may be drawn again; each costs a picture. Default 1. */
  redrawCap?: number;
  /** Days after which an undecided batch or picture of a product-owned brand is put away (14 by default; 0 turns it off). */
  expiryDays?: number;
  /** How often the service looks for such things (an hour by default). */
  sweepEveryMs?: number;
  /** The engine's paid-call ledger, read (never written) to count what a product's customer has drawn this week. PAID_LEDGER_FILE, else beside the brands folder, as the engine does. */
  ledgerFile?: string;
  /** Pictures a product's customer may draw for each channel in a Monday-to-Sunday week (India time); PRODUCT_PICTURES_PER_CHANNEL_WEEK, else 5. */
  weeklyPictureLimit?: number;
  /** The clock (tests set it). */
  now?: () => Date;
  /** How often the weekly draw looks for a week that is due (10 minutes by default; 0 turns it off). AUTO_WEEK_DRAW=false turns it off too. */
  weeklyDrawEveryMs?: number;
  /** How often the automatic-posting pass looks for topics to keep and pictures to approve (one minute by default; 0 turns it off). AUTO_WEEK_DRAW=false turns it off too. */
  autoPostingEveryMs?: number;
}

const JOB_STATES: readonly JobState[] = ['queued', 'running', 'succeeded', 'failed'];

/** A website the engine may be started with: an http(s) address with a real host name (no address in numbers, no credentials, no port tricks). */
export function cleanSite(value: unknown, options: { keepPath?: boolean } = {}): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 200) throw new ReviewError('INVALID', 'site must be a website address');
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
  } catch {
    throw new ReviewError('INVALID', 'site must be a website address');
  }
  const host = url.hostname;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host) || /^\d+(\.\d+)*$/.test(host) || url.username !== '' || url.password !== '' || url.port !== '') {
    throw new ReviewError('INVALID', 'site must be a website address with a real domain name');
  }
  // One page of a site (not the whole site) keeps its path; the query and anchor are never kept.
  return options.keepPath ? `${url.origin}${url.pathname.replace(/\/+$/, '')}` : url.origin;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(text);
}

const JOB_STATUS: Record<JobError['code'], number> = { NOT_FOUND: 404, INVALID: 400, LOCKED: 503, PLAN_ENDED: 409 };
const HTTP_STATUS: Record<ReviewError['code'], number> = { NOT_FOUND: 404, INVALID: 400, BLOCKED: 409, STALE: 409, ALREADY_DECIDED: 409, NOT_APPROVED: 409, TAMPERED: 500, LOCKED: 503, FORBIDDEN: 403, CONFLICT: 409, LIMIT: 409 };

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof PictureLimitError) return send(res, 429, { error: error.message, code: 'PICTURE_LIMIT_REACHED', channel: error.network, restart: error.restart });
  if (error instanceof JobError) return send(res, JOB_STATUS[error.code], { error: error.message, code: error.code });
  if (error instanceof FactsError) return send(res, FACTS_STATUS[error.code], { error: error.message, code: error.code });
  if (error instanceof CopyStageError) return send(res, COPY_STATUS[error.code], { error: error.message, code: error.code });
  if (error instanceof ReviewError) {
    // An integrity failure is reported without its details: the file names are for the operator's log, not the browser.
    if (error.code === 'TAMPERED') console.error(`review integrity: ${error.message}`);
    return send(res, HTTP_STATUS[error.code], { error: error.code === 'TAMPERED' ? 'The integrity check failed for this poster, so it was not released.' : error.message, code: error.code });
  }
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  send(res, 500, { error: 'Internal error' });
}

const FACTS_STATUS: Record<FactsError['code'], number> = { NOT_FOUND: 404, INVALID: 400, HELD: 409, LOCKED: 503 };
/** Words that name a weekday or a relative day: a post that says them and is moved may now say the wrong day. */
const NAMES_A_DAY = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|today|tonight|tomorrow|this weekend)\b/i;
const COPY_STATUS: Record<CopyStageError['code'], number> = { NOT_FOUND: 404, INVALID: 400, ALREADY_DRAWN: 409, CLOSED: 409, REJECTED: 422, PERSON_WORDS: 422, LOCKED: 503, CONFLICT: 409, LIMIT: 429, DAY_PASSED: 409, OUTSIDE_WEEK: 400 };

const sameSecret = (given: Buffer, secret: string): boolean => {
  const wanted = Buffer.from(secret);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
};

/** Who is asking: our own staff (the dashboard), or a product acting for one customer's brand. */
export type Caller = { role: 'staff' } | { role: 'product'; productId: string; brand: string; actor: string };

const ACTOR = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,79}$/;

/** Null when the secret is not known. A product must also say which brand it acts for and who the person is; the headers are checked here, once. */
function identify(req: IncomingMessage, secret: string, products: ReadonlyArray<{ id: string; secret: string }>): Caller | null {
  const given = Buffer.from(String(req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, ''));
  if (sameSecret(given, secret)) return { role: 'staff' };
  const product = products.find((p) => sameSecret(given, p.secret));
  if (!product) return null;
  const brand = String(req.headers['x-brand'] ?? '');
  const actor = String(req.headers['x-actor'] ?? '');
  if (!BRAND.test(brand)) throw new ReviewError('INVALID', 'X-Brand must name the one brand this request is for');
  if (!ACTOR.test(actor)) throw new ReviewError('INVALID', 'X-Actor must name who is deciding');
  return { role: 'product', productId: product.id, brand, actor };
}

async function readJson(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new ReviewError('INVALID', 'the request is too large');
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object');
    return value as Record<string, unknown>;
  } catch {
    throw new ReviewError('INVALID', 'the request body must be a JSON object');
  }
}

const text = (value: unknown, max = 200): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** How often a person may look for topics in seven days: each look is a paid web search. */
const MAX_TREND_SEARCHES_PER_WEEK = 3;
/** How many times a person may be asked a new set of questions in a week. */
const MAX_QUESTION_RUNS_PER_WEEK = 5;

export function createReviewServer(options: ReviewServerOptions): Server {
  const root = resolve(options.brandsRoot);
  const storeFor = (brand: string): ReviewStore => {
    if (!BRAND.test(brand)) throw new ReviewError('NOT_FOUND', 'no such brand');
    const dir = join(root, brand);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new ReviewError('NOT_FOUND', 'no such brand');
    return new ReviewStore(dir, brand, undefined, options.lockTimeoutMs);
  };
  const jobs = new JobStore(resolve(options.jobsRoot ?? join(root, '..', 'jobs')));
  jobs.spendGuard = (brand) => planEnded(join(root, brand), (options.now ?? (() => new Date()))().getTime());
  const owners = new ProductBrands(root);
  // The weekly picture limit of a product's customer. The engine enforces it when it draws; the service checks it first so a request that cannot be drawn is refused
  // at once, before a job is queued, with the channel and the day the week starts again.
  const ledgerFile = resolve(options.ledgerFile ?? ledgerPathFor(root, process.env));
  const weeklyLimitOf = (brand: string): number | undefined => (owners.has(brand) ? options.weeklyPictureLimit ?? weeklyLimitFromEnv(process.env) : undefined);
  const pictureUsage = (brand: string): { week: PictureWeek; used: Record<Network, number> } => {
    const week = pictureWeek((options.now ?? (() => new Date()))());
    try {
      return { week, used: channelPicturesUsed(foldLedgerFile(ledgerFile).values(), brand, week) };
    } catch {
      throw new ReviewError('LOCKED', 'the pictures used this week could not be counted just now, try again shortly');
    }
  };
  /** The pictures already made for a plan (`<postId>|<network>`), so a draw that finishes what a failed one began is not asked to pay twice. */
  const madeFor = (brand: string, planFile: string): Set<string> => new Set(new ReviewStore(join(root, brand), brand).list().filter((i) => i.version.planFile === planFile).map((i) => `${i.version.postId}|${i.version.network ?? ''}`));
  const assertPictureRoom = (brand: string, needed: Partial<Record<Network, number>>): void => {
    const limit = weeklyLimitOf(brand);
    if (limit === undefined) return;
    const { week, used } = pictureUsage(brand);
    for (const [network, count] of Object.entries(needed) as Array<[Network, number]>) {
      if (count > 0 && used[network] + count > limit) throw new PictureLimitError(network, week.restart, pictureLimitMessage(network, limit, used[network], count, week.restart));
    }
  };
  const products = options.products ?? [];
  for (const p of products) {
    if (!PRODUCT_ID.test(p.id) || p.secret.length < 16 || p.secret === options.secret) throw new Error('each product needs a lowercase id and its own secret of at least 16 characters');
  }
  /** What one caller may see and change. A product sees only its one brand; staff see everything but cannot change a brand a product owns. */
  const scopeFor = (caller: Caller) => ({
    /** Throws unless this caller may look at (or, with `write`, change) the brand. A product is told "no such brand" about any other, so it learns nothing about them. */
    guard(brand: string, write: boolean): void {
      if (!BRAND.test(brand)) throw new ReviewError('NOT_FOUND', 'no such brand');
      if (caller.role === 'product') {
        if (brand !== caller.brand || owners.get(brand)?.productId !== caller.productId) throw new ReviewError('NOT_FOUND', 'no such brand');
      } else if (write && owners.has(brand)) {
        throw new ReviewError('FORBIDDEN', 'this brand is decided by its own customer, so it cannot be changed from here');
      }
    },
    visible: (all: string[]): string[] => (caller.role === 'product' ? all.filter((b) => b === caller.brand && owners.get(b)?.productId === caller.productId) : all),
    by: (given: unknown): string => (caller.role === 'product' ? caller.actor : text(given, 80)),
  });
  /** Once drawing has been asked for, the batch's choices and words are final: the runner may start at any moment, and a change in between would be lost or fail the draw. */
  const refuseIfDrawAsked = (brand: string, planFile: string, postId?: string): void => {
    const asked = jobs.list({ brand }).filter((j) => j.kind === 'draw' && j.planFile === planFile);
    // A draw of a set of posts locks only those posts, and only while it is waiting or running (afterwards each is locked by its own record); a draw of a whole week or batch (older ones, and a
    // batch of one piece) locks that week's posts, or everything when the call is about the whole batch.
    const batch = postId === undefined ? undefined : new CopyStage(join(root, brand), brand).get(planFile);
    const week = batch === undefined ? undefined : weekOfPost(batch.posts.find((p) => p.postId === postId) ?? {});
    const whole = asked.filter((j) => j.postIds === undefined);
    const ofPosts = asked.filter((j) => j.postIds !== undefined);
    // A kept topic that got no picture stays open for her to change (headline included) or drop, as long as no draw of its week is waiting or running.
    if (postId !== undefined && batch?.notDrawn?.[postId] !== undefined && !asked.some((j) => (j.state === 'queued' || j.state === 'running') && (j.postIds === undefined ? (j.week === undefined || week === undefined || j.week === week) : j.postIds.includes(postId)))) return;
    if (whole.some((j) => j.week === undefined || week === undefined || j.week === week)) throw new CopyStageError('ALREADY_DRAWN', 'drawing was already asked for, so this batch\'s choices and words are final');
    if (postId === undefined && ofPosts.length > 0) throw new CopyStageError('ALREADY_DRAWN', 'drawing was already asked for, so this batch cannot be put away');
    if (postId !== undefined && ofPosts.some((j) => (j.state === 'queued' || j.state === 'running') && (j.postIds as string[]).includes(postId))) throw new CopyStageError('ALREADY_DRAWN', 'drawing was already asked for, so this post\'s choice and words are final');
  };
  const siteOf = (brand: string): string => {
    try {
      const website = (JSON.parse(readFileSync(join(root, brand, 'brand.json'), 'utf8')) as { website?: unknown }).website;
      return cleanSite(website);
    } catch {
      throw new CopyStageError('REJECTED', 'this brand has no website saved, so its pictures cannot be drawn');
    }
  };
  /** What a poster's sign-off says unless the owner changes it: nothing (no name, no web address). `site` is the website a typed address must be on. Null when the brand has no website saved. */
  const signoffDefaultsOf = (brand: string): SignoffDefaults | null => {
    try {
      const saved = JSON.parse(readFileSync(join(root, brand, 'brand.json'), 'utf8')) as { website?: unknown };
      // A poster carries no name and no web address; either is drawn only when typed for that post.
      return { brandName: '', domain: '', site: displayDomain(cleanSite(saved.website)) };
    } catch {
      return null;
    }
  };
  const storeOf = (versionId: string): ReviewStore => storeFor(versionId.split('.')[0] ?? '');
  /** A plan file made by a store job: its pictures are the store's own photos, so nothing that needs the AI is done to it. */
  const isStorePlan = (brand: string, planFile: string): boolean => { try { return storeFor(brand).list().some((i) => i.version.planFile === planFile && i.version.createdBy === 'store'); } catch { return false; } };
  const brands = (): string[] => readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && BRAND.test(d.name)).map((d) => d.name);

  /** Today in India time (YYYY-MM-DD), by the clock this service was given. */
  const todayIst = (): string => new Date((options.now ?? (() => new Date()))().getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  /** The time now in milliseconds, by the clock this service was given. */
  const nowMs = (): number => (options.now ?? (() => new Date()))().getTime();
  /** The topics of the week of a personal brand: where the search stands, what it found with what the person said about each, and whether they may search again. */
  const trendsOf = (brand: string, dir: string, record: PersonRecord): { state: 'none' | 'finding' | 'ready' | 'failed'; canFind: boolean; ideas: Array<TrendIdea & { view: string; written: boolean }> } => {
    const searches = jobs.list({ brand }).filter((j) => j.kind === 'trends');
    const recent = searches.filter((j) => nowMs() - Date.parse(j.createdAt) < 7 * 86_400_000);
    const last = searches[0]?.state;
    const file = readTrends(dir);
    return {
      state: last === 'queued' || last === 'running' ? 'finding' : last === 'failed' ? 'failed' : file === null ? 'none' : 'ready',
      // A search that failed is not counted against the person, up to a point: it may still have been paid for.
      canFind: recent.filter((j) => j.state !== 'failed').length < MAX_TREND_SEARCHES_PER_WEEK && recent.length < 2 * MAX_TREND_SEARCHES_PER_WEEK,
      ideas: (file?.ideas ?? []).map((idea) => ({ ...idea, view: record.views?.find((v) => v.ideaId === idea.id)?.text ?? '', written: viewIsWritten(dir, record, idea.id) })),
    };
  };
  /** The questions about a person's own lines: where the asking stands, each question with what they answered, and whether they may be asked new ones. */
  const storiesOf = (brand: string, dir: string, record: PersonRecord): { state: 'none' | 'finding' | 'ready' | 'failed'; canFind: boolean; questions: Array<PersonQuestion & { answer: string; written: boolean }> } => {
    const runs = jobs.list({ brand }).filter((j) => j.kind === 'questions');
    const recent = runs.filter((j) => nowMs() - Date.parse(j.createdAt) < 7 * 86_400_000);
    const last = runs[0]?.state;
    const file = readQuestions(dir);
    // A question stands only as long as the line it is about does.
    const usable = new Set(personFacts(record).filter((f) => f.status === 'usable').map((f) => f.id));
    const { factIds } = writtenSoFar(dir);
    return {
      state: last === 'queued' || last === 'running' ? 'finding' : last === 'failed' ? 'failed' : file === null ? 'none' : 'ready',
      canFind: recent.filter((j) => j.state !== 'failed').length < MAX_QUESTION_RUNS_PER_WEEK && recent.length < 2 * MAX_QUESTION_RUNS_PER_WEEK && linesToAsk(dir, record).length > 0,
      questions: (file?.questions ?? []).filter((q) => usable.has(q.factId)).map((q) => ({ ...q, answer: record.stories?.find((s) => s.factId === q.factId)?.text ?? '', written: factIds.has(q.factId) })),
    };
  };
  /** A person's own brand is edited in the person's own words; any other brand's words are checked against its facts. */
  const ownWordsOf = (brand: string): { ownWords?: OwnWords } => {
    const record = readPerson(join(root, brand));
    return record === null ? {} : { ownWords: { avoid: record.profile.avoid } };
  };
  /** The person as they stand now. When something was changed (`before` is given), posts that still carry the old words are put back to undecided and counted in `affected`. */
  const personAnswer = (brand: string, dir: string, record: PersonRecord, before?: PersonRecord | null): Record<string, unknown> => {
    const affected = before ? recheckPosts({ brandDir: dir, brand, before, after: record, today: todayIst() }) : { waiting: 0, drawn: [] };
    return { setUp: true, ...personView(record), linesLeft: linesLeft(dir, record), trends: trendsOf(brand, dir, record), stories: storiesOf(brand, dir, record), ...(affected.waiting + affected.drawn.length > 0 ? { affected } : {}) };
  };
  // A post approved after its time has passed goes an hour from now instead of never. A failure here is logged and never undoes the approval.
  const retimeLate = (brand: string, planFile: string, postId: string): void => {
    try {
      retimeIfPassed({ brandDir: join(root, brand), brand, planFile, postId, now: new Date(nowMs()) });
    } catch (error) {
      console.error(`could not move the time of ${brand} ${planFile} ${postId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // PRODUCT_LIMITS=off lifts the one redraw a picture is given (testing only).
  const redrawCap = options.redrawCap ?? (productLimitsOff() ? 50 : 1);
  /** A redraw that bought nothing (no picture passed the checks) does not use up the poster's allowance. */
  const countsAgainstCap = (j: Job): boolean => !(j.state === 'failed' && j.error?.code === 'NOTHING_DRAWN');
  const REDRAWABLE: readonly ReviewStatus[] = ['pending', 'rejected', 'blocked', 'held'];
  /** Whether this picture can be drawn again, and how many more times: only the newest picture of a network that is not approved. */
  const redrawFor = (item: ReviewItem, brandJobs: readonly Job[]): { canRedraw: boolean; redrawsLeft: number } => {
    const v = item.version;
    const key = keyOf({ kind: 'redraw', brand: v.brand, planFile: v.planFile, postId: v.postId, ...(v.network ? { network: v.network } : {}) });
    const left = Math.max(0, redrawCap - brandJobs.filter((j) => j.key === key && countsAgainstCap(j)).length);
    // A store post is the store's own photo with its real price: a new picture would be an AI drawing of the product, which is never made for it.
    if (v.createdBy === 'store') return { canRedraw: false, redrawsLeft: 0 };
    return { canRedraw: REDRAWABLE.includes(item.status) && left > 0, redrawsLeft: left };
  };
  /** The day and time (India time) a post of a plan file is planned for, read from the plan file the pictures and the release come from. Cached by the file's modification time. */
  const planTimes = new Map<string, { mtimeMs: number; times: Map<string, { date: string; time: string }> }>();
  const plannedWhen = (brand: string, planFile: string, postId: string): { date: string; time: string } | undefined => {
    const file = join(root, brand, planFile);
    try {
      const { mtimeMs } = statSync(file);
      let entry = planTimes.get(file);
      if (!entry || entry.mtimeMs !== mtimeMs) {
        const plan = JSON.parse(readFileSync(file, 'utf8')) as { posts?: Array<{ id?: unknown; date?: unknown }> };
        const times = new Map<string, { date: string; time: string }>();
        for (const p of plan.posts ?? []) {
          if (typeof p.id !== 'string' || typeof p.date !== 'string') continue;
          const at = Date.parse(p.date);
          if (Number.isNaN(at)) continue;
          const india = new Date(at + 5.5 * 3_600_000).toISOString();
          times.set(p.id, { date: india.slice(0, 10), time: india.slice(11, 16) });
        }
        entry = { mtimeMs, times };
        planTimes.set(file, entry);
      }
      return entry.times.get(postId);
    } catch {
      return undefined;
    }
  };
  const summary = (item: ReviewItem, redraw?: { canRedraw: boolean; redrawsLeft: number }) => ({
    versionId: item.version.versionId, brand: item.version.brand, postId: item.version.postId, planFile: item.version.planFile, versionNumber: item.version.versionNumber, status: item.status,
    headline: item.version.headline, caption: item.version.caption, createdAt: item.version.createdAt, costUsd: item.version.costUsd, imageSha256: item.version.imageSha256,
    ...(item.version.network ? { network: item.version.network } : {}),
    ...plannedWhen(item.version.brand, item.version.planFile, item.version.postId),
    ...(item.version.carousel ? { carousel: item.version.carousel } : {}),
    ...(item.version.width && item.version.height ? { width: item.version.width, height: item.version.height, shape: item.version.width / item.version.height >= 1.2 ? 'wide' : item.version.width / item.version.height <= 0.83 ? 'tall' : 'square' } : {}),
    ...(item.decision ? { decidedBy: item.decision.by, decidedAt: item.decision.at, reason: item.decision.reason } : {}),
    ...(redraw ?? {}),
  });

  const expiryDays = options.expiryDays ?? EXPIRY_DAYS;
  /** Set below once the stores it needs exist; a no-op until then. */
  let autoPass: () => void = () => undefined;
  const server = createServer(async (req, res) => {
    try {
      const caller = identify(req, options.secret, products);
      if (!caller) return send(res, 401, { error: 'Not allowed' });
      const scope = scopeFor(caller);
      const url = new URL(req.url ?? '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      // Product posts from a client's store: for our own dashboard only.
      if (parts[0] === 'review' && parts[1] === 'store') {
        if (caller.role !== 'staff') return send(res, 404, { error: 'Not found' });
        const answer = await handleStore(join(root, '.store'), req.method ?? 'GET', parts.slice(2), () => readJson(req), options.storeDeps ?? liveDeps());
        if (answer.picture) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' });
          return void res.end(answer.picture);
        }
        return send(res, answer.status, answer.body);
      }
      // The facts found on a brand's site: read them, and remove, confirm or put back one.
      if (parts[0] === 'review' && parts[1] === 'brands' && parts[3] === 'facts') {
        const factsBrand = decodeURIComponent(parts[2] ?? '');
        scope.guard(factsBrand, req.method !== 'GET');
        if (!brands().includes(factsBrand)) throw new ReviewError('NOT_FOUND', 'no such brand');
        const factsDir = join(root, factsBrand);
        if (parts.length === 4 && req.method === 'GET') return send(res, 200, await factsView(factsDir, factsBrand));
        const verb = parts[5];
        if (parts.length === 6 && req.method === 'POST' && (verb === 'confirm' || verb === 'remove' || verb === 'restore')) {
          await readJson(req);
          await decideFact(factsDir, decodeURIComponent(parts[4] ?? ''), verb);
          return send(res, 200, await factsView(factsDir, factsBrand));
        }
        return send(res, 404, { error: 'Not found' });
      }
      if (parts[0] === 'review' && parts[1] === 'jobs') {
        if (parts.length === 2 && req.method === 'GET') {
          const state = url.searchParams.get('state') ?? undefined;
          const brand = caller.role === 'product' ? caller.brand : url.searchParams.get('brand') ?? undefined;
          if (state !== undefined && !(JOB_STATES as readonly string[]).includes(state)) return send(res, 400, { error: `state must be one of ${JOB_STATES.join(', ')}` });
          if (brand !== undefined && !BRAND.test(brand)) return send(res, 400, { error: 'brand is not a brand name' });
          return send(res, 200, { jobs: jobs.list({ ...(brand ? { brand } : {}), ...(state ? { state: state as JobState } : {}) }) });
        }
        if (parts.length === 3 && req.method === 'GET') {
          const job = jobs.get(decodeURIComponent(parts[2] ?? ''));
          scope.guard(job.brand, false);
          return send(res, 200, { job });
        }
        if (parts.length === 2 && req.method === 'POST') {
          const body = await readJson(req);
          if (body['kind'] === 'carousel') {
            // One carousel for a client whose website was already read (its profile and facts are what the carousel is made from): the day it is for and the time are optional.
            const carouselSite = cleanSite(body['site']);
            const carouselNetworks = Array.isArray(body['networks']) ? body['networks'] : null;
            if (carouselNetworks === null || carouselNetworks.length === 0 || carouselNetworks.some((n) => typeof n !== 'string' || !isNetwork(n))) throw new ReviewError('INVALID', `networks must be a non-empty list of ${NETWORKS.join(', ')}`);
            let carouselDay: string | undefined;
            let carouselTime: string | undefined;
            try {
              if (body['startDate'] !== undefined) carouselDay = checkStartDate(body['startDate'], nowMs());
              if (body['time'] !== undefined) carouselTime = checkTime(body['time']);
            } catch (error) {
              if (error instanceof RhythmError) throw new ReviewError('INVALID', error.message);
              throw error;
            }
            // A product's customer is named by whoever owns the brand (X-Brand), never by the website; our own clients are named after the site.
            let carouselBrand: string;
            let carouselFor = [...new Set(carouselNetworks as string[])];
            if (caller.role === 'product') {
              if (body['brand'] !== caller.brand) throw new ReviewError('INVALID', 'brand must be the brand named in X-Brand');
              carouselBrand = caller.brand;
              scope.guard(carouselBrand, true);
            } else {
              carouselBrand = slugFromSite(carouselSite);
              scope.guard(carouselBrand, true);
            }
            if (!BRAND.test(carouselBrand) || !existsSync(join(root, carouselBrand, 'brand.json'))) throw new ReviewError('INVALID', 'that website has not been read yet: write posts for it first, so a carousel can be made from what it states');
            if (caller.role === 'product') {
              // Pictures are bought only for channels the customer has connected, and a carousel is limited like a draw: one a week, and a rejected one may be made once more.
              const connected = readConnected(join(root, carouselBrand));
              if (connected === null) throw new ReviewError('CONFLICT', 'CONNECTED_UNKNOWN: the connected channels are not known yet, so no pictures are drawn');
              carouselFor = carouselFor.filter((n) => connected.has(n as Network));
              if (carouselFor.length === 0) throw new ReviewError('INVALID', 'none of those channels is connected, so there is nothing to make a carousel for');
              const onDay = `${carouselDay ?? tomorrowAt('+05:30')}T${carouselTime ?? '10:00'}:00+05:30`;
              const carouselStore = storeFor(carouselBrand);
              const room = carouselRoom(countedCarousels(readCarouselHistory(join(root, carouselBrand))).map((h) => ({ id: h.id, date: h.date ?? h.createdAt, rejected: ((): boolean => { try { return carouselStore.carouselStatus(h.id) === 'rejected'; } catch { return false; } })() })), onDay);
              if (!room.ok && !productLimitsOff()) return send(res, 429, { error: room.message, code: 'CAROUSEL_LIMIT_REACHED', restart: room.restart });
            }
            // A product's customer gets the topic first (words only, no picture): the slides are drawn once she keeps it.
            const { job, created } = jobs.enqueue({ kind: 'carousel', brand: carouselBrand, site: carouselSite, by: scope.by(body['by']), networks: carouselFor, ...(carouselDay ? { startDate: carouselDay } : {}), ...(carouselTime ? { time: carouselTime } : {}), ...(caller.role === 'product' ? { topicOnly: true } : {}) });
            return send(res, created ? 202 : 200, { job, created });
          }
          if (body['kind'] === 'person') {
            // Posts written in the first person from a person's own saved setup: LinkedIn only, waiting for the person to keep or drop each one. One run at a time.
            const personBrand = caller.role === 'product' ? caller.brand : text(body['brand'], 80);
            if (!BRAND.test(personBrand)) throw new ReviewError('INVALID', 'brand is not a brand name');
            scope.guard(personBrand, true);
            const record = readPerson(join(root, personBrand));
            if (record === null) throw new ReviewError('INVALID', 'set up your personal brand first');
            if (allLines(record).length === 0) throw new ReviewError('INVALID', 'add your resume or a few lines about yourself first');
            if (linesLeft(join(root, personBrand), record) === 0) throw new ReviewError('INVALID', 'There are no unused lines left to write from. Confirm a line that needs your OK, or add more about yourself.');
            const count = body['count'] === undefined ? undefined : Number(body['count']);
            if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 5)) throw new ReviewError('INVALID', 'count must be a whole number from 1 to 5');
            let personDay: string | undefined;
            try {
              if (body['startDate'] !== undefined) personDay = checkStartDate(body['startDate'], nowMs());
            } catch (error) {
              if (error instanceof RhythmError) throw new ReviewError('INVALID', error.message);
              throw error;
            }
            const standing = jobs.list({ brand: personBrand }).find((j) => j.kind === 'person' && (j.state === 'queued' || j.state === 'running'));
            if (standing) return send(res, 200, { job: standing, created: false });
            const { job, created } = jobs.enqueue({ kind: 'person', brand: personBrand, site: 'https://person.invalid', by: scope.by(body['by']) || 'person', networks: ['linkedin'], ...(count ? { days: count } : {}), ...(personDay ? { startDate: personDay } : {}) });
            return send(res, created ? 202 : 200, { job, created });
          }
          if (body['kind'] === 'topic') {
            // A post written from what the customer says herself: her own words, kept as typed and never called verified. The website must already have been read (the brand's look comes from it).
            const topicSite = cleanSite(body['site']);
            const asked = body['networks'] === undefined ? [] : Array.isArray(body['networks']) ? body['networks'] : null;
            if (asked === null || asked.some((n) => typeof n !== 'string' || !isNetwork(n))) throw new ReviewError('INVALID', `networks must be a list of ${NETWORKS.join(', ')}`);
            let topicDay: string | undefined;
            let topicTime: string | undefined;
            try {
              if (body['startDate'] !== undefined) topicDay = checkStartDate(body['startDate'], nowMs());
              if (body['time'] !== undefined) topicTime = checkTime(body['time']);
            } catch (error) {
              if (error instanceof RhythmError) throw new ReviewError('INVALID', error.message);
              throw error;
            }
            let topicBrand: string;
            let topicFor = [...new Set(asked as string[])];
            // A product's topic always has a day (tomorrow when none is given), so the one-a-week rule can count it.
            if (caller.role === 'product' && topicDay === undefined) topicDay = tomorrowAt('+05:30');
            if (caller.role === 'product') {
              if (body['brand'] !== caller.brand) throw new ReviewError('INVALID', 'brand must be the brand named in X-Brand');
              topicBrand = caller.brand;
            } else {
              topicBrand = slugFromSite(topicSite);
            }
            scope.guard(topicBrand, true);
            const topicDir = join(root, topicBrand);
            if (!BRAND.test(topicBrand) || !existsSync(join(topicDir, 'brand.json')) || (await loadFacts(topicDir)) === null) throw new ReviewError('INVALID', 'that website has not been read yet: write posts for it first, so the post can use its look');
            if (caller.role === 'product') {
              // Only channels she has connected are written for, and one topic a week (Monday to Sunday, India time, from the day of the post).
              const connected = readConnected(topicDir);
              if (connected === null) throw new ReviewError('CONFLICT', 'CONNECTED_UNKNOWN: the connected channels are not known yet, so nothing is written');
              topicFor = (topicFor.length > 0 ? topicFor : [...connected]).filter((n) => connected.has(n as Network));
              if (topicFor.length === 0) throw new ReviewError('INVALID', 'none of those channels is connected, so there is nothing to write the post for');
              const week = mondayOf(topicDay ?? tomorrowAt('+05:30'));
              const thisWeek = jobs.list({ brand: topicBrand }).filter((j) => j.kind === 'topic' && j.state !== 'failed' && typeof j.startDate === 'string' && mondayOf(j.startDate) === week);
              // The same words asked for again for the same week are the same request: no second job, nothing written or spent twice.
              const plainly = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
              const sameWords = typeof body['text'] === 'string' ? plainly(body['text']) : null;
              const kept = readStatements(topicDir);
              const repeat = sameWords === null ? undefined : thisWeek.find((j) => kept.some((st) => st.id === j.topicId && plainly(st.text) === sameWords));
              if (repeat) {
                // The same words asked for another channel are the same topic: once it is written, that channel's own words are added to it (add-network), and its picture is the
                // one the topic already has, never a new one. Asked while the topic is still being written, it stays the same request, as before.
                const have = new Set<string>([...repeat.networks, ...jobs.list({ brand: topicBrand }).filter((j) => j.kind === 'network' && j.planFile === repeat.planFileMade && j.state !== 'failed').map((j) => j.network ?? '')]);
                const extra = topicFor.filter((n) => !have.has(n));
                if (extra.length > 0 && repeat.state === 'succeeded' && typeof repeat.planFileMade === 'string') {
                  const by = scope.by(body['by']);
                  const added = extra.map((network) => jobs.enqueue({ kind: 'network', brand: topicBrand, site: topicSite, by, planFile: repeat.planFileMade as string, network }).job);
                  return send(res, 202, { job: repeat, created: false, networksAdded: extra, networkJobs: added });
                }
                return send(res, 200, { job: repeat, created: false });
              }
              if (thisWeek.length > 0 && !productLimitsOff()) {
                const restart = new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
                return send(res, 429, { error: `You have already added a topic for the week of ${week}. You can add another from ${restart}.`, code: 'TOPIC_LIMIT_REACHED', restart });
              }
            }
            // One at a time: a second ask while one is being written is the same job, and its words are not kept.
            const standing = jobs.list({ brand: topicBrand }).find((j) => j.kind === 'topic' && (j.state === 'queued' || j.state === 'running'));
            if (standing) return send(res, 200, { job: standing, created: false });
            const problem = customerTextProblem(body['text']);
            if (problem !== null) return send(res, 400, { error: problem.message, code: 'INVALID', reason: problem.reason });
            const by = scope.by(body['by']);
            if (by.trim() === '') throw new ReviewError('INVALID', 'who is asking must be given');
            const topicId = `t-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
            const kept = saveStatement(topicDir, { id: topicId, text: (body['text'] as string).trim(), by, at: new Date().toISOString() });
            if (kept === null) throw new ReviewError('INVALID', 'Write it as a sentence: what it is, and when or for how long.');
            const { job, created } = jobs.enqueue({ kind: 'topic', brand: topicBrand, site: topicSite, by, networks: topicFor, topicId, ...(topicDay ? { startDate: topicDay } : {}), ...(topicTime ? { time: topicTime } : {}) });
            return send(res, created ? 202 : 200, { job, created });
          }
          const fromStore = body['kind'] === 'store';
          if (body['kind'] !== 'copy' && !fromStore) throw new ReviewError('INVALID', 'kind must be "copy", "store", "carousel" or "topic" (drawing is asked for on the written batch)');
          if (body['page'] !== undefined && typeof body['page'] !== 'boolean') throw new ReviewError('INVALID', 'page must be true or false');
          // An online store is read whole (its product list), never as one page.
          const page = !fromStore && body['page'] === true;
          const site = cleanSite(body['site'], { keepPath: page });
          // The brand is named by whoever owns it, never by the website: two customers with the same website are two brands. Our own staff's brands are named after the site.
          let jobBrand: string;
          if (caller.role === 'product') {
            if (body['brand'] !== caller.brand) throw new ReviewError('INVALID', 'brand must be the brand named in X-Brand');
            jobBrand = caller.brand;
            const claimed = owners.claim(jobBrand, caller.productId, () => existsSync(join(root, jobBrand)) || jobs.list({ brand: jobBrand }).length > 0);
            if (claimed === 'taken') throw new ReviewError('CONFLICT', 'that brand name is not available');
          } else {
            jobBrand = slugFromSite(site);
            scope.guard(jobBrand, true);
          }
          const networks = body['networks'] === undefined ? [] : Array.isArray(body['networks']) ? body['networks'] : null;
          if (networks === null || networks.some((n) => typeof n !== 'string' || !isNetwork(n))) throw new ReviewError('INVALID', `networks must be a list of ${NETWORKS.join(', ')}`);
          // When the posts go out: the day of the first post and the time of day (India time). Both are optional; without them the engine chooses the next free day at 10:00.
          let startDate: string | undefined;
          let time: string | undefined;
          try {
            if (body['startDate'] !== undefined) startDate = checkStartDate(body['startDate'], nowMs());
            if (body['time'] !== undefined) time = checkTime(body['time']);
          } catch (error) {
            if (error instanceof RhythmError) throw new ReviewError('INVALID', error.message);
            throw error;
          }
          // How much to write: an exact number of posts ("days", on consecutive days), or a rhythm ("weeks" at "postsPerWeek" a week, two a week by default).
          let spread: { days: number; weekdays?: string[] };
          if (body['days'] !== undefined) {
            const days = Number(body['days']);
            if (!Number.isInteger(days) || days < 1 || days > 31) throw new ReviewError('INVALID', 'days must be a whole number from 1 to 31');
            spread = { days };
          } else {
            try {
              const rhythm = weeklyRhythm({ weeks: body['weeks'], postsPerWeek: body['postsPerWeek'], ...(body['weekdays'] !== undefined ? { weekdays: body['weekdays'] } : {}), ...(typeof body['endDate'] === 'string' ? { endDate: body['endDate'] } : body['endDate'] !== undefined ? { endDate: '' } : {}), ...(startDate ? { startDate } : {}) });
              spread = { days: rhythm.days, weekdays: [...rhythm.weekdays] };
            } catch (error) {
              if (error instanceof RhythmError) throw new ReviewError('INVALID', error.message);
              throw error;
            }
          }
          const { job, created } = jobs.enqueue({ kind: fromStore ? 'store' : 'copy', brand: jobBrand, site, by: scope.by(body['by']), networks: [...new Set(networks as string[])], days: spread.days, ...(page ? { page } : {}), ...(spread.weekdays ? { weekdays: spread.weekdays } : {}), ...(startDate ? { startDate } : {}), ...(time ? { time } : {}) });
          return send(res, created ? 202 : 200, { job, created });
        }
        return send(res, 404, { error: 'Not found' });
      }
      if (parts[0] === 'review' && parts[1] === 'copy') {
        if (parts.length === 2 && req.method === 'GET') {
          // A batch that was drawn is no longer waiting for choices, unless its draw stopped before it finished: it stays listed so the draw can be asked for again.
          const stopped = (brand: string, planFile: string): boolean => jobs.list({ brand }).find((j) => j.kind === 'draw' && j.planFile === planFile)?.state === 'failed';
          const batches = scope.visible(brands()).flatMap((brand) => new CopyStage(join(root, brand), brand).list().map((b) => ({ brand, b }))).filter(({ brand, b }) => !b.closedAt && (!b.drawnAt || stopped(brand, b.planFile))).map(({ b }) => b);
          // The weeks of a batch written for several weeks: when each starts and ends, its posts, and whether its pictures are waiting, being drawn, drawn or given up.
          const weeksView = (b: CopyBatch): { weeks?: Array<{ from: string; to: string; state: 'waiting' | 'drawing' | 'partly_drawn' | 'drawn' | 'not_drawn' | 'lapsed' | 'empty'; postIds: string[]; openPostIds?: string[]; missingDays?: string[]; notDrawn?: Array<{ postId: string; code: string; reason: string }> }> } => {
            // The weeks of the posts, and the weeks the plan was asked for: a week that was asked for and has no post is listed as empty, so it can be told.
            const mondays = [...new Set([...weeksOf(b), ...(b.requestedDays ?? []).map(mondayOf)])].sort();
            if (mondays.length === 0) return {};
            const today = todayIst();
            const missingIn = (from: string): string[] => (b.requestedDays ?? []).filter((d) => mondayOf(d) === from && !b.posts.some((p) => p.date === d));
            // A week whose draw ran but left every kept topic without a picture is not "drawn": nothing was made for it.
            const allUndrawn = (from: string): boolean => { const kept = b.posts.filter((p) => weekOfPost(p) === from && p.state === 'kept'); return kept.length > 0 && kept.every((p) => b.notDrawn?.[p.postId] !== undefined); };
            const undrawn = (from: string): Array<{ postId: string; code: string; reason: string }> => b.posts.filter((p) => weekOfPost(p) === from && b.notDrawn?.[p.postId] !== undefined).map((p) => ({ postId: p.postId, ...(b.notDrawn as Record<string, NotDrawn>)[p.postId] as NotDrawn }));
            const running = jobs.list({ brand: b.brand }).filter((j) => j.kind === 'draw' && j.planFile === b.planFile && (j.state === 'queued' || j.state === 'running'));
            const anyDrawn = (from: string): boolean => b.posts.some((p) => weekOfPost(p) === from && p.drawnAt !== undefined);
            // `partly_drawn`: some posts of the week were drawn and others are still open (their day is tomorrow or later), so more can be kept and drawn.
            const stateOf = (from: string): 'waiting' | 'drawing' | 'partly_drawn' | 'drawn' | 'not_drawn' | 'lapsed' | 'empty' => {
              if (!b.posts.some((p) => weekOfPost(p) === from)) return 'empty';
              if (b.weekLapsed?.[from] !== undefined) return anyDrawn(from) ? 'drawn' : 'lapsed';
              if (b.weekDrawn?.[from] !== undefined) return allUndrawn(from) ? 'not_drawn' : 'drawn';
              if (running.some((j) => j.week === from)) return 'drawing';
              if (anyDrawn(from)) return openPosts(b, from, today).length > 0 ? 'partly_drawn' : allUndrawn(from) ? 'not_drawn' : 'drawn';
              return 'waiting';
            };
            return { weeks: mondays.map((from) => {
              const state = stateOf(from);
              const open = state === 'lapsed' || state === 'empty' || state === 'drawn' ? [] : openPosts(b, from, today);
              return { from, to: new Date(Date.parse(`${from}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10), state, postIds: b.posts.filter((p) => weekOfPost(p) === from).map((p) => p.postId), ...(open.length > 0 ? { openPostIds: open } : {}), ...(missingIn(from).length > 0 ? { missingDays: missingIn(from) } : {}), ...(undrawn(from).length > 0 ? { notDrawn: undrawn(from) } : {}) };
            }) };
          };
          // The writer marks the words to emphasise with | on the poster; the owner reads plain words.
          const plain = batches.map((b) => ({ ...b, replacementsLeft: Object.fromEntries(weeksOf(b).map((w) => [w, Math.max(0, (productLimitsOff() ? 99 : MAX_REPLACEMENTS_PER_WEEK) - (b.replacements?.[w] ?? 0))])), networks: [...new Set(b.posts.flatMap((p) => Object.keys(p.captions ?? {})))].sort(), ...(signoffDefaultsOf(b.brand) ? { signoffDefault: signoffDefaultsOf(b.brand) } : {}), posts: b.posts.map((p) => ({ ...p, ...(plannedWhen(b.brand, b.planFile, p.postId) ? { time: (plannedWhen(b.brand, b.planFile, p.postId) as { time: string }).time } : {}), headline: p.headline.replaceAll('|', ''), drawn: (p.drawnAt !== undefined || (weekOfPost(p) !== undefined && b.weekDrawn?.[weekOfPost(p) as string] !== undefined && p.state === 'kept')) && b.notDrawn?.[p.postId] === undefined, locked: postLocked(b, p), ...(b.notDrawn?.[p.postId] ? { notDrawn: b.notDrawn[p.postId] } : {}) })), ...weeksView(b) }));
          return send(res, 200, { batches: plain.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), networkRules: captionRulesView() });
        }
        const [, , brand = '', planFile = '', postId = '', verb = ''] = parts.map(decodeURIComponent);
        if (parts.length === 6 && req.method === 'POST' && (verb === 'keep' || verb === 'drop' || verb === 'reset')) {
          scope.guard(brand, true);
          if (!brands().includes(brand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const by = scope.by((await readJson(req))['by']);
          refuseIfDrawAsked(brand, planFile, postId);
          // A post whose day is today or has passed cannot be kept, or put back to undecided: it would never be drawn in time.
          if (verb === 'keep' || verb === 'reset') {
            const day = new CopyStage(join(root, brand), brand).get(planFile).posts.find((p) => p.postId === postId)?.date;
            if (day !== undefined && day <= todayIst()) return send(res, 400, { error: 'the day of this post is today or has passed, so it cannot be kept or put back', code: 'DAY_PASSED' });
          }
          const batch = new CopyStage(join(root, brand), brand).decide(planFile, postId, verb === 'keep' ? 'kept' : verb === 'drop' ? 'dropped' : 'pending', by);
          return send(res, 200, { batch });
        }
        // Another day for a written post, within its own Monday-to-Sunday week, before the week is drawn (any state: pending, kept, dropped). The day is changed in the batch and in the plan
        // file under one lock, so the pictures, the release at approval and the export all carry the new day. Times do not change. Moving to the day it already has changes nothing.
        if (parts.length === 6 && req.method === 'POST' && verb === 'move') {
          scope.guard(brand, true);
          if (!brands().includes(brand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const body = await readJson(req);
          const day = body['day'];
          if (typeof day !== 'string') throw new ReviewError('INVALID', 'day must be a day like 2026-11-25');
          const brandDir = join(root, brand);
          refuseIfDrawAsked(brand, planFile, postId);
          const today = tomorrowAt('+05:30', new Date(Date.now() - 86_400_000));
          const rewritePlan = (id: string, to: string): void => {
            const file = join(brandDir, planFile);
            const plan = JSON.parse(readFileSync(file, 'utf8')) as { posts?: Array<{ id?: string; date?: string }> };
            const entry = plan.posts?.find((p) => p.id === id);
            if (!entry || typeof entry.date !== 'string') throw new CopyStageError('NOT_FOUND', 'the plan file has no such post');
            // Only the day changes: the time and offset stay as written.
            entry.date = `${to}${entry.date.slice(10)}`;
            const temp = `${file}.${process.pid}.tmp`;
            writeFileSync(temp, `${JSON.stringify(plan, null, 2)}\n`);
            renameSync(temp, file);
          };
          try {
            const { batch, moved } = new CopyStage(brandDir, brand).movePost(planFile, postId, day, today, rewritePlan);
            // The words are not rewritten: when they name a weekday the owner is told, so she can check them.
            const post = batch.posts.find((p) => p.postId === postId);
            const words = [post?.headline ?? '', post?.caption ?? '', ...Object.values(post?.captions ?? {}).map((c) => c.text)].join('\n');
            const warnings = moved && NAMES_A_DAY.test(words) ? ['WORDS_NAME_A_DAY'] : [];
            return send(res, 200, { batch, moved, warnings });
          } catch (error) {
            if (error instanceof CopyStageError && error.code === 'DAY_PASSED') return send(res, 400, { error: error.message, code: 'DAY_PASSED' });
            throw error;
          }
        }
        // A new topic for a dropped post of a week that is not drawn yet: one post for the same day, written from the website's facts like the rest of the batch and added to it, undecided.
        // It is a job (the writer runs in the job runner). The same ask while one is waiting or running is the same job; a week may have only so many, and a try that writes nothing does not count.
        if (parts.length === 6 && req.method === 'POST' && verb === 'replace') {
          scope.guard(brand, true);
          if (!brands().includes(brand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const body = await readJson(req);
          const brandDir = join(root, brand);
          const batch = new CopyStage(brandDir, brand).get(planFile);
          const standing = jobs.list({ brand }).find((j) => j.kind === 'replace' && j.planFile === planFile && j.postId === postId && (j.state === 'queued' || j.state === 'running'));
          if (standing) return send(res, 200, { job: standing, created: false });
          const today = tomorrowAt('+05:30', new Date(Date.now() - 86_400_000));
          const maxNew = productLimitsOff() ? Number.POSITIVE_INFINITY : MAX_REPLACEMENTS_PER_WEEK;
          const problem = replaceProblem(batch, postId, today, maxNew);
          const post = batch.posts.find((p) => p.postId === postId);
          const week = post ? weekOfPost(post) : undefined;
          const restart = week === undefined ? undefined : new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
          const limited = (): Response | void => send(res, 429, { error: `A week may have ${MAX_REPLACEMENTS_PER_WEEK} new topics written. You can ask again from ${restart ?? 'next week'}.`, code: 'REPLACE_LIMIT_REACHED', ...(restart ? { restart } : {}) });
          if (problem?.code === 'LIMIT') return limited();
          if (problem) throw new CopyStageError(problem.code, problem.message);
          // Tries that are waiting or running count too, so two quick asks cannot go past the limit.
          const writing = jobs.list({ brand }).filter((j) => j.kind === 'replace' && j.planFile === planFile && (j.state === 'queued' || j.state === 'running') && week !== undefined && weekOfPost(batch.posts.find((p) => p.postId === j.postId) ?? {}) === week).length;
          if (week !== undefined && (batch.replacements?.[week] ?? 0) + writing >= maxNew) return limited();
          // The words are written for the networks the dropped post was written for; for a product's customer only those she has connected.
          let replaceFor = Object.keys(post?.captions ?? {}).filter(isNetwork);
          if (caller.role === 'product') {
            const connected = readConnected(brandDir);
            if (connected === null) throw new ReviewError('CONFLICT', 'CONNECTED_UNKNOWN: the connected channels are not known yet, so nothing is written');
            replaceFor = replaceFor.filter((n) => connected.has(n));
            if (replaceFor.length === 0) throw new ReviewError('INVALID', 'none of the networks this post was written for is connected, so there is nothing to write');
          }
          if (isStorePlan(brand, planFile)) throw new CopyStageError('CONFLICT', 'a post made from an online store cannot be replaced with a new topic');
          const { job, created } = jobs.enqueue({ kind: 'replace', brand, site: siteOf(brand), by: scope.by(body['by']), networks: replaceFor, planFile, postId });
          return send(res, created ? 202 : 200, { job, created });
        }
        // Put a whole batch away (POST .../<brand>/<planFile>/close) or change the words of one post before it is drawn (PUT .../<brand>/<planFile>/<postId>/edit).
        if (parts.length === 5 && req.method === 'POST' && parts[4] === 'close') {
          const [, , closeBrand = '', closePlan = ''] = parts.map(decodeURIComponent);
          scope.guard(closeBrand, true);
          if (!brands().includes(closeBrand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const by = scope.by((await readJson(req))['by']);
          refuseIfDrawAsked(closeBrand, closePlan);
          return send(res, 200, { batch: new CopyStage(join(root, closeBrand), closeBrand).close(closePlan, by) });
        }
        // Another network for a batch already written (waiting or drawn): the same topics, no new website read. It is a job, because the captions are written with the AI key, which only
        // the job runner holds. The answer is the job; its result lists each topic.
        if (parts.length === 5 && req.method === 'POST' && parts[4] === 'networks') {
          const [, , netBrand = '', netPlan = ''] = parts.map(decodeURIComponent);
          scope.guard(netBrand, true);
          if (!brands().includes(netBrand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const body = await readJson(req);
          const network = body['network'];
          if (typeof network !== 'string' || !isNetwork(network)) throw new ReviewError('INVALID', `network must be one of ${NETWORKS.join(', ')}`);
          if (isStorePlan(netBrand, netPlan)) throw new CopyStageError('CONFLICT', 'a batch made from an online store cannot get another channel yet');
          const batch = new CopyStage(join(root, netBrand), netBrand).get(netPlan);
          if (batch.closedAt) throw new CopyStageError('CLOSED', 'this batch was put away, so it cannot be changed');
          if (batch.posts.some((p) => p.captions?.[network] !== undefined)) throw new CopyStageError('CONFLICT', 'the batch already has that network');
          // Never refused for lack of pictures: the words are written for every topic, the pictures are drawn for the soonest topics that fit in this week's room, and the weekly catch-up draws the rest as room comes.
          const { job, created } = jobs.enqueue({ kind: 'network', brand: netBrand, site: siteOf(netBrand), by: scope.by(body['by']), planFile: netPlan, network });
          return send(res, created ? 202 : 200, { job, created });
        }
        if (parts.length === 5 && req.method === 'POST' && parts[4] === 'draw') {
          const [, , drawBrand = '', drawPlan = ''] = parts.map(decodeURIComponent);
          scope.guard(drawBrand, true);
          if (!brands().includes(drawBrand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const drawBody = await readJson(req);
          const by = scope.by(drawBody['by']);
          // The client the posters belong to (the name its channels are connected under); the website's own name when none is given.
          const client = caller.role === 'product' || drawBody['client'] === undefined ? drawBrand : text(drawBody['client'], 63);
          if (!CLIENT_NAME.test(client)) throw new ReviewError('INVALID', 'client must be lowercase letters, digits and dashes');
          const batch = new CopyStage(join(root, drawBrand), drawBrand).get(drawPlan);
          if (batch.closedAt) throw new CopyStageError('CLOSED', 'this batch was put away, so it cannot be drawn');
          // A batch of several weeks is drawn one week at a time: the week asked for (its Monday), else the first one not drawn yet.
          const weeks = weeksOf(batch);
          const askedWeek = drawBody['week'];
          if (askedWeek !== undefined && (typeof askedWeek !== 'string' || !weeks.includes(askedWeek))) throw new ReviewError('INVALID', 'week must be the Monday of one of this batch\'s weeks');
          const drawSite = siteOf(drawBrand);
          // A batch with days is drawn by the post: each draw covers the kept posts that have no picture yet, whose day is tomorrow or later, and makes only those final; the rest of the week
          // stays open, so more can be kept and drawn later (until the weekly picture limit, or their day, is reached). A week that an older draw already closed keeps its whole-week rule below.
          const today = todayIst();
          const brandJobs = jobs.list({ brand: drawBrand });
          const active = brandJobs.filter((j) => j.kind === 'draw' && j.planFile === drawPlan && (j.state === 'queued' || j.state === 'running'));
          const inFlight = new Set(active.flatMap((j) => j.postIds ?? []));
          const madeNow = madeFor(drawBrand, drawPlan);
          const week: string | undefined = weeks.length === 0 ? undefined : (askedWeek as string | undefined) ?? weeks.find((w) => drawCandidates(batch, w, madeNow, today, inFlight).length > 0) ?? weeks.find((w) => batch.weekDrawn?.[w] === undefined && batch.weekLapsed?.[w] === undefined) ?? weeks[0];
          const legacyJob = week !== undefined && brandJobs.some((j) => j.kind === 'draw' && j.planFile === drawPlan && j.week === week && j.postIds === undefined);
          const wholeWeek = week === undefined || batch.weekDrawn?.[week] !== undefined || batch.weekLapsed?.[week] !== undefined || legacyJob;
          if (!wholeWeek) {
            const ids = drawCandidates(batch, week, madeNow, today, inFlight);
            if (ids.length === 0) {
              // The same ask again while its draw runs is the same job (nothing is bought twice).
              const running = active.find((j) => j.week === week);
              if (running) return send(res, 200, { job: running, created: false });
              throw new CopyStageError('REJECTED', 'keep at least one post whose day has not passed before drawing');
            }
            const needed = neededPictures({ posts: batch.posts.filter((p) => ids.includes(p.postId)) }, week, madeNow, readConnected(join(root, drawBrand)));
            assertPictureRoom(drawBrand, needed);
            registerManualRelease({ brandDir: join(root, drawBrand), siteBrand: drawBrand, client, site: drawSite, planFile: drawPlan });
            const { job, created } = jobs.enqueue({ kind: 'draw', brand: drawBrand, site: drawSite, by, planFile: drawPlan, week, postIds: ids });
            return send(res, created ? 202 : 200, { job, created });
          }
          const inWeek = (post: { date?: string }): boolean => week === undefined || weekOfPost(post) === week;
          // A batch (or a week of it) already asked for or drawn answers with its job; a draw buys pictures, so it is only ever started once. After a draw has failed,
          // "retry" asks for one more that draws only the kept posts that still have no picture.
          const latest = jobs.list({ brand: drawBrand }).find((j) => j.kind === 'draw' && j.planFile === drawPlan && j.week === week);
          const retry = drawBody['retry'] === true && latest?.state === 'failed';
          if (latest && !retry) return send(res, 200, { job: latest, created: false });
          const weekDone = week === undefined ? batch.drawnAt !== undefined : batch.weekDrawn?.[week] !== undefined || batch.weekLapsed?.[week] !== undefined || (batch.drawnAt !== undefined && weeks.length === 1);
          if (!latest && weekDone) throw new CopyStageError('ALREADY_DRAWN', week === undefined ? 'this batch was already drawn' : 'this week was already drawn');
          if (!batch.posts.some((p) => p.state === 'kept' && inWeek(p))) throw new CopyStageError('REJECTED', 'keep at least one post before drawing');
          // A product's customer may draw only so many pictures a channel a week: one for every kept post for every network it is written for, less what a failed draw already made.
          const needed = neededPictures(batch, week, madeFor(drawBrand, drawPlan), readConnected(join(root, drawBrand)));
          assertPictureRoom(drawBrand, needed);
          // Approved posters of this batch reach the calendar through the campaign runner's release pass, for this client and only the networks written for.
          // The record is made first: a draw that is queued without it would buy pictures that could never be released.
          registerManualRelease({ brandDir: join(root, drawBrand), siteBrand: drawBrand, client, site: drawSite, planFile: drawPlan });
          const { job, created } = jobs.enqueue({ kind: 'draw', brand: drawBrand, site: drawSite, by, planFile: drawPlan, ...(week ? { week } : {}), ...(retry ? { retry: true } : {}) });
          return send(res, created ? 202 : 200, { job, created });
        }
        // Runs the checks of an edit on words that are not saved: nothing changes, and it works after a draw too.
        if (parts.length === 6 && req.method === 'POST' && verb === 'check') {
          scope.guard(brand, true);
          if (!brands().includes(brand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const body = await readJson(req);
          const facts = (await loadFacts(join(root, brand)))?.facts ?? [];
          checkCopyWords({ brandDir: join(root, brand), planFile, postId, ...(typeof body['headline'] === 'string' ? { headline: body['headline'] } : {}), ...(typeof body['caption'] === 'string' ? { caption: body['caption'] } : {}), ...(typeof body['network'] === 'string' ? { network: body['network'] } : {}), facts, ...ownWordsOf(brand) });
          return send(res, 200, { ok: true });
        }
        if (parts.length === 6 && req.method === 'PUT' && verb === 'edit') {
          scope.guard(brand, true);
          if (!brands().includes(brand)) throw new ReviewError('NOT_FOUND', 'no such brand');
          const body = await readJson(req);
          refuseIfDrawAsked(brand, planFile, postId);
          const brandDir = join(root, brand);
          const facts = (await loadFacts(brandDir))?.facts ?? [];
          const headline = typeof body['headline'] === 'string' ? body['headline'] : undefined;
          const caption = typeof body['caption'] === 'string' ? body['caption'] : undefined;
          const network = typeof body['network'] === 'string' ? body['network'] : undefined;
          const brandName = typeof body['brandName'] === 'string' ? body['brandName'] : undefined;
          const domain = typeof body['domain'] === 'string' ? body['domain'] : undefined;
          const signoffDefaults = signoffDefaultsOf(brand);
          return send(res, 200, { batch: editCopy({ brandDir, brand, planFile, postId, ...(headline !== undefined ? { headline } : {}), ...(caption !== undefined ? { caption } : {}), ...(network !== undefined ? { network } : {}), ...(brandName !== undefined ? { brandName } : {}), ...(domain !== undefined ? { domain } : {}), ...(signoffDefaults ? { signoffDefaults } : {}), by: scope.by(body['by']), facts, ...ownWordsOf(brand) }) });
        }
        return send(res, 404, { error: 'Not found' });
      }
      // Where the customer's plan ends: the last post day of every batch not put away (drawn ones included), so the product can offer the next month in time.
      if (parts[0] === 'review' && parts[1] === 'plan' && parts.length === 2) {
        if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const planBrand = caller.role === 'product' ? caller.brand : url.searchParams.get('brand') ?? '';
        scope.guard(planBrand, false);
        if (!brands().includes(planBrand) || weeklyLimitOf(planBrand) === undefined) throw new ReviewError('NOT_FOUND', 'no such brand');
        const days = new CopyStage(join(root, planBrand), planBrand).list().filter((b) => !b.closedAt).flatMap((b) => b.posts.flatMap((p) => (p.date ? [p.date] : []))).sort();
        return send(res, 200, { brand: planBrand, endsOn: days.at(-1) ?? null, startsOn: days[0] ?? null });
      }
      // The networks the customer has connected accounts for, written by the product API whenever it looks at her channels: the draw buys no picture for any other.
      if (parts[0] === 'review' && parts[1] === 'connected' && parts.length === 2) {
        if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed' });
        if (caller.role !== 'product') return send(res, 404, { error: 'Not found' });
        const body = await readJson(req);
        if (!Array.isArray(body['networks'])) throw new ReviewError('INVALID', 'networks must be a list');
        // The brand's folder is made by its first job, which may not have run yet when the product first looks at her channels: a brand the product owns is told anyway.
        if (!brands().includes(caller.brand)) {
          if (owners.get(caller.brand)?.productId !== caller.productId) throw new ReviewError('NOT_FOUND', 'no such brand');
          mkdirSync(join(root, caller.brand), { recursive: true });
        }
        return send(res, 200, writeConnected(join(root, caller.brand), body['networks'] as unknown[], (options.now ?? (() => new Date()))()));
      }
      // The end of the customer's paid period, told by the product API (see plan-end.ts): PUT {"endDate": "YYYY-MM-DD" | null} sets or clears it, GET reads it. From that day on no job is accepted for her.
      if (parts[0] === 'review' && parts[1] === 'billing-end' && parts.length === 2) {
        if (caller.role !== 'product') return send(res, 404, { error: 'Not found' });
        if (req.method === 'GET') return send(res, 200, { endDate: readPlanEnd(join(root, caller.brand)) });
        if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed' });
        const body = await readJson(req);
        const endDate = body['endDate'];
        if (endDate !== null && !isRealDay(endDate)) throw new ReviewError('INVALID', 'endDate must be a real day as YYYY-MM-DD, or null');
        // Like automatic posting, this may be told before her first batch exists: the brand is claimed for the product the way its first job would, so the end is known
        // when that first job (and every weekly timer after it) runs.
        if (owners.claim(caller.brand, caller.productId, () => existsSync(join(root, caller.brand)) || jobs.list({ brand: caller.brand }).length > 0) === 'taken') throw new ReviewError('CONFLICT', 'that brand name is not available');
        mkdirSync(join(root, caller.brand), { recursive: true });
        return send(res, 200, { ...writePlanEnd(join(root, caller.brand), endDate as string | null, (options.now ?? (() => new Date()))()), endDate });
      }
      // Automatic posting, the customer's own choice, told by the product with her consent (see auto-posting.ts). PUT {"channels": ["instagram", ...], "safetyHours"?, "by"} sets the
      // channels it is on for (an empty list switches it off); GET reads it.
      if (parts[0] === 'review' && parts[1] === 'auto-posting' && parts.length === 2) {
        if (caller.role !== 'product') return send(res, 404, { error: 'Not found' });
        if (req.method === 'GET') return send(res, 200, { autoPosting: readAutoPosting(join(root, caller.brand)) });
        if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed' });
        const body = await readJson(req);
        if (!Array.isArray(body['channels'])) throw new ReviewError('INVALID', 'channels must be a list');
        // She may choose before her first batch exists: the brand is claimed for the product the way its first job would.
        if (owners.claim(caller.brand, caller.productId, () => existsSync(join(root, caller.brand)) || jobs.list({ brand: caller.brand }).length > 0) === 'taken') throw new ReviewError('CONFLICT', 'that brand name is not available');
        mkdirSync(join(root, caller.brand), { recursive: true });
        try {
          const saved = writeAutoPosting(join(root, caller.brand), { channels: body['channels'] as unknown[], ...(body['safetyHours'] !== undefined ? { safetyHours: body['safetyHours'] as number } : {}), by: scope.by(body['by']) }, (options.now ?? (() => new Date()))());
          autoPass();
          return send(res, 200, { autoPosting: saved });
        } catch (error) {
          if (error instanceof AutoPostingError) throw new ReviewError('INVALID', error.message);
          throw error;
        }
      }
      // What a product's customer has drawn this week for each channel and what is left (read only). Staff may read a product brand's with ?brand=.
      if (parts[0] === 'review' && parts[1] === 'limits' && parts.length === 2) {
        if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const limitBrand = caller.role === 'product' ? caller.brand : url.searchParams.get('brand') ?? '';
        scope.guard(limitBrand, false);
        const limit = weeklyLimitOf(limitBrand);
        if (limit === undefined) throw new ReviewError('NOT_FOUND', 'no such brand');
        // A ledger that cannot be found while this brand already has pictures means the service is looking in a different place from the engine (PAID_LEDGER_FILE set in one
        // place and not the other): the count would read 0 and the limit would look untouched. It is refused instead of showing a wrong number.
        if (!existsSync(ledgerFile) && new ReviewStore(join(root, limitBrand), limitBrand).list().length > 0) {
          console.error(`the paid-call ledger ${ledgerFile} does not exist, but ${limitBrand} already has pictures: the engine writes it somewhere else (check PAID_LEDGER_FILE in the engine's and the review service's settings)`);
          throw new ReviewError('LOCKED', 'the pictures used this week cannot be counted: the paid-call ledger was not found where the poster service looks for it');
        }
        const { week, used } = pictureUsage(limitBrand);
        return send(res, 200, { brand: limitBrand, week: { from: week.from, to: week.to, restart: week.restart }, limit, channels: NETWORKS.map((network) => ({ network, limit, used: used[network], left: Math.max(0, limit - used[network]) })) });
      }
      // What was put away because nobody decided in time (read only): a product sees its own brand's, staff see all.
      if (parts[0] === 'review' && parts[1] === 'expiry' && parts.length === 2 && req.method === 'GET') {
        const since = url.searchParams.get('since') ?? undefined;
        return send(res, 200, { expired: readExpiry(root, { ...(caller.role === 'product' ? { brand: caller.brand } : {}), ...(since ? { since } : {}) }) });
      }
      // What is being made for each client's plans, for the dashboard's status panel. Read only.
      if (parts[0] === 'review' && parts[1] === 'campaigns' && parts.length === 2) {
        if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        if (caller.role === 'product') return send(res, 404, { error: 'Not found' });
        return send(res, 200, { campaigns: await listCampaigns(options.brandsRoot) });
      }
      // Approve a whole topic in one step: every network's picture of it that is waiting. Each is still its own decision, on its own exact version.
      if (parts[0] === 'review' && parts[1] === 'topics' && parts.length === 6 && parts[5] === 'approve' && req.method === 'POST') {
        const [, , topicBrand = '', topicPlan = '', topicPost = ''] = parts.map(decodeURIComponent);
        scope.guard(topicBrand, true);
        if (!brands().includes(topicBrand)) throw new ReviewError('NOT_FOUND', 'no such brand');
        const by = scope.by((await readJson(req))['by']);
        const topicStore = storeFor(topicBrand);
        const ofTopic = topicStore.list().filter((i) => i.version.postId === topicPost && i.version.planFile === topicPlan);
        const waiting = ofTopic.filter((i) => i.status === 'pending');
        if (waiting.length === 0) {
          // A repeated request (a double click) gets the same answer as the first, never an error and never a second decision.
          const already = ofTopic.filter((i) => i.status === 'approved');
          if (already.length === 0) throw new ReviewError('NOT_FOUND', 'nothing is waiting for approval for that topic');
          return send(res, 200, { decisions: already.map((i) => ({ versionId: i.version.versionId, network: i.version.network ?? null, status: i.status })), already: true });
        }
        const decisions = waiting.map((i) => { topicStore.approve(i.version.versionId, by); return { versionId: i.version.versionId, network: i.version.network ?? null, status: topicStore.get(i.version.versionId).status }; });
        retimeLate(topicBrand, topicPlan, topicPost);
        requestRelease(root);
        return send(res, 200, { decisions });
      }
      // Whether the weekly carousel is switched on for the customer: made by the system on the Thursday before each week, for her to approve.
      if (parts[0] === 'review' && parts[1] === 'carousel-weekly' && parts.length === 2) {
        if (caller.role !== 'product') return send(res, 404, { error: 'Not found' });
        const weeklyDir = join(root, caller.brand);
        if (req.method === 'GET') return send(res, 200, { enabled: readCarouselWeekly(weeklyDir) });
        if (req.method === 'PUT') {
          // She may switch it on before her first batch exists: the brand is claimed for the product the way its first job would, so the first batch already has the weekly rhythm.
          if (owners.claim(caller.brand, caller.productId, () => existsSync(join(root, caller.brand)) || jobs.list({ brand: caller.brand }).length > 0) === 'taken') throw new ReviewError('CONFLICT', 'that brand name is not available');
          mkdirSync(weeklyDir, { recursive: true });
          const body = await readJson(req);
          if (typeof body['enabled'] !== 'boolean') throw new ReviewError('INVALID', 'enabled must be true or false');
          writeCarouselWeekly(weeklyDir, body['enabled']);
          return send(res, 200, { enabled: body['enabled'] });
        }
        return send(res, 405, { error: 'Method not allowed' });
      }
      // Personal brand: the person's own setup (profile, consent, material), what they decided about each line, and posts written from it. A product sees only its own brand.
      if (parts[0] === 'review' && parts[1] === 'person') {
        const personBrand = caller.role === 'product' ? caller.brand : url.searchParams.get('brand') ?? '';
        if (!BRAND.test(personBrand)) return send(res, 400, { error: 'brand is not a brand name' });
        const personDir = join(root, personBrand);
        if (parts.length === 2 && req.method === 'GET') {
          // A brand that is not this customer's yet is simply not set up: she learns nothing about anyone else's.
          if (caller.role === 'product' && owners.get(personBrand)?.productId !== caller.productId) return send(res, 200, { setUp: false });
          scope.guard(personBrand, false);
          const record = readPerson(personDir);
          return send(res, 200, record === null ? { setUp: false } : personAnswer(personBrand, personDir, record));
        }
        if (parts.length === 2 && req.method === 'POST') {
          // A full setup (three earlier posts and the typed lines) is longer than other requests, more so in a language with longer letters.
          const body = await readJson(req, MAX_PERSON_BYTES);
          if (caller.role === 'product' && owners.claim(personBrand, caller.productId, () => existsSync(personDir) || jobs.list({ brand: personBrand }).length > 0) === 'taken') throw new ReviewError('CONFLICT', 'that brand name is already used');
          scope.guard(personBrand, true);
          const strings = (v: unknown, max: number, each: number): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, each)).filter(Boolean).slice(0, max) : []);
          const profile = { name: text(body['name'], 80), role: text(body['role'], 160), knownFor: text(body['knownFor'], 240), audience: text(body['audience'], 240), tone: text(body['tone'], 160), samples: strings(body['samples'], 3, 900), avoid: strings(body['avoid'], 10, 80) };
          // "links" is the whole list; "link" is what a product sends that knows of one only.
          const typedLinks = Array.isArray(body['links']) ? body['links'].filter((x): x is string => typeof x === 'string').slice(0, 20) : typeof body['link'] === 'string' ? [body['link']] : [];
          if (profile.name === '') throw new ReviewError('INVALID', 'say your name');
          if (body['consent'] !== true) throw new ReviewError('INVALID', 'confirm that this material is yours to use');
          try {
            const links = shareLinks(typedLinks);
            const before = readPerson(personDir);
            const saved = savePerson(personDir, { id: `p-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`, profile: { ...profile, ...(links[0] === undefined ? {} : { links, link: links[0] }) }, material: typeof body['material'] === 'string' ? (body['material'] as string).slice(0, 6000) : '', ...(typeof body['about'] === 'string' ? { about: (body['about'] as string).slice(0, 3000) } : {}), consentBy: scope.by(body['by']) || profile.name, now: new Date(nowMs()) });
            ensurePersonBrand(personDir, profile);
            return send(res, 200, personAnswer(personBrand, personDir, saved.record, before));
          } catch (error) {
            if (error instanceof PersonSetupError) throw new ReviewError('INVALID', error.message);
            throw error;
          }
        }
        // The resume itself: the raw file (PDF, Word or text, 5 MB at most) is read to text, cleaned and thrown away; only the cleaned lines are kept.
        // "scan" reads it only to fill in the setup boxes: nothing at all is saved.
        if (parts.length === 3 && (parts[2] === 'material' || parts[2] === 'scan') && req.method === 'PUT') {
          const scanOnly = parts[2] === 'scan';
          if (!scanOnly) scope.guard(personBrand, true);
          else if (caller.role === 'product' && personBrand !== caller.brand) throw new ReviewError('NOT_FOUND', 'no such brand');
          const name = (url.searchParams.get('name') ?? 'material.txt').replace(/[^A-Za-z0-9._-]/g, '_').slice(-60);
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req) {
            size += (chunk as Buffer).length;
            if (size > MAX_MATERIAL_BYTES) throw new ReviewError('INVALID', 'the file is larger than 5 MB');
            chunks.push(chunk as Buffer);
          }
          const dir = await mkdtemp(join(tmpdir(), 'person-material-'));
          try {
            const file = join(dir, name);
            await writeFile(file, Buffer.concat(chunks), { mode: 0o600 });
            const textOf = await readMaterialText({ path: file }).catch((error: unknown) => { throw new ReviewError('INVALID', error instanceof Error ? error.message : 'the file could not be read'); });
            if (scanOnly) return send(res, 200, { suggestion: suggestFromResume(textOf) });
            const before = readPerson(personDir);
            const saved = setMaterial(personDir, textOf, new Date(nowMs()));
            return send(res, 200, personAnswer(personBrand, personDir, saved.record, before));
          } catch (error) {
            if (error instanceof PersonSetupError) throw new ReviewError('INVALID', error.message);
            throw error;
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
        // Topics of the week: a web search the person asks for. It runs as a job, since only the job runner holds the key.
        if (parts.length === 3 && parts[2] === 'trends' && req.method === 'POST') {
          scope.guard(personBrand, true);
          const body = await readJson(req);
          const record = readPerson(personDir);
          if (record === null) throw new ReviewError('INVALID', 'set up your personal brand first');
          const now = trendsOf(personBrand, personDir, record);
          if (now.state === 'finding') return send(res, 200, personAnswer(personBrand, personDir, record));
          if (!now.canFind) throw new ReviewError('INVALID', 'You have looked for topics a few times this week. Try again next week.');
          jobs.enqueue({ kind: 'trends', brand: personBrand, site: 'https://person.invalid', by: scope.by(body['by']) || 'person' });
          return send(res, 202, personAnswer(personBrand, personDir, record));
        }
        // One question about each of a few of the person's own lines: asked as a job, since only the job runner holds the key.
        if (parts.length === 3 && parts[2] === 'questions' && req.method === 'POST') {
          scope.guard(personBrand, true);
          const body = await readJson(req);
          const record = readPerson(personDir);
          if (record === null) throw new ReviewError('INVALID', 'set up your personal brand first');
          const now = storiesOf(personBrand, personDir, record);
          if (now.state === 'finding') return send(res, 200, personAnswer(personBrand, personDir, record));
          if (linesToAsk(personDir, record).length === 0) throw new ReviewError('INVALID', 'There is nothing left to ask about. Add your resume or a few lines about yourself.');
          if (!now.canFind) throw new ReviewError('INVALID', 'You have asked for new questions a few times this week. Try again next week.');
          jobs.enqueue({ kind: 'questions', brand: personBrand, site: 'https://person.invalid', by: scope.by(body['by']) || 'person' });
          return send(res, 202, personAnswer(personBrand, personDir, record));
        }
        // What the person answered, all of it or nothing: kept as their own words, and one post for each answer is asked for.
        if (parts.length === 3 && parts[2] === 'stories' && req.method === 'POST') {
          scope.guard(personBrand, true);
          const body = await readJson(req, MAX_PERSON_BYTES);
          const asked = readQuestions(personDir)?.questions ?? [];
          const given = Array.isArray(body['answers']) ? (body['answers'] as unknown[]) : [];
          if (given.length === 0 || given.length > MAX_QUESTIONS) throw new ReviewError('INVALID', 'Answer at least one question first.');
          const answers = given.map((item) => {
            const { factId, text: said } = (typeof item === 'object' && item !== null ? item : {}) as { factId?: unknown; text?: unknown };
            const question = asked.find((q) => q.factId === factId);
            if (question === undefined || typeof said !== 'string') throw new ReviewError('INVALID', 'One of these questions is no longer in your list. Reload the page and try again.');
            return { ...question, text: said };
          });
          if (new Set(answers.map((a) => a.factId)).size !== answers.length) throw new ReviewError('INVALID', 'Answer each question once.');
          if (jobs.list({ brand: personBrand }).some((j) => j.kind === 'person' && (j.state === 'queued' || j.state === 'running'))) throw new ReviewError('INVALID', 'Your posts are still being written. Try again when they are ready.');
          let startDate: string | undefined;
          try {
            if (body['startDate'] !== undefined) startDate = checkStartDate(body['startDate'], nowMs());
            saveStories(personDir, answers);
          } catch (error) {
            if (error instanceof RhythmError || error instanceof PersonSetupError) throw new ReviewError('INVALID', error.message);
            throw error;
          }
          const { job, created } = jobs.enqueue({ kind: 'person', brand: personBrand, site: 'https://person.invalid', by: scope.by(body['by']) || 'person', networks: ['linkedin'], days: Math.min(answers.length, MAX_PERSON_COUNT), ...(startDate ? { startDate } : {}) });
          return send(res, created ? 202 : 200, { job, created });
        }
        // What the person says about one of those topics: kept as their own line, and the next posts are asked for with this one first.
        if (parts.length === 3 && parts[2] === 'view' && req.method === 'POST') {
          scope.guard(personBrand, true);
          const body = await readJson(req);
          const idea = readTrends(personDir)?.ideas.find((i) => i.id === body['ideaId']);
          if (idea === undefined) throw new ReviewError('INVALID', 'That topic is no longer in your list. Choose another.');
          if (typeof body['text'] !== 'string') throw new ReviewError('INVALID', 'Write what you think about this topic first.');
          if (jobs.list({ brand: personBrand }).some((j) => j.kind === 'person' && (j.state === 'queued' || j.state === 'running'))) throw new ReviewError('INVALID', 'Your posts are still being written. Try again when they are ready.');
          let startDate: string | undefined;
          try {
            if (body['startDate'] !== undefined) startDate = checkStartDate(body['startDate'], nowMs());
            saveView(personDir, idea, body['text']);
          } catch (error) {
            if (error instanceof RhythmError || error instanceof PersonSetupError) throw new ReviewError('INVALID', error.message);
            throw error;
          }
          const { job, created } = jobs.enqueue({ kind: 'person', brand: personBrand, site: 'https://person.invalid', by: scope.by(body['by']) || 'person', networks: ['linkedin'], days: DEFAULT_PERSON_COUNT, topicId: idea.id, ...(startDate ? { startDate } : {}) });
          return send(res, created ? 202 : 200, { job, created });
        }
        if (parts.length === 3 && parts[2] === 'facts' && req.method === 'POST') {
          scope.guard(personBrand, true);
          const body = await readJson(req);
          if (body['decision'] === 'add') {
            if (typeof body['section'] !== 'string' || typeof body['text'] !== 'string') throw new ReviewError('INVALID', 'section and text are needed to add a line');
            try {
              const record = addLine(personDir, body['section'], body['text']);
              return send(res, 200, personAnswer(personBrand, personDir, record));
            } catch (error) {
              if (error instanceof PersonSetupError) throw new ReviewError('INVALID', error.message);
              throw error;
            }
          }
          if (typeof body['factId'] !== 'string' || (body['decision'] !== 'confirm' && body['decision'] !== 'remove' && body['decision'] !== 'edit')) throw new ReviewError('INVALID', 'factId and decision (confirm, remove or edit) are needed');
          if (body['decision'] === 'edit' && typeof body['text'] !== 'string') throw new ReviewError('INVALID', 'text is needed to edit a line');
          try {
            const before = readPerson(personDir);
            const record = body['decision'] === 'edit' ? editFact(personDir, body['factId'], body['text'] as string) : decidePersonFact(personDir, body['factId'], body['decision']);
            return send(res, 200, personAnswer(personBrand, personDir, record, before));
          } catch (error) {
            if (error instanceof PersonSetupError) throw new ReviewError('INVALID', error.message);
            throw error;
          }
        }
        return send(res, 405, { error: 'Method not allowed' });
      }
      // The topics a customer asked for in her own words (a product sees its own), newest first, the last ten, each with where it stands, its words and what drawing it would cost.
      if (parts[0] === 'review' && parts[1] === 'topic-requests' && parts.length === 2 && req.method === 'GET') {
        const topicsBrand = caller.role === 'product' ? caller.brand : url.searchParams.get('brand') ?? '';
        if (!BRAND.test(topicsBrand)) return send(res, 400, { error: 'brand is not a brand name' });
        scope.guard(topicsBrand, false);
        if (!brands().includes(topicsBrand)) return send(res, 200, { requests: [] });
        const topicsDir = join(root, topicsBrand);
        return send(res, 200, { requests: topicRequests({ brandDir: topicsDir, brand: topicsBrand, jobs: jobs.list({ brand: topicsBrand }), made: (planFile) => madeFor(topicsBrand, planFile), connected: readConnected(topicsDir) }) });
      }
      // The carousels made for a brand (a product sees its own), newest first, with where each stands.
      if (parts[0] === 'review' && parts[1] === 'carousels' && parts.length === 2 && req.method === 'GET') {
        const listBrand = caller.role === 'product' ? caller.brand : url.searchParams.get('brand') ?? '';
        if (!BRAND.test(listBrand)) return send(res, 400, { error: 'brand is not a brand name' });
        scope.guard(listBrand, false);
        if (!brands().includes(listBrand)) return send(res, 200, { carousels: [] });
        const listStore = storeFor(listBrand);
        const drawing = (id: string): boolean => jobs.list({ brand: listBrand }).some((j) => j.kind === 'carouseldraw' && j.carouselId === id && (j.state === 'queued' || j.state === 'running'));
        const carousels = readCarouselHistory(join(root, listBrand)).map((h) => {
          let count = 0;
          let headlines: string[] = [];
          const status = carouselStatusOf(h, drawing(h.id), () => {
            try {
              const shown = listStore.carouselSlides(h.id);
              count = shown.count;
              // What is printed on each slide, in order (a slide with no picture yet reads as empty), so a week grid needs no second call.
              headlines = shown.slides.map((item) => (item ? item.version.headline.replaceAll('|', '') : ''));
              return listStore.carouselStatus(h.id);
            } catch { return 'incomplete'; }
          });
          // A carousel whose slides are not drawn yet has its slides' words only.
          if (isTopicStage(h)) {
            headlines = topicWords(h).headlines;
            count = headlines.length;
          }
          return { id: h.id, topic: h.topic, date: h.date ?? h.createdAt, createdAt: h.createdAt, ...(h.planFile ? { planFile: h.planFile } : {}), count, status, headlines };
        }).reverse();
        return send(res, 200, { carousels });
      }
      // A carousel: shown whole, and approved or rejected as one step. Its pictures are served by the ordinary picture route, by each slide's version id.
      if (parts[0] === 'review' && parts[1] === 'carousels' && (parts.length === 4 || (parts.length === 5 && req.method === 'POST' && (parts[4] === 'approve' || parts[4] === 'reject' || parts[4] === 'move' || parts[4] === 'keep' || parts[4] === 'drop' || parts[4] === 'reset' || parts[4] === 'draw')))) {
        const carouselBrand = decodeURIComponent(parts[2] ?? '');
        const carouselId = decodeURIComponent(parts[3] ?? '');
        scope.guard(carouselBrand, parts.length === 5);
        if (!BRAND.test(carouselBrand) || !brands().includes(carouselBrand) || !/^[A-Za-z0-9._-]{1,80}$/.test(carouselId)) throw new ReviewError('NOT_FOUND', 'no such carousel');
        const carouselStore = storeFor(carouselBrand);
        if (parts.length === 5) {
          const body = await readJson(req);
          const by = scope.by(body['by']);
          // Another day of its own week, for a carousel that is waiting or approved (the pictures and the approval stay as they are); the release follows the new day.
          if (parts[4] === 'move') {
            if (typeof body['day'] !== 'string') throw new ReviewError('INVALID', 'day must be a day like 2026-11-25');
            try {
              const moved = moveCarousel({ brandDir: join(root, carouselBrand), id: carouselId, day: body['day'], today: todayIst(), status: carouselStatusOf(readCarouselHistory(join(root, carouselBrand)).find((h) => h.id === carouselId) ?? { id: carouselId, topic: '', createdAt: '' }, false, () => { try { return carouselStore.carouselStatus(carouselId); } catch { return 'incomplete'; } }) });
              if (moved.moved) requestRelease(root);
              return send(res, 200, { id: carouselId, date: moved.date, moved: moved.moved });
            } catch (error) {
              if (error instanceof CarouselMoveError) return send(res, error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400, { error: error.message, code: error.code });
              throw error;
            }
          }
          const carouselDir = join(root, carouselBrand);
          const drawActive = jobs.list({ brand: carouselBrand }).some((j) => j.kind === 'carouseldraw' && j.carouselId === carouselId && (j.state === 'queued' || j.state === 'running'));
          const stageError = (error: unknown): void => {
            if (!(error instanceof CarouselStageError)) throw error;
            send(res, error.code === 'NOT_FOUND' ? 404 : error.code === 'DAY_PASSED' ? 400 : 409, { error: error.message, code: error.code });
          };
          // Her choice about a topic whose slides are not drawn yet: keep, drop, or back to undecided.
          if (parts[4] === 'keep' || parts[4] === 'drop' || parts[4] === 'reset') {
            try {
              const entry = decideCarousel({ brandDir: carouselDir, id: carouselId, choice: parts[4] === 'keep' ? 'kept' : parts[4] === 'drop' ? 'dropped' : 'topic', today: todayIst(), drawActive });
              return send(res, 200, { id: carouselId, status: carouselStatusOf(entry, false, () => 'pending') });
            } catch (error) {
              return stageError(error);
            }
          }
          // The slides of a kept carousel are drawn on her ask: a job of its own (about 9 cents), the same ask again is the same job.
          if (parts[4] === 'draw') {
            const entry = readCarouselHistory(carouselDir).find((h) => h.id === carouselId);
            const problem = drawProblem(entry, todayIst());
            if (problem) return stageError(problem);
            const { job, created } = jobs.enqueue({ kind: 'carouseldraw', brand: carouselBrand, site: siteOf(carouselBrand), by, carouselId });
            return send(res, created ? 202 : 200, { job, created });
          }
          const stageNow = ((): string => { const e = readCarouselHistory(carouselDir).find((h) => h.id === carouselId); return e && isTopicStage(e) ? 'topic' : 'drawn'; })();
          if ((parts[4] === 'approve' || parts[4] === 'reject') && stageNow === 'topic') return send(res, 409, { error: 'this carousel is not drawn yet: keep it and draw it first', code: 'CONFLICT' });
          if (parts[4] === 'approve') {
            carouselStore.approveCarousel(carouselId, by);
            const carouselPlan = readCarouselHistory(join(root, carouselBrand)).find((h) => h.id === carouselId)?.planFile;
            if (carouselPlan) retimeLate(carouselBrand, carouselPlan, carouselId);
            // A customer's carousel reaches her calendar through a release record like her pictures do. It is made here too, so one made before the record was made with it (or for a
            // week that was never drawn) is not left unexported. It goes to the networks of its approved captions, and asking again changes nothing.
            if (caller.role === 'product') {
              try {
                const planFile = readCarouselHistory(join(root, carouselBrand)).find((h) => h.id === carouselId)?.planFile;
                const networks = carouselStore.carouselSlides(carouselId).captions.map((c) => c.version.network ?? '');
                if (planFile) registerManualRelease({ brandDir: join(root, carouselBrand), siteBrand: carouselBrand, client: carouselBrand, site: siteOf(carouselBrand), planFile, platforms: networks });
              } catch (error) {
                console.error(`could not make the release record of carousel ${carouselId}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
          if (parts[4] === 'reject') carouselStore.rejectCarousel(carouselId, by, text(body['reason'], 40) as never, text(body['comment'], 500) || undefined);
          requestRelease(root);
          return send(res, 200, { status: carouselStore.carouselStatus(carouselId) });
        }
        if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const entryNow = readCarouselHistory(join(root, carouselBrand)).find((h) => h.id === carouselId);
        // A carousel whose slides are not drawn yet shows its words (no picture): the topic, each slide's headline and the words for each channel.
        if (entryNow && isTopicStage(entryNow)) {
          const words = topicWords(entryNow);
          const active = jobs.list({ brand: carouselBrand }).some((j) => j.kind === 'carouseldraw' && j.carouselId === carouselId && (j.state === 'queued' || j.state === 'running'));
          const status = carouselStatusOf(entryNow, active, () => 'pending');
          return send(res, 200, {
            id: carouselId, count: words.headlines.length, status,
            slides: words.headlines.map((headline, index) => ({ position: index + 1, versionId: null, status, headline })),
            captions: words.captions.map((c) => ({ ...c, status })),
            reasons: REJECTION_REASONS,
          });
        }
        const { count, slides, captions } = carouselStore.carouselSlides(carouselId);
        return send(res, 200, {
          id: carouselId, count, status: carouselStore.carouselStatus(carouselId),
          slides: slides.map((item, index) => (item ? { position: index + 1, ...summary(item) } : { position: index + 1, versionId: null, status: 'missing' })),
          captions: captions.map((c) => summary(c)),
          reasons: REJECTION_REASONS,
        });
      }
      if (parts[0] !== 'review' || parts[1] !== 'posts') return send(res, 404, { error: 'Not found' });

      if (parts.length === 2) {
        if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const status = url.searchParams.get('status') ?? 'pending';
        if (!(STATUSES as readonly string[]).includes(status)) return send(res, 400, { error: `status must be one of ${STATUSES.join(', ')}` });
        // A brand whose log is damaged is reported, never silently left out: an owner must not be told "nothing is waiting" when the record is broken.
        const problems: Array<{ brand: string; message: string }> = [];
        const items = scope.visible(brands()).flatMap((brand) => {
          try {
            // A product sees its pictures one by one; the slides and captions of a carousel are shown with the carousel.
            const all = storeFor(brand).list().filter((i) => caller.role !== 'product' || !i.version.carousel);
            return status === 'all' ? all : status === 'open' ? all.filter((i) => i.status === 'pending' || i.status === 'held') : all.filter((i) => i.status === status);
          } catch (error) {
            if (error instanceof ReviewError && (error.code === 'TAMPERED' || error.code === 'LOCKED')) {
              problems.push({ brand, message: error.code === 'TAMPERED' ? 'The review record needs administrator recovery.' : 'The review record is busy or locked.' });
              return [];
            }
            throw error;
          }
        });
        const jobsOf = new Map<string, Job[]>();
        const redrawOf = (i: ReviewItem) => redrawFor(i, jobsOf.get(i.version.brand) ?? (jobsOf.set(i.version.brand, jobs.list({ brand: i.version.brand })), jobsOf.get(i.version.brand) as Job[]));
        return send(res, 200, { posts: items.sort((a, b) => b.version.createdAt.localeCompare(a.version.createdAt)).map((i) => summary(i, redrawOf(i))), problems, reasons: REJECTION_REASONS });
      }

      const versionId = decodeURIComponent(parts[2] ?? '');
      const action = parts[3];
      scope.guard(versionId.split('.')[0] ?? '', action === 'approve' || action === 'reject' || action === 'redraw' || action === 'words' || action === 'photo');
      const store = storeOf(versionId);
      // A slide or a caption of a carousel is decided with the whole carousel, never on its own: the customer approves, rejects or redraws the set.
      if (caller.role === 'product' && (action === 'approve' || action === 'reject' || action === 'redraw' || action === 'words') && store.get(versionId).version.carousel) throw new ReviewError('CONFLICT', 'this belongs to a carousel; decide the carousel as a whole');
      if (parts.length === 3 && req.method === 'GET') {
        const item = store.get(versionId);
        return send(res, 200, { ...item, ...redrawFor(item, jobs.list({ brand: item.version.brand })), history: store.history(item.version.postId, item.version.network ?? '').map((h) => summary(h)) });
      }
      if (parts.length === 4 && action === 'image' && req.method === 'GET') {
        const bytes = store.previewBytes(versionId);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': bytes.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
        return void res.end(bytes);
      }
      if (parts.length === 4 && action === 'logo' && req.method === 'GET') {
        const { path, ext } = store.logoPath(versionId);
        const bytes = readFileSync(path);
        const type = ({ '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' } as Record<string, string>)[ext] ?? 'application/octet-stream';
        // The logo is a file from a website: it is shown only as a picture, and nothing in it may run.
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox" });
        return void res.end(bytes);
      }
      if (parts.length === 4 && action === 'download' && req.method === 'GET') {
        const { bytes, version } = store.approvedFile(versionId);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': bytes.length, 'Content-Disposition': `attachment; filename="${version.postId}-v${version.versionNumber}.jpg"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
        return void res.end(bytes);
      }
      // New words for a picture that was already drawn: the same picture with a new caption, for its own network, checked like any edit and approved again.
      // The headline is on the picture, so it cannot change here (that is a new picture).
      if (parts.length === 4 && action === 'words' && req.method === 'POST') {
        const body = await readJson(req);
        if (body['headline'] !== undefined) throw new ReviewError('INVALID', 'the headline is printed on the picture; a new headline needs a new picture');
        if (typeof body['caption'] !== 'string') throw new ReviewError('INVALID', 'caption must be text');
        const item = store.get(versionId);
        const v = item.version;
        const facts = (await loadFacts(join(root, v.brand)))?.facts ?? [];
        const { caption } = checkNewWords({ caption: body['caption'], wasHeadline: v.headline, wasCaption: v.caption, ...(v.network && isNetwork(v.network) ? { network: v.network } : {}), factIds: v.factIds, facts, ...ownWordsOf(v.brand) });
        // The hashtags the version already carries stay; only the words change. A person's are the ones they typed.
        const { hashtags } = splitTrailingHashtags(isPersonBrand(join(root, v.brand)) ? body['caption'].trim() : v.caption);
        const created = store.addCaptionVersion(versionId, composeVariant({ caption, hashtags }), scope.by(body['by']));
        const made = store.get(created.versionId);
        return send(res, 200, { version: summary(made, redrawFor(made, jobs.list({ brand: v.brand }))) });
      }
      // The person's own photo instead of the drawn picture: the raw JPEG, cleaned of everything but the picture. Only a personal brand has this, and it needs approving again.
      if (parts.length === 4 && action === 'photo' && req.method === 'PUT') {
        const v = store.get(versionId).version;
        if (!isPersonBrand(join(root, v.brand))) throw new ReviewError('CONFLICT', 'only a personal brand\'s post can carry your own photo');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > MAX_MATERIAL_BYTES) throw new ReviewError('INVALID', 'That photo is larger than 5 MB. Choose a smaller one.');
          chunks.push(chunk as Buffer);
        }
        const dir = await mkdtemp(join(tmpdir(), 'own-photo-'));
        try {
          const photo = cleanPhoto(Buffer.concat(chunks));
          const path = join(dir, 'photo.jpg');
          await writeFile(path, photo.bytes, { mode: 0o600 });
          const made = store.get(store.addPhotoVersion(versionId, { path, width: photo.width, height: photo.height }).versionId);
          return send(res, 200, { version: summary(made, redrawFor(made, jobs.list({ brand: v.brand }))) });
        } catch (error) {
          if (error instanceof PhotoError) throw new ReviewError('INVALID', error.message);
          throw error;
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      // Another picture for one network of a post: only the newest, not approved, and only as many times as the allowance says. Every picture still waits for approval.
      if (parts.length === 4 && action === 'redraw' && req.method === 'POST') {
        const body = await readJson(req);
        const item = store.get(versionId);
        const v = item.version;
        if (v.createdBy === 'store') throw new ReviewError('CONFLICT', 'this picture is the store\'s own photo, so it is not drawn again');
        if (item.status === 'approved') throw new ReviewError('CONFLICT', 'this poster is approved: withdraw it first, then it can be drawn again');
        if (item.status === 'superseded') throw new ReviewError('STALE', 'a newer picture of this post exists');
        const spec = { kind: 'redraw' as const, brand: v.brand, site: siteOf(v.brand), by: scope.by(body['by']), planFile: v.planFile, postId: v.postId, ...(v.network ? { network: v.network } : {}) };
        const earlier = jobs.list({ brand: v.brand }).filter((j) => j.key === keyOf(spec));
        const active = earlier.find((j) => j.state === 'queued' || j.state === 'running');
        if (active) return send(res, 200, { job: active, created: false });
        if (earlier.filter(countsAgainstCap).length >= redrawCap) throw new ReviewError('LIMIT', 'this poster has already been drawn again as many times as is allowed');
        if (v.network && isNetwork(v.network)) assertPictureRoom(v.brand, { [v.network]: 1 });
        const { job, created } = jobs.enqueue(spec);
        return send(res, created ? 202 : 200, { job, created });
      }
      if (parts.length === 4 && (action === 'approve' || action === 'reject') && req.method === 'POST') {
        const body = await readJson(req);
        const by = scope.by(body['by']);
        if (action === 'reject' && text(body['reason'], 40) === 'expired') throw new ReviewError('INVALID', 'that reason is only recorded by the system');
        const decision = action === 'approve' ? store.approve(versionId, by) : store.reject(versionId, by, text(body['reason'], 40) as never, text(body['comment'], 500) || undefined);
        if (action === 'approve') {
          const approved = store.get(versionId).version;
          retimeLate(versionId.split('.')[0] ?? '', approved.planFile, approved.postId);
        }
        // What is approved changed: the calendar follows now, not at the next timer.
        requestRelease(root);
        return send(res, 200, { decision, status: store.get(versionId).status });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      fail(res, error);
    }
  });
  // Nobody decided in time: look now and then, with no one acting. Only product-owned brands are ever touched.
  if (expiryDays > 0) {
    const sweep = (): void => {
      try {
        sweepExpired({ brandsRoot: root, owners, now: new Date(), days: expiryDays, ...(options.lockTimeoutMs ? { lockTimeoutMs: options.lockTimeoutMs } : {}) });
      } catch (error) {
        console.error(`expiry sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const timer = setInterval(sweep, options.sweepEveryMs ?? 3_600_000);
    timer.unref();
    server.on('listening', sweep);
    server.on('close', () => clearInterval(timer));
  }
  // Customers who chose automatic posting: their topics are kept and the pictures that passed the checks are approved inside the safety window. It runs on its own, often,
  // so "as soon as they pass our checks" is a minute and not up to the ten the weekly draw waits; it also runs the moment she saves her choice.
  autoPass = (): void => {
    try {
      runAutoPosting({
        brandsRoot: root, owners, now: (options.now ?? (() => new Date()))(),
        isTopicPlan: (brand, planFile) => jobs.list({ brand }).some((j) => j.kind === 'topic' && j.planFileMade === planFile),
        approved: () => { requestRelease(root); },
        log: (m) => console.error(m),
      });
    } catch (error) {
      console.error(`automatic posting failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const autoEvery = options.autoPostingEveryMs ?? 60_000;
  if (autoEvery > 0 && process.env['AUTO_WEEK_DRAW'] !== 'false') {
    const autoTimer = setInterval(autoPass, autoEvery);
    autoTimer.unref();
    server.on('listening', autoPass);
    server.on('close', () => clearInterval(autoTimer));
  }
  // The weekly draw: a later week of a customer's batch is drawn by the system on the Thursday before it begins; a week that passed undrawn is given up.
  const weeklyEvery = options.weeklyDrawEveryMs ?? 600_000;
  if (weeklyEvery > 0 && process.env['AUTO_WEEK_DRAW'] !== 'false') {
    const weekly = (): void => {
      try {
        autoPass();
        runWeeklyDraws({
          brandsRoot: root, jobs, owners, now: (options.now ?? (() => new Date()))(), made: madeFor,
          automatic: (brand, batch) => isAutomaticBatch(readAutoPosting(join(root, brand)), batch),
          room: (brand, needed) => {
            try {
              assertPictureRoom(brand, needed);
              return null;
            } catch (error) {
              if (error instanceof PictureLimitError) return error.message;
              throw error;
            }
          },
          siteOf: (brand) => {
            try {
              return siteOf(brand);
            } catch {
              return null;
            }
          },
          register: (brand, planFile, site) => { registerManualRelease({ brandDir: join(root, brand), siteBrand: brand, client: brand, site, planFile }); },
          onLapse: (brand, planFile, week) => { recordExpiry(root, (options.now ?? (() => new Date()))(), { brand, kind: 'week', planFile, week }); },
        });
        // The weekly carousel of each customer who switched it on: made for the Friday of the week, from the Thursday before.
        runWeeklyCarousels({
          brandsRoot: root, jobs, owners, now: (options.now ?? (() => new Date()))(),
          made: (brand) => { const dir = join(root, brand); const st = storeFor(brand); return countedCarousels(readCarouselHistory(dir)).map((h) => ({ id: h.id, date: h.date ?? h.createdAt, rejected: ((): boolean => { try { return st.carouselStatus(h.id) === 'rejected'; } catch { return false; } })() })); },
          siteOf: (brand) => { try { return siteOf(brand); } catch { return null; } },
        });
        // Pictures a drawn topic still lacks for a connected channel (added later, or no room at the time): drawn as this week's room allows.
        runCatchUpDraws({
          brandsRoot: root, jobs, owners, now: (options.now ?? (() => new Date()))(), made: madeFor,
          roomFor: (brand, network) => { const limit = weeklyLimitOf(brand); return limit === undefined ? null : pictureRoomFor({ ledgerFile, brand, network, limit, now: (options.now ?? (() => new Date()))() }); },
          siteOf: (brand) => { try { return siteOf(brand); } catch { return null; } },
        });
      } catch (error) {
        console.error(`weekly draw failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const weeklyTimer = setInterval(weekly, weeklyEvery);
    weeklyTimer.unref();
    server.on('listening', weekly);
    server.on('close', () => clearInterval(weeklyTimer));
  }
  return server;
}

if (import.meta.main) {
  const secret = process.env['REVIEW_SECRET'];
  if (!secret || secret.length < 16) throw new Error('REVIEW_SECRET must be set to a secret of at least 16 characters');
  const brandsRoot = process.env['BRANDS_ROOT'] ?? resolve('brands');
  // Only one review service may run on a brands folder: a second one refuses to start instead of competing for the same log.
  let releaseService: () => void;
  try {
    releaseService = acquireLock(join(resolve(brandsRoot), '.review-service.lock'), { timeoutMs: 0 });
  } catch (error) {
    if (error instanceof LockError) throw new Error(`another review service is already running for ${brandsRoot} (${error.message})`);
    throw error;
  }
  process.on('exit', releaseService);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
  // REVIEW_PRODUCT_SECRETS="brandbasket:<secret>,other:<secret>": each product's own secret (at least 16 characters).
  const products = (process.env['REVIEW_PRODUCT_SECRETS'] ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '').map((entry) => {
    const at = entry.indexOf(':');
    return { id: entry.slice(0, at), secret: entry.slice(at + 1) };
  });
  const server = createReviewServer({ brandsRoot, secret, products });
  const port = Number(process.env['PORT'] ?? 4012);
  const host = process.env['HOST'] ?? '127.0.0.1';
  server.listen(port, host, () => {
    console.log(`review service listening on http://${host}:${port}`);
    const ledger = ledgerPathFor(brandsRoot, process.env);
    console.log(`the weekly picture count reads the paid-call ledger at ${ledger}${existsSync(ledger) ? '' : ' (not there yet: the engine has not written one, or it writes somewhere else; check PAID_LEDGER_FILE in both settings)'}`);
  });
}
