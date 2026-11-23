import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCESSORIES, BOARD_ASPECT, BOARD_TOP, ROOM_MIN_D, ROOM_MIN_W, ZONES_START_Z, appearanceOf, assignSeats, bubbleLift, classifyRun,
  fitFontSize, fitPill, formatAgo, formatElapsed, frameBox, initialView, layoutLabels, layoutZones, numberRuns,
  planZones, presentChildren, roomSize, selectPeople, viewInsets, wallLayout, zoneNameOf,
  CEO_DESK_X, CEO_JACKETS, CEO_SLOT_Z, MAX_CEOS, SUITE_D, SUITE_W, ceoAgentSet, ceoLook, ceoPlacement,
  ceoHudLine, ceoLabelOf, directingText, selectCeos, wholeBox, windowZs,
} from '../src/web/logic.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;

function run(id, extra = {}) {
  return {
    id, kind: 'agent', name: 'dev', status: 'running', dry_run: 0, started_at: iso(5 * MIN), ended_at: null, duration_ms: null, ...extra,
  };
}

test('presentChildren drops null, undefined and false (they printed as "null" in the HUD) and flattens', () => {
  assert.deepEqual(presentChildren([null, 'a', undefined, false, ['b', null, ['c']], 0, '']), ['a', 'b', 'c', 0, '']);
  assert.deepEqual(presentChildren(null), []);
  assert.deepEqual(presentChildren([null, null]), []);
});

test('classifyRun: only running runs are people; finished, dry and skipped runs are hidden', () => {
  assert.equal(classifyRun(run(1)), 'working');
  assert.equal(classifyRun(run(1, { dry_run: 1 })), 'hidden');
  for (const status of ['ok', 'issues', 'error', 'skipped']) {
    assert.equal(classifyRun(run(1, { status, ended_at: iso(MIN) })), 'hidden', status);
  }
  assert.equal(classifyRun(null), 'hidden');
});

test('numberRuns numbers the runs of a persona by order of start; a lone run has no number', () => {
  const runs = [
    run(30, { started_at: iso(1 * MIN) }),
    run(10, { started_at: iso(9 * MIN) }),
    run(20, { started_at: iso(4 * MIN) }),
    run(40, { name: 'qa', started_at: iso(2 * MIN) }),
    run(50, { kind: 'routine', name: 'dev', started_at: iso(2 * MIN) }),
  ];
  const numbers = numberRuns(runs);
  assert.deepEqual(numbers.get(10), { n: 1, count: 3, label: 'dev #1' });
  assert.deepEqual(numbers.get(20), { n: 2, count: 3, label: 'dev #2' });
  assert.deepEqual(numbers.get(30), { n: 3, count: 3, label: 'dev #3' });
  assert.deepEqual(numbers.get(40), { n: 1, count: 1, label: 'qa' });
  assert.deepEqual(numbers.get(50), { n: 1, count: 1, label: 'dev' }, 'a routine is another persona than an agent of the same name');
});

test('numberRuns breaks ties in the start time by id', () => {
  const same = iso(MIN);
  const numbers = numberRuns([run(8, { started_at: same }), run(7, { started_at: same })]);
  assert.equal(numbers.get(7).n, 1);
  assert.equal(numbers.get(8).n, 2);
});

test('selectPeople: one person per running run, oldest start first; finished and dry runs left out', () => {
  const runs = [
    run(1, { status: 'ok', started_at: iso(30 * MIN), ended_at: iso(25 * MIN) }),
    run(2, { status: 'error', started_at: iso(8 * MIN), ended_at: iso(6 * MIN) }),
    run(3, { started_at: iso(3 * MIN) }),
    run(4, { status: 'ok', started_at: iso(5 * MIN), ended_at: iso(1 * MIN) }),
    run(5, { dry_run: 1, started_at: iso(1 * MIN) }),
    run(6, { name: 'qa', started_at: iso(7 * MIN) }),
    run(7, { started_at: iso(4 * MIN) }),
  ];
  const people = selectPeople(runs);
  assert.deepEqual(people.map((p) => [p.run.id, p.state]), [[6, 'working'], [7, 'working'], [3, 'working']]);
  // Numbering counts only the running runs of the persona: 7 and 3 are dev #1 and dev #2.
  assert.deepEqual(people.map((p) => p.label), ['qa', 'dev #1', 'dev #2']);
  assert.deepEqual(selectPeople([run(1, { status: 'ok' }), run(2, { status: 'error' })]), []);
  assert.deepEqual(selectPeople([]), []);
});

test('selectPeople: the same agent running twice at once is two people, a lone one keeps its plain name', () => {
  const two = selectPeople([run(1, { started_at: iso(5 * MIN) }), run(2, { started_at: iso(2 * MIN) })]);
  assert.deepEqual(two.map((p) => p.label), ['dev #1', 'dev #2']);
  const one = selectPeople([run(1), run(2, { dry_run: 1 })]);
  assert.deepEqual(one.map((p) => p.label), ['dev']);
});

