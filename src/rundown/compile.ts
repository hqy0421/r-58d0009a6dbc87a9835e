import { overlaps, regionFor, requireFact, slotWindow } from '../schedule/model.ts';
import type { Announcement, Draft, Slot, Station, Window } from '../schedule/model.ts';

export type Segment = Window & {
  id: string; region: string; title: string;
  kind: 'show' | 'announcement' | 'makeup';
  slotId: string;
  makeupOf?: Slot['makeupOf'];
  /** 替播切片自身所切入的联播节目编号 */
  replaces?: string;
  /** 联播被替播窗切出的肩段所归属的联播节目编号 */
  shoulderOf?: string;
  /** 左肩＝替播窗之前保留的联播片段；右肩＝窗后保留的片段 */
  shoulder?: 'left' | 'right';
};
export type Interruption = Window & { announcementId: string; slotId: string; title: string };
export type Conflict = { region: string; left: string; right: string };
export type BoundaryIssue = {
  code: 'cut-window-out-of-bounds';
  region: string;
  /** 区域替播档编号与名称 */
  slot: string;
  slotTitle: string;
  /** 所替联播档编号与名称 */
  target: string;
  targetTitle: string;
  /** 替播窗（UTC 毫秒，左闭右开） */
  start: number;
  end: number;
  /** 所替联播的原计划时间窗 */
  targetStart: number;
  targetEnd: number;
  message: string;
};
export type Lane = { region: string; segments: Segment[]; interrupted: Interruption[] };
export type Compilation = { lanes: Lane[]; conflicts: Conflict[]; bounds: BoundaryIssue[] };
export type Version = Compilation & { id: string; issuedAt: string };

function segmentFromSlot(station: Station, slot: Slot, region: string): Segment {
  return {
    ...slotWindow(station, slot), id: 'slot:' + slot.id, region, title: slot.title,
    kind: slot.makeupOf ? 'makeup' : 'show', slotId: slot.id, makeupOf: slot.makeupOf,
    replaces: slot.region !== '*' ? slot.replaces : undefined
  };
}

function formatUtc(epoch: number) {
  return new Date(epoch).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}

/**
 * 用区域替播窗切分所替联播的切片：与窗相交的中段移除（该区间由替播档
 * 自身的切片占据），窗前、窗后仍非空的剩余部分分别成为左肩、右肩，
 * 时间保持联播原来的 UTC 时刻，不随替播窗移动。
 */
function carveReplacementWindow(lane: Lane, targetSlotId: string, cut: Window) {
  lane.segments = lane.segments.flatMap(part => {
    if (part.slotId !== targetSlotId || part.kind === 'announcement') return [part];
    if (!overlaps(cut, part)) return [part];
    const start = Math.max(cut.start, part.start);
    const end = Math.min(cut.end, part.end);
    const pieces: Segment[] = [];
    if (part.start < start) {
      pieces.push({ ...part, end: start, id: part.id + ':before', shoulderOf: targetSlotId, shoulder: 'left' });
    }
    if (end < part.end) {
      pieces.push({ ...part, start: end, id: part.id + ':after', shoulderOf: targetSlotId, shoulder: 'right' });
    }
    return pieces;
  });
}

function insertAnnouncement(lane: Lane, notice: Announcement) {
  lane.segments = lane.segments.flatMap(part => {
    if (!overlaps(notice, part)) return [part];
    const start = Math.max(notice.start, part.start);
    const end = Math.min(notice.end, part.end);
    lane.interrupted.push({ start, end, announcementId: notice.id, slotId: part.slotId, title: part.title });
    const remainder: Segment[] = [];
    if (part.start < start) remainder.push({ ...part, end: start, id: part.id + ':before' });
    if (end < part.end) remainder.push({ ...part, start: end, id: part.id + ':after' });
    return remainder;
  });
  lane.segments.push({
    id: 'notice:' + notice.id, slotId: notice.id, title: notice.title, region: lane.region,
    kind: 'announcement', start: notice.start, end: notice.end
  });
}

