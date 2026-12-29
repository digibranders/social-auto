/**
 * A post approved after its time has passed (written at 11:00 for a 10:00 slot) would never be sent. When it is approved, its time moves to one hour after the
 * approval. When that hour already falls on the next day, it goes the next day at its own time, so nothing is posted around midnight. A time still ahead is left alone.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CopyStage, CopyStageError } from './copy-stage.ts';

const WHEN = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}):\d{2}([+-])(\d{2}):(\d{2})$/;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** The new time for a post approved now, in the post's own offset; null when its time does not move. */
export function nextSendTime(date: string, now: Date): string | null {
  const parts = WHEN.exec(date);
  const planned = Date.parse(date);
  if (!parts || Number.isNaN(planned) || planned > now.getTime()) return null;
  const [, clock, sign, hours, minutes] = parts as unknown as [string, string, '+' | '-', string, string];
  const offsetMs = (sign === '-' ? -1 : 1) * (Number(hours) * HOUR_MS + Number(minutes) * MINUTE_MS);
  const local = (ms: number): string => new Date(ms + offsetMs).toISOString().slice(0, 16);
  const later = local(Math.ceil((now.getTime() + HOUR_MS) / MINUTE_MS) * MINUTE_MS);
  const day = later.slice(0, 10);
  const time = day === local(now.getTime()).slice(0, 10) ? later.slice(11) : clock;
  return `${day}T${time}:00${sign}${hours}:${minutes}`;
}

/** Moves a just-approved post in its plan file when its time has passed. Returns the new time, or null when nothing changed. */
export function retimeIfPassed(input: { brandDir: string; brand: string; planFile: string; postId: string; now: Date }): string | null {
  const file = join(input.brandDir, input.planFile);
  if (!existsSync(file)) return null;
  const plan = JSON.parse(readFileSync(file, 'utf8')) as { posts?: Array<{ id?: string; date?: string }> };
  const entry = plan.posts?.find((p) => p.id === input.postId);
  if (!entry || typeof entry.date !== 'string') return null;
  const moved = nextSendTime(entry.date, input.now);
  if (moved === null) return null;
  const dayChanged = moved.slice(0, 10) !== entry.date.slice(0, 10);
  entry.date = moved;
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(plan, null, 2)}\n`);
  renameSync(temp, file);
  if (dayChanged) {
    try {
      new CopyStage(input.brandDir, input.brand).setDay(input.planFile, input.postId, moved.slice(0, 10));
    } catch (error) {
      // A plan with no topic list (made by hand, or a carousel) has no day to keep in step.
      if (!(error instanceof CopyStageError && error.code === 'NOT_FOUND')) throw error;
    }
  }
  return moved;
}