test('appearanceOf: same shirt, skin and hairstyle for a persona, different details per run', () => {
  const a = appearanceOf(run(1), 1, 3);
  const b = appearanceOf(run(2), 2, 3);
  const c = appearanceOf(run(3), 3, 3);
  assert.deepEqual(a.shirt, b.shirt);
  assert.equal(a.skin, c.skin);
  assert.equal(a.hairStyle, b.hairStyle);
  assert.equal(new Set([a.accessory, b.accessory, c.accessory]).size, ACCESSORIES.length);
  assert.notEqual(a.hairColor, b.hairColor);
  // A lone run has no accessory; another persona has another shirt.
  assert.equal(appearanceOf(run(1), 1, 1).accessory, 'none');
  assert.notDeepEqual(appearanceOf(run(1, { name: 'reviewer' }), 1, 1).shirt, a.shirt);
  // Deterministic.
  assert.deepEqual(appearanceOf(run(1), 1, 3), a);
});

test('appearanceOf: routines wear a vest over a plain shirt, agents do not', () => {
  const routine = appearanceOf(run(1, { kind: 'routine', name: 'deps-audit' }), 1, 1);
  assert.ok(routine.vest);
  assert.equal(routine.shirt.s, 0);
  assert.equal(appearanceOf(run(1), 1, 1).vest, null);
});

test('formatElapsed gives mm:ss and keeps counting minutes; bad values give --:--', () => {
  assert.equal(formatElapsed(0), '00:00');
  assert.equal(formatElapsed(59_999), '00:59');
  assert.equal(formatElapsed(61_000), '01:01');
  assert.equal(formatElapsed(75 * MIN + 3000), '75:03');
  assert.equal(formatElapsed(-5000), '00:00');
  assert.equal(formatElapsed(Number.NaN), '--:--');
  assert.equal(formatElapsed(undefined), '--:--');
});

test('formatAgo', () => {
  assert.equal(formatAgo(10_000), 'just now');
  assert.equal(formatAgo(4 * MIN + 5000), '4 min ago');
  assert.equal(formatAgo(Number.NaN), '');
});

test('layoutLabels hides the lower-priority label of an overlapping pair and keeps the rest', () => {
  const items = [
    { id: 'person', x: 100, y: 100, w: 200, h: 60, priority: 20 },
    { id: 'sign', x: 150, y: 110, w: 260, h: 80, priority: 100 },
    { id: 'far', x: 800, y: 400, w: 200, h: 60, priority: 20 },
  ];
  assert.deepEqual([...layoutLabels(items)].sort(), ['far', 'sign']);
  // Rectangles with a gap between them do not overlap, unless the required gap is larger.
  const apart = [
    { id: 'a', x: 0, y: 0, w: 100, h: 50, priority: 1 },
    { id: 'b', x: 120, y: 0, w: 100, h: 50, priority: 1 },
  ];
  assert.equal(layoutLabels(apart).size, 2);
  assert.equal(layoutLabels(apart, 30).size, 1);
});

test('layoutLabels: equal priority keeps the first one; a chain of overlaps keeps every other label', () => {
  const items = [
    { id: 1, x: 0, y: 0, w: 100, h: 50, priority: 5 },
    { id: 2, x: 60, y: 0, w: 100, h: 50, priority: 5 },
    { id: 3, x: 120, y: 0, w: 100, h: 50, priority: 5 },
  ];
  assert.deepEqual([...layoutLabels(items)], [1, 3]);
  assert.equal(layoutLabels([]).size, 0);
});

test('assignSeats keeps the desk of whoever already had one and fills the lowest free ones', () => {
  const first = assignSeats(new Map(), ['a', 'b', 'c']);
  assert.deepEqual([...first.seats], [['a', 0], ['b', 1], ['c', 2]]);
  assert.equal(first.count, 4, 'desks come in pairs');
  const second = assignSeats(first.seats, ['c', 'd', 'a']);
  assert.equal(second.seats.get('a'), 0);
  assert.equal(second.seats.get('c'), 2);
  assert.equal(second.seats.get('d'), 1, 'the desk left by b');
  assert.equal(second.count, 4);
});

test('assignSeats: an empty zone has the minimum, and the zone grows with its people', () => {
  assert.deepEqual(assignSeats(new Map(), []), { seats: new Map(), count: 2 });
  const ids = Array.from({ length: 5 }, (_, i) => `r${i}`);
  assert.equal(assignSeats(new Map(), ids).count, 6);
  assert.equal(assignSeats(new Map(), ['x'], 4).count, 4);
});

