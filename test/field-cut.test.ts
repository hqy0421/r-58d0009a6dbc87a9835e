import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createDesk } from '../src/desk/server.ts';
import { compile, publish } from '../src/rundown/compile.ts';
import { sampleDraft, station } from '../src/schedule/fixture.ts';

const stamp = (time: string) => Date.parse('2026-11-01T' + time + ':00Z');

const middleCut = {
  id: 'local', title: '港口值班连线', region: 'harbor', date: '2026-11-01',
  time: '21:30', minutes: 10, replaces: 'field'
};

async function start() {
  const server = createDesk({ now: () => '2026-11-01T12:00:00.000Z' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  return {
    base,
    async api(path: string, body?: object, status = 200) {
      const response = await fetch(base + '/api/' + path, body ? {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      } : undefined);
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
}

test('middle cut keeps original times on both same-named shoulders; other regions keep the whole program', async t => {
  const { api, close } = await start();
  t.after(close);

  const saved = await api('slot', middleCut);
  assert.deepEqual(saved.bounds, []);
  const harbor = saved.lanes.find((lane: { region: string }) => lane.region === 'harbor');
  const ids = harbor.segments.map((segment: { id: string }) => segment.id);
  assert.ok(ids.includes('slot:field:before'));
  assert.ok(ids.includes('slot:field:after'));
  assert.ok(ids.includes('slot:local'));
  assert.ok(!ids.includes('slot:field'), '整档联播切片不应再出现在替播区域');

  const left = harbor.segments.find((segment: { id: string }) => segment.id === 'slot:field:before');
  const right = harbor.segments.find((segment: { id: string }) => segment.id === 'slot:field:after');
  const cut = harbor.segments.find((segment: { id: string }) => segment.id === 'slot:local');
  assert.equal(left.title, '田野来信');
  assert.equal(right.title, '田野来信');
  assert.equal(left.shoulder, 'left');
  assert.equal(right.shoulder, 'right');
  assert.equal(left.start, stamp('13:20'));
  assert.equal(left.end, stamp('13:30'));
  assert.equal(right.start, stamp('13:40'));
  assert.equal(right.end, stamp('13:55'));
  assert.equal(cut.start, stamp('13:30'));
  assert.equal(cut.end, stamp('13:40'));
  assert.equal(cut.replaces, 'field');

  for (const regionId of ['atlas', 'prairie']) {
    const lane = saved.lanes.find((lane: { region: string }) => lane.region === regionId);
    const whole = lane.segments.find((segment: { id: string }) => segment.id === 'slot:field');
    assert.ok(whole, regionId + ' 仍按整档联播对账');
    assert.equal(whole.start, stamp('13:20'));
    assert.equal(whole.end, stamp('13:55'));
    assert.ok(!lane.segments.some((segment: { id: string }) => segment.id.startsWith('slot:field:')));
  }

  const issued = await api('publish', {});
  assert.equal(issued.id, 'v2');
  const v1 = await api('replay?version=v1&region=harbor');
  assert.ok(v1.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:local'));
  assert.ok(!v1.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:field:before'));
});

test('cut window crossing the network boundary is reported as 越界 and blocks issuance', async t => {
  const { api, close } = await start();
  t.after(close);

  const overrun = await api('slot', { ...middleCut, time: '21:10', minutes: 20 });
  assert.equal(overrun.bounds.length, 1);
  const issue = overrun.bounds[0];
  assert.match(issue.message, /越界/);
  assert.equal(issue.code, 'cut-window-out-of-bounds');
  assert.equal(issue.region, 'harbor');
  assert.equal(issue.slot, 'local');
  assert.equal(issue.target, 'field');
  assert.equal(issue.start, stamp('13:10'));
  assert.equal(issue.end, stamp('13:30'));
  assert.equal(issue.targetStart, stamp('13:20'));
  assert.equal(issue.targetEnd, stamp('13:55'));

  await api('publish', {}, 400);
  const desk = await api('desk');
  assert.equal(desk.versions.length, 1);
  assert.equal(desk.versions[0].id, 'v1');

  await api('slot', middleCut);
  const issued = await api('publish', {});
  assert.equal(issued.id, 'v2');
});

test('each shoulder takes its own receipts; replaying the same credential never fills the other shoulder', async t => {
  const { api, close } = await start();
  t.after(close);

  await api('slot', middleCut);
  await api('publish', {});
  const query = 'replay?version=v2&region=harbor';
  const leftId = 'slot:field:before';
  const rightId = 'slot:field:after';
  const receipt = (overrides: object, status = 200) => api('receipt', {
    version: 'v2', region: 'harbor', source: '现场记录器', ...overrides
  }, status);

  await receipt({ id: 'L1', segment: leftId, start: stamp('13:20'), end: stamp('13:25') });
  const l2 = await receipt({ id: 'L2', segment: leftId, start: stamp('13:24'), end: stamp('13:30') });
  assert.equal(l2.sequence, 2);

  let playback = await api(query);
  const leftRow = () => playback.rows.find((row: { segment: { id: string } }) => row.segment.id === leftId);
  const rightRow = () => playback.rows.find((row: { segment: { id: string } }) => row.segment.id === rightId);
  assert.equal(leftRow().status, 'covered');
  assert.deepEqual(leftRow().covered, [{ start: stamp('13:20'), end: stamp('13:30') }]);
  assert.equal(rightRow().status, 'missing');
  assert.equal(rightRow().receipts.length, 0);

  // 左肩收齐后，原样再送同一凭证：返回原序号，右肩依旧缺播。
  const repeated = await receipt({ id: 'L2', segment: leftId, start: stamp('13:24'), end: stamp('13:30') });
  assert.equal(repeated.sequence, 2);
  playback = await api(query);
  assert.equal(rightRow().status, 'missing');
  assert.equal(rightRow().receipts.length, 0);

  // 同一凭证编号改报右肩（内容不同）属于冲突重报，必须拒绝。
  await receipt({ id: 'L2', segment: rightId, start: stamp('13:40'), end: stamp('13:55') }, 400);
  playback = await api(query);
  assert.equal(rightRow().status, 'missing');

  // 右肩使用自己的凭证独立收齐。
  const r1 = await receipt({ id: 'R1', segment: rightId, start: stamp('13:40'), end: stamp('13:55') });
  assert.equal(r1.sequence, 3);
  playback = await api(query);
  assert.equal(leftRow().status, 'covered');
  assert.equal(rightRow().status, 'covered');
  assert.deepEqual(leftRow().receipts.map((entry: { id: string }) => entry.id).sort(), ['L1', 'L2']);
  assert.deepEqual(rightRow().receipts.map((entry: { id: string }) => entry.id), ['R1']);

  // 其他台仍按整档对账，且与港音台的肩段凭证互不影响。
  const atlasBefore = await api('replay?version=v2&region=atlas');
  const atlasRow = atlasBefore.rows.find((row: { segment: { id: string } }) => row.segment.id === 'slot:field');
  assert.equal(atlasRow.status, 'missing');
  assert.equal(atlasRow.segment.start, stamp('13:20'));
  assert.equal(atlasRow.segment.end, stamp('13:55'));
  await api('receipt', { id: 'A1', source: '山城记录器', version: 'v2', region: 'atlas',
    segment: 'slot:field', start: stamp('13:20'), end: stamp('13:55') });
  const atlasAfter = await api('replay?version=v2&region=atlas');
  assert.equal(atlasAfter.rows.find((row: { segment: { id: string } }) => row.segment.id === 'slot:field').status, 'covered');
  const harborStill = await api(query);
  assert.equal(harborStill.rows.find((row: { segment: { id: string } }) => row.segment.id === rightId).status, 'covered');
});

test('cut endpoint accepts the program alias and the desk assets explain 越界 and shoulders', async t => {
  const { api, close, base } = await start();
  t.after(close);

  const cut = await api('cut', {
    id: 'local', title: '港口值班连线', region: 'harbor', date: '2026-11-01',
    time: '21:30', minutes: 10, program: 'field'
  });
  const harbor = cut.lanes.find((lane: { region: string }) => lane.region === 'harbor');
  assert.ok(harbor.segments.some((segment: { id: string }) => segment.id === 'slot:field:before'));
  assert.ok(harbor.segments.some((segment: { id: string }) => segment.id === 'slot:field:after'));

  const page = await (await fetch(base + '/')).text();
  assert.match(page, /替播窗/);
  const script = await (await fetch(base + '/desk.js')).text();
  assert.match(script, /bounds/);
  assert.match(script, /联播左肩/);
});

test('compile treats edge-touching windows as contained and publish throws on越界 drafts', () => {
  const draft = sampleDraft();
  const local = draft.slots.find(slot => slot.id === 'local')!;
  local.time = '21:20';
  local.minutes = 10; // 替播窗 13:20–13:30，起点与联播起点重合
  const compiled = compile(station, draft);
  assert.deepEqual(compiled.bounds, []);
  const harbor = compiled.lanes.find(lane => lane.region === 'harbor')!;
  assert.ok(!harbor.segments.some(segment => segment.id === 'slot:field:before'), '零长度左肩不应生成');
  const right = harbor.segments.find(segment => segment.id === 'slot:field:after');
  assert.equal(right?.start, stamp('13:30'));
  assert.equal(right?.end, stamp('13:55'));

  const bad = sampleDraft();
  const badLocal = bad.slots.find(slot => slot.id === 'local')!;
  badLocal.time = '21:45';
  badLocal.minutes = 15; // 替播窗 13:45–14:00，终点越出 13:55
  assert.throws(() => publish(station, bad, [], '2026-11-01T12:00:00.000Z'), /越界/);
});