export function compile(station: Station, draft: Draft): Compilation {
  const conflicts: Conflict[] = [];
  const bounds: BoundaryIssue[] = [];
  const lanes = station.regions.map(({ id: region }) => {
    const regional = draft.slots.filter(slot => slot.region === region);
    const lane: Lane = {
      region,
      segments: draft.slots
        .filter(slot => slot.region === '*' || slot.region === region)
        .map(slot => segmentFromSlot(station, slot, region)),
      interrupted: []
    };

    // 窗口式替播：区域替播档按本区时区排出的时间窗就是替播窗，只切入它
    // 所指的联播节目；同一联播在窗前与窗后的原时间分别保留为两个肩段。
    // 其他区域没有该替播档，仍拿到完整的原联播档。
    for (const substitute of regional) {
      if (!substitute.replaces) continue;
      const target = draft.slots.find(slot => slot.id === substitute.replaces && slot.region === '*');
      if (!target) {
        conflicts.push({ region, left: 'slot:' + substitute.id, right: 'slot:' + substitute.replaces });
        continue;
      }
      const cut = slotWindow(station, substitute);
      const span = slotWindow(station, target);
      if (cut.start < span.start || cut.end > span.end) {
        bounds.push({
          code: 'cut-window-out-of-bounds',
          region, slot: substitute.id, slotTitle: substitute.title,
          target: target.id, targetTitle: target.title,
          start: cut.start, end: cut.end, targetStart: span.start, targetEnd: span.end,
          message: '替播窗越界：区域替播「' + substitute.title + '」的窗口 ' + formatUtc(cut.start) +
            ' 至 ' + formatUtc(cut.end) + ' 越出所替联播「' + target.title + '」的计划窗 ' +
            formatUtc(span.start) + ' 至 ' + formatUtc(span.end) + '；替播窗只能落在所替联播时间内'
        });
      }
      carveReplacementWindow(lane, target.id, cut);
    }

    lane.segments.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    for (let j = 0; j < lane.segments.length; j++) {
      for (let k = j + 1; k < lane.segments.length && lane.segments[k].start < lane.segments[j].end; k++) {
        conflicts.push({ region, left: lane.segments[j].id, right: lane.segments[k].id });
      }
    }
    const notices = draft.announcements.filter(notice => notice.region === '*' || notice.region === region)
      .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    const applied: Announcement[] = [];
    for (const notice of notices) {
      const intersection = applied.filter(previous => overlaps(previous, notice));
      if (intersection.length) {
        for (const previous of intersection) conflicts.push({ region, left: 'notice:' + previous.id, right: 'notice:' + notice.id });
      } else {
        insertAnnouncement(lane, notice);
        applied.push(notice);
      }
    }
    lane.segments.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    return lane;
  });
  return { lanes, conflicts, bounds };
}

export function activateNotice(station: Station, draft: Draft, notice: Announcement) {
  if (notice.region !== '*') regionFor(station, notice.region);
  requireFact(typeof notice.id === 'string' && /^[a-zA-Z0-9_-]{1,50}$/.test(notice.id), '请填写有效公告编号');
  requireFact(typeof notice.title === 'string' && notice.title.trim(), '请填写公告名称');
  requireFact(Number.isSafeInteger(notice.start) && Number.isSafeInteger(notice.end) &&
    notice.start >= 0 && notice.end <= 8640000000000000 && notice.start % 60000 === 0 && notice.end % 60000 === 0 &&
    notice.end > notice.start && notice.end - notice.start <= 3600000, '公告须为一小时内、对齐整分钟的 UTC 区间');
  requireFact(!draft.announcements.some(previous => previous.id === notice.id), '公告编号已存在');
  draft.announcements.push(notice);
}

export function publish(station: Station, draft: Draft, versions: Version[], now: string) {
  const result = compile(station, draft);
  requireFact(result.bounds.length === 0, result.bounds[0]?.message ?? '替播窗越出所替联播，已阻止签发');
  requireFact(result.conflicts.length === 0, '请先消除节目带中的冲突');
  const version = { ...result, id: 'v' + (versions.length + 1), issuedAt: now };
  versions.push(version);
  return version;
}

export function versionFor(versions: Version[], id: string) {
  const version = versions.find(candidate => candidate.id === id);
  requireFact(version, '未知签发版本 ' + id);
  return version;
}

export function laneFor(version: Version, region: string) {
  const lane = version.lanes.find(candidate => candidate.region === region);
  requireFact(lane, '版本中没有该区域');
  return lane;
}