test('layoutZones puts zones in centred rows and reports the extent', () => {
  const zone = (key, depth = 8) => ({ key, width: 10, depth });
  const one = layoutZones([zone('a')]);
  assert.deepEqual(one.positions.get('a'), { x: 0, z: 4 });
  assert.equal(one.width, 10);
  assert.equal(one.depth, 12);

  const three = layoutZones([zone('a'), zone('b'), zone('c')]);
  assert.deepEqual([...three.positions.values()].map((p) => p.x), [-11.5, 0, 11.5]);
  assert.equal(three.width, 33);

  // 4 zones of 10 plus 3 gaps of 1.5 are 44.5 wide: they fit in 45 but not in 44. The fifth starts a second row, centred, after the tallest of the first.
  const five = layoutZones([zone('a', 8), zone('b', 12), zone('c'), zone('d'), zone('e')], { maxRowWidth: 45 });
  assert.equal(five.positions.get('d').z, 4);
  assert.equal(five.positions.get('e').z, 4 + 12 + 1.5);
  assert.equal(five.positions.get('e').x, 0);
  assert.equal(five.depth, 4 + 12 + 1.5 + 8);
  assert.equal(layoutZones([]).positions.size, 0);
});

test('layoutZones: four zones do not fit a row of 44 (44.5 needed): the fourth goes to a second row', () => {
  const four = layoutZones(['a', 'b', 'c', 'd'].map((key) => ({ key, width: 10, depth: 8 })), { maxRowWidth: 44 });
  assert.equal(four.positions.get('d').z, 4 + 8 + 1.5);
  assert.equal(four.width, 33);
});

test('layoutLabels: nothing is drawn under a blocker rectangle (HUD, side panel)', () => {
  const items = [
    { id: 'under', x: 100, y: 50, w: 100, h: 40, priority: 99 },
    { id: 'edge', x: 260, y: 50, w: 100, h: 40, priority: 1 },
    { id: 'clear', x: 500, y: 300, w: 100, h: 40, priority: 1 },
  ];
  const hud = { x0: 0, y0: 0, x1: 200, y1: 120 };
  assert.deepEqual([...layoutLabels(items, 4, [hud])].sort(), ['clear', 'edge']);
  assert.equal(layoutLabels(items, 4, []).size, 3);
});

test('roomSize fits the room to the zones, with a reasonable minimum', () => {
  assert.deepEqual(roomSize({ width: 0, depth: 4 }), { w: ROOM_MIN_W, d: ROOM_MIN_D });
  const two = roomSize(layoutZones([{ key: 'a', width: 10, depth: 8 }, { key: 'b', width: 10, depth: 8 }]));
  assert.deepEqual(two, { w: ROOM_MIN_W, d: ROOM_MIN_D }, 'two zones fit the minimum room');
  const six = roomSize(layoutZones(Array.from({ length: 6 }, (_, i) => ({ key: `z${i}`, width: 20, depth: 8 }))));
  assert.ok(six.w > ROOM_MIN_W && six.d > ROOM_MIN_D, 'more zones, bigger room');
  assert.equal(six.w, 42 + 8, 'two zones per row (three do not fit 44) plus the side margins');
  assert.deepEqual(roomSize(undefined), { w: ROOM_MIN_W, d: ROOM_MIN_D });
});

test('wallLayout: back-wall furniture side by side, inside the wall, whiteboard keeps its post-it columns', () => {
  for (const w of [ROOM_MIN_W, 40, 52.5, 80]) {
    const l = wallLayout(w);
    const spans = [
      [l.calendar.x - l.calendar.w / 2, l.calendar.x + l.calendar.w / 2],
      [l.board.x - l.board.w / 2, l.board.x + l.board.w / 2],
      [l.cabinet.x - 0.7, l.cabinet.x + 0.7],
      [l.rack.x - 0.8, l.rack.x + 0.8],
    ];
    assert.ok(spans[0][0] >= -w / 2 && spans[3][1] <= w / 2, `inside the wall at w=${w}`);
    for (let i = 1; i < spans.length; i += 1) assert.ok(spans[i][0] > spans[i - 1][1], `no overlap at w=${w}`);
    assert.ok(l.perRow >= 4 && l.perRow <= 6, `post-its per row at w=${w}`);
  }
  assert.ok(Math.abs(wallLayout(30).board.w - (30 - 17.2)) < 1e-9, 'the board takes what is left');
  assert.equal(wallLayout(80).board.w, 19);
  assert.equal(wallLayout(80).perRow, 5);
});

test('wallLayout: the whiteboard is proportioned to the wall, hangs below its top edge and holds 3 rows of post-its', () => {
  for (const w of [ROOM_MIN_W, 40, 52.5, 80]) {
    const { board } = wallLayout(w);
    assert.ok(Math.abs(board.w / board.h - BOARD_ASPECT) < 1e-9, 'keeps the proportions of its header');
    const top = board.y + board.h / 2 + 0.15; // with the frame
    assert.ok(Math.abs(top - (BOARD_TOP + 0.15)) < 1e-9);
    assert.ok(top < 8 - 1.5, `well under the top of the 8 high wall at w=${w}`);
    assert.ok(board.y - board.h / 2 - 0.15 > 1, 'clear of the floor');
    // header + 3 rows of post-its (first centre 1.15 from the top, pitch 1.2, 0.9 high) fit inside
    assert.ok(1.15 + 2 * 1.2 + 0.45 < board.h, `3 rows fit at w=${w}`);
  }
  assert.ok(Math.abs(wallLayout(80).board.h - 19 / 4.4) < 1e-9);
});

test('fitPill sizes the pill to the measured text with padding on both sides', () => {
  assert.deepEqual(fitPill(100), { width: 148, textX: 24 });
  assert.deepEqual(fitPill(100, { pad: 10 }), { width: 120, textX: 10 });
  assert.deepEqual(fitPill(20, { minWidth: 80 }), { width: 80, textX: 30 });
  assert.deepEqual(fitPill(100.2), { width: 149, textX: 24 });
});

test('fitFontSize shrinks until the text fits, and reports when even the minimum does not', () => {
  const measure = (text, px) => text.length * px * 0.5;
  assert.deepEqual(fitFontSize(measure, 'abcd', 200, 70, 30), { px: 70, fits: true });
  assert.deepEqual(fitFontSize(measure, 'a'.repeat(10), 200, 70, 30), { px: 40, fits: true });
  assert.deepEqual(fitFontSize(measure, 'a'.repeat(40), 200, 70, 30), { px: 30, fits: false });
});

test('frameBox centres the box, looks from the front and above, and backs off for wider boxes', () => {
  const small = { minX: -5, maxX: 5, minZ: 4, maxZ: 12, height: 3.4 };
  const f = frameBox(small, { fov: 45, aspect: 1.6 });
  assert.ok(Math.abs(f.target.x) < 1e-9, 'a symmetric box is centred sideways');
  assert.ok(f.target.z > 4 && f.target.z < 12, 'the target is over the box');
  assert.ok(f.position.z > f.target.z, 'in front');
  assert.ok(f.position.y > f.target.y, 'above');
  assert.ok(Math.abs(f.position.x) < 1e-9);

  const wide = frameBox({ ...small, minX: -20, maxX: 20 }, { fov: 45, aspect: 1.6 });
  assert.ok(wide.distance > f.distance);
  const narrow = frameBox(small, { fov: 45, aspect: 0.6 });
  assert.ok(narrow.distance > f.distance, 'a narrow window needs more distance');
  const deep = frameBox({ ...small, maxZ: 40 }, { fov: 45, aspect: 1.6 });
  assert.ok(deep.distance > f.distance);
  // The box fits horizontally in the view at the target distance.
  const halfWidthAtTarget = f.distance * Math.tan((45 * Math.PI) / 360) * 1.6;
  assert.ok(halfWidthAtTarget >= 5);
});

/** Project a world point with the camera frameBox returned: NDC x and y, or null if behind. */
function project(f, [x, y, z], { fov, aspect }) {
  const dir = { x: f.target.x - f.position.x, y: f.target.y - f.position.y, z: f.target.z - f.position.z };
  const len = Math.hypot(dir.x, dir.y, dir.z);
  const fw = { x: dir.x / len, y: dir.y / len, z: dir.z / len };
  const up = { x: 0, y: -fw.z, z: fw.y }; // perpendicular to forward, in the YZ plane, pointing up
  const upLen = Math.hypot(up.y, up.z);
  const v = { x: x - f.position.x, y: y - f.position.y, z: z - f.position.z };
  const depth = v.x * fw.x + v.y * fw.y + v.z * fw.z;
  if (depth <= 0) return null;
  const tanV = Math.tan((fov * Math.PI) / 360);
  return {
    x: v.x / depth / (tanV * aspect),
    y: (v.y * up.y / upLen + v.z * up.z / upLen) / depth / tanV,
  };
}

test('frameBox on the whole room (44 x 16, walls 8 high): the room fills the free part of the view, even with the HUD on the left', () => {
  const room = { minX: -22.4, maxX: 22.4, minZ: -0.4, maxZ: 16, height: 8 };
  const view = { fov: 45, aspect: 1.8 };
  const corners = [];
  for (const x of [-22.4, 22.4]) for (const z of [-0.4, 16]) for (const y of [0, 8]) corners.push([x, y, z]);
  const extent = (f) => {
    const ps = corners.map((c) => project(f, c, view));
    const xs = ps.map((p) => p.x);
    const ys = ps.map((p) => p.y);
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  };

  const plain = frameBox(room, view);
  assert.ok(plain.position.z > plain.target.z && plain.position.y > plain.target.y);
  const e = extent(plain);
  for (const v of [e.x0, e.x1, e.y0, e.y1]) assert.ok(Math.abs(v) <= 0.97 + 1e-6, `every corner inside the view: ${JSON.stringify(e)}`);
  const fill = Math.max((e.x1 - e.x0) / 2, (e.y1 - e.y0) / 2);
  assert.ok(fill > 0.93, `the room fills the view along its limiting axis (${fill.toFixed(3)})`);
  assert.ok(Math.abs((e.x0 + e.x1) / 2) < 0.02 && Math.abs((e.y0 + e.y1) / 2) < 0.02, 'and it is centred');

  // With a 300 px HUD on a 1400 px wide view the room fills the free 78 % and is centred there.
  const insets = viewInsets([{ x0: 6, x1: 306 }], 1400);
  assert.ok(Math.abs(insets.left - 306 / 1400) < 1e-12 && insets.right === 0);
  const withHud = frameBox(room, { ...view, insetLeft: insets.left });
  const h = extent(withHud);
  const freeMin = -1 + 2 * insets.left;
  assert.ok(h.x0 >= freeMin - 1e-6 && h.x1 <= 1 + 1e-6, `clear of the HUD: ${JSON.stringify(h)}`);
  assert.ok(Math.abs(h.y0) <= 1 && Math.abs(h.y1) <= 1);
  const freeFill = Math.max((h.x1 - h.x0) / (1 - freeMin), (h.y1 - h.y0) / 2);
  assert.ok(freeFill > 0.93, `it fills what the HUD leaves (${freeFill.toFixed(3)})`);
  assert.ok(Math.abs((h.x0 + h.x1) / 2 - (freeMin + 1) / 2) < 0.03, 'centred in the free part');
  assert.ok(withHud.target.x < 0, 'the view moves left so the room appears to the right of the HUD');
  // A tall narrow window needs more distance than a wide one.
  assert.ok(frameBox(room, { fov: 45, aspect: 0.7 }).distance > plain.distance);
});

test('frameBox: the whole room takes most of the window (at least 75 % of its height or width) on typical screens', () => {
  const room = { minX: -22.4, maxX: 22.4, minZ: -0.4, maxZ: 22, height: 8 };
  for (const aspect of [1.3, 1.78, 2.2]) {
    const view = { fov: 45, aspect };
    const f = frameBox(room, view);
    const ps = [];
    for (const x of [room.minX, room.maxX]) for (const z of [room.minZ, room.maxZ]) for (const y of [0, 8]) ps.push(project(f, [x, y, z], view));
    const w = Math.max(...ps.map((p) => p.x)) - Math.min(...ps.map((p) => p.x));
    const hh = Math.max(...ps.map((p) => p.y)) - Math.min(...ps.map((p) => p.y));
    assert.ok(Math.max(w, hh) / 2 >= 0.75, `aspect ${aspect}: ${w.toFixed(2)} x ${hh.toFixed(2)} of 2`);
  }
});

test('viewInsets: overlays in the left half cover the left, the rest the right; each side is capped', () => {
  assert.deepEqual(viewInsets([], 1000), { left: 0, right: 0 });
  assert.deepEqual(viewInsets([{ x0: 0, x1: 250 }, { x0: 700, x1: 1000 }], 1000), { left: 0.25, right: 0.3 });
  assert.deepEqual(viewInsets([{ x0: 0, x1: 450 }], 500), { left: 0.45, right: 0 });
  assert.deepEqual(viewInsets([{ x0: 0, x1: 100 }], 0), { left: 0, right: 0 });
});

test('initialView: the busy zones if somebody works, the whole room otherwise', () => {
  assert.equal(initialView(0), 'all');
  assert.equal(initialView(1), 'busy');
  assert.equal(initialView(5), 'busy');
});

test('zoneNameOf: the project of a routine, the repository of an agent, workspace when unknown', () => {
  const projects = new Map([['audit', 'isquadapi']]);
  assert.equal(zoneNameOf({ kind: 'routine', name: 'audit', repo: 'x' }, projects), 'isquadapi');
  assert.equal(zoneNameOf({ kind: 'routine', name: 'gone', repo: 'foreman' }, projects), 'foreman');
  assert.equal(zoneNameOf({ kind: 'agent', name: 'dev', repo: 'foreman' }, projects), 'foreman');
  assert.equal(zoneNameOf({ kind: 'agent', name: 'dev', repo: null }), 'workspace');
});

test('planZones: one zone per repository in the history and per routine project, alphabetical, stable between polls', () => {
  const routines = [{ name: 'audit', project: 'isquadapi' }, { name: 'deps', project: 'Foreman' }];
  const busy = [
    run('1', { repo: 'foreman' }),
    run('2', { repo: 'bal_isquad', status: 'ok', ended_at: iso(MIN) }),
    run('3', { repo: 'isquadapi', status: 'error', ended_at: iso(MIN) }),
  ];
  const names = (plan) => plan.zones.map((z) => z.name);
  const first = planZones({ runs: busy, routines });
  assert.deepEqual(names(first), ['bal_isquad', 'Foreman', 'isquadapi'], 'sorted by lowercase key; the first spelling seen is kept');
  assert.deepEqual(first.zones.map((z) => z.key), ['bal_isquad', 'foreman', 'isquadapi']);
  assert.equal(first.hidden, 0);

  // The foreman agent finishes: the zone is still there, with the same neighbours in the same order.
  const done = busy.map((r) => (r.id === '1' ? { ...r, status: 'ok', ended_at: iso(1) } : r));
  assert.deepEqual(planZones({ runs: done, routines }), first);
  // Same set in another order of runs: same result (nothing jumps between polls).
  assert.deepEqual(planZones({ runs: [...busy].reverse(), routines }), first);
  // Dry and skipped runs count as history too.
  assert.deepEqual(names(planZones({ runs: [run('9', { repo: 'zeta', status: 'skipped', dry_run: 1 })] })), ['zeta']);
  // A zone seen before stays even when its runs fall out of the loaded history.
  assert.deepEqual(names(planZones({ runs: [], routines: [], sticky: ['foreman', 'isquadapi'] })), ['foreman', 'isquadapi']);
  // Nothing at all: no zones, no crash.
  assert.deepEqual(planZones({}), { zones: [], hidden: 0 });
  assert.deepEqual(names(planZones({ runs: [run('4', { repo: null })] })), ['workspace']);
});

test('planZones: over the cap, zones with people win, the rest go alphabetically, and the result stays sorted', () => {
  const runs = ['a', 'b', 'c', 'd', 'e'].map((repo, i) => run(String(i), { repo, status: 'ok', ended_at: iso(MIN) }));
  runs.push(run('w', { repo: 'e' })); // e is busy
  const plan = planZones({ runs, max: 3 });
  assert.deepEqual(plan.zones.map((z) => z.key), ['a', 'b', 'e']);
  assert.equal(plan.hidden, 2);
  assert.deepEqual(planZones({ runs, max: 5 }).zones.map((z) => z.key), ['a', 'b', 'c', 'd', 'e']);
});

test('bubbleLift: a bubble that would cover the zone sign is lowered below it; otherwise it keeps its place', () => {
  const sign = { x0: 100, x1: 400, y0: 100, y1: 140 };
  const base = { x: 250, w: 150, h: 72 };
  // Anchor at y=200: the bubble would span 120..192, right over the sign (100..140): lowered.
  const lift = bubbleLift({ ...base, anchorY: 200, sign });
  assert.equal(lift, 200 - 72 - 140 - 4, 'its top edge ends 4 px under the sign');
  assert.equal(lift, -16);
  const top = 200 - lift - 72;
  assert.ok(top >= sign.y1 + 4);
  // Anchor far below the sign: nothing to avoid.
  assert.equal(bubbleLift({ ...base, anchorY: 400, sign }), 8);
  // Beside the sign horizontally: nothing to avoid.
  assert.equal(bubbleLift({ ...base, x: 600, anchorY: 200, sign }), 8);
  assert.equal(bubbleLift({ ...base, anchorY: 200, sign: null }), 8);
  // Never lowered past `min` (over the head): then it still overlaps and layoutLabels hides it.
  assert.equal(bubbleLift({ ...base, anchorY: 150, sign }), -24);
});

test('app.js and office.js load as modules (syntax and imports) without a browser', async () => {
  const office = await import('../src/web/office.js');
  assert.equal(typeof office.mountOffice, 'function');
  // Without WebGL (here: no window at all) it asks for the plain page instead of throwing.
  const result = await office.mountOffice({}, { el() {}, withTimeout: (p) => p, loadTimeoutMs: 10 });
  assert.equal(result.ok, false);
});

// ---- CEOs ---------------------------------------------------------------------------------

const presence = (session, extra = {}) => ({
  session, state: 'busy', cwd: '/w', started_at: iso(10 * MIN), updated_at: iso(MIN), agent_count: 0, agents: [], ...extra,
});

test('directingText: singular, plural and nobody', () => {
  assert.equal(directingText(0), 'no agents running');
  assert.equal(directingText(1), 'directing 1 agent');
  assert.equal(directingText(3), 'directing 3 agents');
  assert.equal(directingText(undefined), 'no agents running');
  assert.equal(directingText(-2), 'no agents running');
});

test('selectCeos: one CEO per live presence, oldest first, with their agents and text', () => {
  const { ceos, hidden } = selectCeos([
    presence('beta', { started_at: iso(5 * MIN), state: 'idle' }),
    presence('alpha', { started_at: iso(30 * MIN), agent_count: 2, agents: [{ id: 7 }, { id: 9 }] }),
  ]);
  assert.equal(hidden, 0);
  assert.deepEqual(ceos.map((c) => [c.session, c.state, c.count, c.text]), [
    ['alpha', 'busy', 2, 'directing 2 agents'],
    ['beta', 'idle', 0, 'no agents running'],
  ]);
  assert.deepEqual(ceos[0].agentIds, [7, 9]);
  assert.equal(ceos[0].cwd, '/w');
});

test('selectCeos: nobody present means an empty office; bad entries and repeats are ignored; unknown state is idle', () => {
  assert.deepEqual(selectCeos([]), { ceos: [], hidden: 0 });
  assert.deepEqual(selectCeos(undefined), { ceos: [], hidden: 0 });
  assert.deepEqual(selectCeos(null), { ceos: [], hidden: 0 });
  const { ceos } = selectCeos([null, {}, { session: '' }, { session: 5 }, presence('a'), presence('a', { state: 'idle' }),
    presence('b', { state: 'weird' })]);
  assert.deepEqual(ceos.map((c) => [c.session, c.state]), [['a', 'busy'], ['b', 'idle']]);
});

test('selectCeos: agent_count wins over the list, the list is the fallback, and over MAX_CEOS the rest are hidden', () => {
  assert.equal(selectCeos([presence('a', { agent_count: 4, agents: [{ id: 1 }] })]).ceos[0].count, 4);
  const noCount = { session: 'a', state: 'busy', agents: [{ id: 1 }, { id: 2 }] };
  assert.equal(selectCeos([noCount]).ceos[0].count, 2);
  const many = ['a', 'b', 'c', 'd', 'e'].map((name, i) => presence(name, { started_at: iso((10 - i) * MIN) }));
  const { ceos, hidden } = selectCeos(many);
  assert.equal(MAX_CEOS, 3);
  assert.deepEqual(ceos.map((c) => c.session), ['a', 'b', 'c']);
  assert.equal(hidden, 2);
  assert.deepEqual(selectCeos(many, { max: 1 }).ceos.map((c) => c.session), ['a']);
});

test('selectCeos: same start time orders by name, so nothing flips between polls', () => {
  const when = iso(MIN);
  const names = (list) => selectCeos(list).ceos.map((c) => c.session);
  assert.deepEqual(names([presence('z', { started_at: when }), presence('m', { started_at: when })]), ['m', 'z']);
  assert.deepEqual(names([presence('m', { started_at: when }), presence('z', { started_at: when })]), ['m', 'z']);
});

test('ceoPlacement: busy sits at the desk facing the office, idle stands by the glass; the slot keeps its place', () => {
  const busy = ceoPlacement('busy', 0);
  const idle = ceoPlacement('idle', 0);
  assert.equal(busy.pose, 'seated');
  assert.equal(idle.pose, 'standing');
  assert.ok(busy.x > CEO_DESK_X, 'the seated CEO is east of the desk, facing west (the office)');
  assert.ok(idle.x < busy.x && idle.x > 0 && idle.x < SUITE_W);
  assert.equal(busy.rotY, Math.PI / 2);
  assert.equal(idle.rotY, Math.PI / 2);
  assert.equal(busy.z, SUITE_D / 2);
  const zs = [0, 1, 2].map((slot) => ceoPlacement('busy', slot).z);
  assert.equal(new Set(zs).size, 3);
  assert.deepEqual(zs, CEO_SLOT_Z.map((dz) => SUITE_D / 2 + dz));
  for (const z of zs) assert.ok(z > 0.5 && z < SUITE_D - 0.5, 'inside the suite');
  // The same slot is the same z in both poses; out-of-range slots are clamped.
  assert.equal(ceoPlacement('idle', 1).z, ceoPlacement('busy', 1).z);
  assert.equal(ceoPlacement('busy', 9).z, ceoPlacement('busy', 2).z);
  assert.equal(ceoPlacement('busy', -1).z, ceoPlacement('busy', 0).z);
});

test('ceoLook: a suit nobody else wears, and the same look every time for the same session', () => {
  const look = ceoLook('workspace-fd');
  assert.deepEqual(ceoLook('workspace-fd'), look);
  assert.ok(CEO_JACKETS.includes(look.jacket));
  assert.ok(look.tie.startsWith('#'));
  assert.ok(look.shirt.l > 0.9, 'white shirt');
  assert.equal(look.vest, null);
  for (const agent of ['dev', 'reviewer', 'workspace-fd']) assert.equal(appearanceOf({ name: agent, kind: 'agent' }).jacket, undefined);
  const jackets = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => ceoLook(name).jacket));
  assert.ok(jackets.size > 1, 'different sessions do not all look the same');
});

test('wholeBox: floor and walls only, because the executive office is inside the room; the zones start in front of it', () => {
  const room = { w: 44, d: 24 };
  assert.deepEqual(wholeBox(room), { minX: -22.4, maxX: 22.4, minZ: -0.4, maxZ: 24, height: 8 });
  const f = frameBox(wholeBox(room), { fov: 45, aspect: 16 / 9 });
  assert.ok(Number.isFinite(f.position.x) && Number.isFinite(f.position.y) && Number.isFinite(f.position.z));
  // The corner of the suite (x from w/2 - SUITE_W, z up to SUITE_D) is free of zones, which start after it.
  assert.ok(ZONES_START_Z > SUITE_D);
  const placed = layoutZones([{ key: 'a', width: 10, depth: 8 }, { key: 'b', width: 10, depth: 8 }], { startZ: ZONES_START_Z });
  for (const { z } of placed.positions.values()) assert.ok(z >= SUITE_D);
  // The room grows to fit them; the minimum already leaves room for the suite beside the wall furniture.
  assert.ok(ROOM_MIN_W >= SUITE_W + 36);
  assert.ok(roomSize(placed).d >= ZONES_START_Z + 8);
});

test('wallLayout with reserveRight: the wall furniture keeps out of the back-right corner of the executive office', () => {
  for (const w of [ROOM_MIN_W, 52, 80]) {
    const l = wallLayout(w, { reserveRight: SUITE_W });
    const spans = [
      [l.calendar.x - l.calendar.w / 2, l.calendar.x + l.calendar.w / 2],
      [l.board.x - l.board.w / 2, l.board.x + l.board.w / 2],
      [l.cabinet.x - 0.7, l.cabinet.x + 0.7],
      [l.rack.x - 0.8, l.rack.x + 0.8],
    ];
    assert.ok(spans[0][0] >= -w / 2 && spans[3][1] <= w / 2 - SUITE_W, `left of the suite at w=${w}`);
    for (let i = 1; i < spans.length; i += 1) assert.ok(spans[i][0] > spans[i - 1][1], `no overlap at w=${w}`);
  }
  assert.ok(Math.abs(wallLayout(ROOM_MIN_W, { reserveRight: SUITE_W }).board.w - 18.8) < 1e-9, 'the minimum room keeps a nearly full whiteboard');
  assert.equal(wallLayout(ROOM_MIN_W, { reserveRight: SUITE_W }).perRow, 5);
  assert.deepEqual(wallLayout(50), wallLayout(50, { reserveRight: 0 }));
});

test('windowZs: both walls have windows (the suite is inside the room, behind the right wall)', () => {
  assert.deepEqual(windowZs(-1, 30), [12, 20]);
  assert.deepEqual(windowZs(1, 30), [6, 14, 22]);
  assert.deepEqual(windowZs(1, 16), [6]);
});

test('ceoHudLine and ceoAgentSet', () => {
  const { ceos } = selectCeos([presence('workspace-fd', { agent_count: 2, agents: [{ id: 4 }, { id: 5 }] }), presence('idle-one', { state: 'idle' })]);
  assert.equal(ceoHudLine(ceos.find((c) => c.session === 'workspace-fd')), 'CEO · workspace-fd · busy · directing 2 agents');
  assert.equal(ceoHudLine(ceos.find((c) => c.session === 'idle-one')), 'CEO · idle-one · idle · no agents running');
  assert.deepEqual([...ceoAgentSet(ceos, 'workspace-fd')].sort(), [4, 5]);
  assert.equal(ceoAgentSet(ceos, 'idle-one').size, 0);
  assert.equal(ceoAgentSet(ceos, 'nobody').size, 0);
  assert.equal(ceoAgentSet(ceos, null).size, 0);
});

test('ceoLabelOf and selectCeos: the label is what is shown; a socket address never is', () => {
  assert.equal(ceoLabelOf({ session: 'uds:/tmp/cc-socks/61164.sock', label: 'Workspace·61164' }), 'Workspace·61164');
  assert.equal(ceoLabelOf({ session: 'uds:/tmp/cc-socks/61164.sock' }), 'session·61164');
  assert.equal(ceoLabelOf({ session: 'workspace-fd' }), 'workspace-fd');
  assert.equal(ceoLabelOf({ session: 'uds:', label: '  ' }), 'session');
  const { ceos } = selectCeos([{ session: 'uds:/tmp/cc-socks/61164.sock', label: 'Workspace·61164', state: 'busy', agent_count: 2 }]);
  assert.equal(ceos[0].label, 'Workspace·61164');
  assert.equal(ceos[0].session, 'uds:/tmp/cc-socks/61164.sock', 'the session stays as the key');
  const line = ceoHudLine(ceos[0]);
  assert.equal(line, 'CEO · Workspace·61164 · busy · directing 2 agents');
  assert.ok(!line.includes('/tmp'));
});
