/**
 * Pure logic of the web UI (no DOM, no Three.js), shared by app.js and office.js and tested from
 * Node: which runs are drawn as people, `#n` numbering per persona, appearance,
 * desk assignment, zone layout, label declutter and camera framing.
 */

/** A stable small number for a string (colours, appearance). */
export function hashOf(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return h >>> 0;
}

/** Children of an element: flattened, without null, undefined or false (they would print as text). */
export function presentChildren(children) {
  return [children].flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
}

/** Milliseconds of an ISO date, or NaN. */
export function parseTime(value) {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/**
 * What a run is in the office: 'working' (status running) or 'hidden'. Only running runs are
 * people; finished, dry and skipped runs are never drawn (the Runs panel keeps them).
 */
export function classifyRun(run) {
  return run && !run.dry_run && run.status === 'running' ? 'working' : 'hidden';
}

const personaKey = (run) => `${run.kind}\u0000${run.name}`;

/** Order of start: oldest first; ties by id. */
function byStart(a, b) {
  const ta = parseTime(a.started_at);
  const tb = parseTime(b.started_at);
  if (ta !== tb && !Number.isNaN(ta) && !Number.isNaN(tb)) return ta - tb;
  return Number(a.id) - Number(b.id);
}

/**
 * Number the runs of the same persona by order of start: Map id -> {n, count, label}. The label is
 * `dev #2` when the persona has several runs and just `dev` when it has one.
 */
export function numberRuns(runs) {
  const groups = new Map();
  for (const run of runs) {
    const key = personaKey(run);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const result = new Map();
  for (const list of groups.values()) {
    list.sort(byStart).forEach((run, i) => {
      result.set(run.id, { n: i + 1, count: list.length, label: list.length > 1 ? `${run.name} #${i + 1}` : run.name });
    });
  }
  return result;
}

/**
 * The runs drawn as people: [{run, state: 'working', n, count, label}], oldest start first. One
 * person per running run; numbering counts only those.
 */
export function selectPeople(runs) {
  const visible = runs.filter((run) => classifyRun(run) === 'working');
  const numbers = numberRuns(visible);
  return visible
    .map((run) => ({ run, state: 'working', ...numbers.get(run.id) }))
    .sort((a, b) => byStart(a.run, b.run));
}

export const HAIR_COLORS = ['#2b1d14', '#5a3a22', '#a9743c', '#d9b36a', '#7b2d1e', '#2f2f35', '#b8b8bf'];
export const SKIN_TONES = ['#f3d2b3', '#e5b88e', '#c8956b', '#a06b45', '#7a4b2f'];
export const HAIR_STYLES = ['short', 'long', 'bun', 'bald', 'curly'];
export const ACCESSORIES = ['none', 'glasses', 'headband'];

/**
 * Look of a person. Everything that identifies the persona (shirt, skin, hairstyle) comes from
 * its name and is the same in all its runs; when the persona has several runs, each one differs by
 * accessory and hair colour (by its number `n`). Routines wear a vest over a plain shirt.
 */
export function appearanceOf(run, n = 1, count = 1) {
  const h = hashOf(run.name);
  const several = count > 1;
  const look = {
    skin: SKIN_TONES[(h >>> 4) % SKIN_TONES.length],
    hairStyle: HAIR_STYLES[(h >>> 8) % HAIR_STYLES.length],
    hairColor: HAIR_COLORS[((h >>> 12) + (several ? n - 1 : 0)) % HAIR_COLORS.length],
    accessory: several ? ACCESSORIES[(n - 1) % ACCESSORIES.length] : 'none',
    shirt: { h: (h % 360) / 360, s: 0.55, l: 0.5 },
    vest: null,
  };
  if (run.kind === 'routine') {
    look.shirt = { h: 0, s: 0, l: 0.93 };
    look.vest = { h: (h % 360) / 360, s: 0.7, l: 0.45 };
  }
  return look;
}

/** mm:ss from milliseconds (minutes keep counting past 59). */
export function formatElapsed(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '--:--';
  const total = Math.floor(Math.max(0, ms) / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** "just now", "4 min ago". */
export function formatAgo(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  return minutes < 1 ? 'just now' : `${minutes} min ago`;
}

/**
 * Which labels stay visible. `items` are rectangles in screen pixels {id, x, y, w, h, priority}
 * (x, y: centre); the higher priority wins and a label that overlaps a kept one is hidden.
 * Returns the Set of ids to show.
 */
export function layoutLabels(items, gap = 4, blockers = []) {
  const shown = new Set();
  const kept = [];
  const order = items.map((item, i) => [item, i]).sort((a, b) => (b[0].priority - a[0].priority) || (a[1] - b[1]));
  for (const [item] of order) {
    // `blockers` are screen rectangles {x0, y0, x1, y1} (HUD, side panel): nothing is drawn under them.
    const covered = blockers.some((b) => item.x + item.w / 2 > b.x0 && item.x - item.w / 2 < b.x1
      && item.y + item.h / 2 > b.y0 && item.y - item.h / 2 < b.y1);
    if (covered) continue;
    const clash = kept.some((o) => Math.abs(o.x - item.x) < (o.w + item.w) / 2 + gap
      && Math.abs(o.y - item.y) < (o.h + item.h) / 2 + gap);
    if (clash) continue;
    kept.push(item);
    shown.add(item.id);
  }
  return shown;
}

/**
 * Desk of each person, stable between updates: `previous` is Map id -> desk index, `ids` the people
 * that must sit now. Whoever already had a desk keeps it; the others take the lowest free one.
 * `count` is how many desks the zone needs (at least `min`, always even: two columns).
 */
export function assignSeats(previous, ids, min = 2) {
  const seats = new Map();
  const used = new Set();
  for (const id of ids) {
    const old = previous.get(id);
    if (old !== undefined && !used.has(old)) {
      seats.set(id, old);
      used.add(old);
    }
  }
  for (const id of ids) {
    if (seats.has(id)) continue;
    let seat = 0;
    while (used.has(seat)) seat += 1;
    seats.set(id, seat);
    used.add(seat);
  }
  const highest = used.size ? Math.max(...used) + 1 : 0;
  const count = Math.max(min, highest + (highest % 2));
  return { seats, count };
}

/**
 * Place zones (each {key, width, depth}) in rows no wider than `maxRowWidth`, each row centred on
 * x = 0. Returns {positions: Map key -> {x (centre), z (back edge)}, width, depth}: the extent of
 * everything placed (depth is the z of the front edge of the last row).
 */
export function layoutZones(zones, { maxRowWidth = 44, gap = 1.5, rowGap = 1.5, startZ = 4 } = {}) {
  const rows = [];
  let row = { items: [], width: 0, depth: 0 };
  for (const zone of zones) {
    const need = zone.width + (row.items.length ? gap : 0);
    if (row.items.length && row.width + need > maxRowWidth) {
      rows.push(row);
      row = { items: [], width: 0, depth: 0 };
    }
    row.width += zone.width + (row.items.length ? gap : 0);
    row.depth = Math.max(row.depth, zone.depth);
    row.items.push(zone);
  }
  if (row.items.length) rows.push(row);
  const positions = new Map();
  let z = startZ;
  let width = 0;
  for (const r of rows) {
    let x = -r.width / 2;
    for (const zone of r.items) {
      positions.set(zone.key, { x: x + zone.width / 2, z });
      x += zone.width + gap;
    }
    width = Math.max(width, r.width);
    z += r.depth + rowGap;
  }
  return { positions, width, depth: rows.length ? z - rowGap : startZ };
}

/**
 * Camera that frames a box on the floor ({minX, maxX, minZ, maxZ, height}) seen from the front and
 * above. `fov` is the vertical field of view in degrees. Returns {target, position, distance}.
 * The camera looks along a fixed direction (`elevation`); it is as close as it can be with every
 * corner of the box (grown by `margin`) inside the free part of the view, which is centred on the
 * overlays' free area (`insetLeft`/`insetRight` are the fractions covered on each side) and on the
 * box as it appears on screen, so the room fills what is left of the window.
 */
export function frameBox(box, {
  fov = 45, aspect = 1.6, elevation = 0.66, margin = 0.3, insetLeft = 0, insetRight = 0, pad = 0.03,
} = {}) {
  const height = box.height ?? 3;
  const tanV = Math.tan((fov * Math.PI) / 360);
  const tanH = tanV * Math.max(0.2, aspect);
  const cx = (box.minX + box.maxX) / 2;
  const cz = (box.minZ + box.maxZ) / 2;
  const cy = Math.min(1.2, height / 3);
  // Free part of the view in normalised coordinates (-1 left edge, 1 right edge), without the overlays.
  const xMin = -1 + 2 * insetLeft + pad;
  const xMax = Math.max(xMin + 0.1, 1 - 2 * insetRight - pad);
  const yMin = -1 + pad;
  const yMax = 1 - pad;
  const sin = Math.sin(elevation);
  const cos = Math.cos(elevation);
  const corners = [];
  for (const x of [box.minX - margin, box.maxX + margin]) {
    for (const z of [box.minZ - margin, box.maxZ + margin]) {
      for (const y of [0, height]) corners.push([x, y, z]);
    }
  }
  // The camera sits at target + distance * (0, sin, cos), looks along (0, -sin, -cos), and its up is (0, cos, -sin).
  // Where the corners fall on screen for a camera at `p`; null if one is behind it.
  const project = (p) => {
    const out = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, depth: 0 };
    for (const [x, y, z] of corners) {
      const dx = x - p.x;
      const dy = y - p.y;
      const dz = z - p.z;
      const along = dy * -sin + dz * -cos; // along the view direction
      if (along < 0.1) return null;
      const up = dy * cos - dz * sin;
      out.x0 = Math.min(out.x0, dx / along / tanH);
      out.x1 = Math.max(out.x1, dx / along / tanH);
      out.y0 = Math.min(out.y0, up / along / tanV);
      out.y1 = Math.max(out.y1, up / along / tanV);
      out.depth += along / corners.length;
    }
    return out;
  };
  // For a distance, slide the camera sideways and up/down (keeping its direction) until the corners
  // are centred in the free area; returns the camera position if they fit, else null.
  const place = (distance) => {
    const p = { x: cx, y: cy + distance * sin, z: cz + distance * cos };
    for (let i = 0; i < 12; i += 1) {
      const view = project(p);
      if (!view) return null;
      const dx = ((view.x0 + view.x1) / 2 - (xMin + xMax) / 2) * view.depth * tanH;
      const du = ((view.y0 + view.y1) / 2 - (yMin + yMax) / 2) * view.depth * tanV;
      p.x += dx;
      // Moving the camera up (its up vector) is moving it by (0, cos, -sin).
      p.y += du * cos;
      p.z -= du * sin;
    }
    const view = project(p);
    return view && view.x1 - view.x0 <= xMax - xMin && view.y1 - view.y0 <= yMax - yMin ? p : null;
  };
  let lo = 0.5;
  let hi = 2000;
  for (let i = 0; i < 50; i += 1) {
    const mid = (lo + hi) / 2;
    if (place(mid)) hi = mid;
    else lo = mid;
  }
  const position = place(hi) ?? { x: cx, y: cy + hi * sin, z: cz + hi * cos };
  // The target is where the camera looks at ground level of the box centre, `hi` away along the view.
  const target = { x: position.x, y: position.y - hi * sin, z: position.z - hi * cos };
  return { target, distance: hi, position };
}

/**
 * Fractions of the view width covered by overlays on each side: `rects` are {x0, x1} in pixels
 * relative to the view of width `width`; one in the left half counts as left, the rest as right.
 * Each side is capped at `max`.
 */
export function viewInsets(rects, width, max = 0.45) {
  let left = 0;
  let right = 0;
  if (width > 0) {
    for (const r of rects) {
      if ((r.x0 + r.x1) / 2 < width / 2) left = Math.max(left, r.x1 / width);
      else right = Math.max(right, (width - r.x0) / width);
    }
  }
  return { left: Math.min(max, Math.max(0, left)), right: Math.min(max, Math.max(0, right)) };
}

/** What the camera shows at load and while nothing moved it: the busy zones if someone works, else the whole room. */
export function initialView(workingPeople) {
  return workingPeople > 0 ? 'busy' : 'all';
}

/** Zone name of a run: a routine's project, else the repository of the run; `workspace` when unknown. */
export function zoneNameOf(run, routineProject = new Map()) {
  const name = run.kind === 'routine' ? (routineProject.get(run.name) ?? run.repo) : run.repo;
  return String(name || 'workspace');
}

/**
 * Which zones the office has: one per project of the routines and per repository in the run history
 * (any status), plus the `sticky` names (zones already built), so the set only grows while the page
 * lives. Sorted alphabetically (by lowercase key) so nothing moves between polls. Over `max`, the
 * zones with someone working are kept first, then the others in alphabetical order.
 * Returns {zones: [{key, name}], hidden}.
 */
export function planZones({ runs = [], routines = [], sticky = [], max = 12 } = {}) {
  const routineProject = new Map(routines.map((r) => [r.name, r.project]));
  const names = new Map();
  const working = new Set();
  const add = (name) => {
    const label = String(name || 'workspace');
    const key = label.toLowerCase();
    if (!names.has(key)) names.set(key, label);
    return key;
  };
  for (const name of sticky) add(name);
  for (const routine of routines) add(routine.project);
  for (const run of runs) {
    const key = add(zoneNameOf(run, routineProject));
    if (classifyRun(run) === 'working') working.add(key);
  }
  const keys = [...names.keys()].sort((a, b) => a.localeCompare(b));
  let chosen = keys;
  if (keys.length > max) {
    chosen = [...keys.filter((k) => working.has(k)), ...keys.filter((k) => !working.has(k))]
      .slice(0, Math.max(max, 0))
      .sort((a, b) => a.localeCompare(b));
  }
  return { zones: chosen.map((key) => ({ key, name: names.get(key) })), hidden: keys.length - chosen.length };
}

/**
 * How far above its anchor (screen pixels) a bubble of height `h` hangs so that it does not cover a
 * sign: `anchorY` is the screen y of the anchor, `x`/`w` the bubble's horizontal span, `sign` the
 * sign's screen rect {x0, x1, y0, y1} (or null). Starts at `base`; if the bubble would overlap the
 * sign it is lowered (down to `min`, over the person's head) until it is `gap` below the sign.
 */
export function bubbleLift({ anchorY, x, w, h, sign, base = 8, min = -24, gap = 4 }) {
  if (!sign || x + w / 2 <= sign.x0 || x - w / 2 >= sign.x1) return base;
  const top = anchorY - base - h;
  const bottom = anchorY - base;
  if (bottom <= sign.y0 - gap || top >= sign.y1 + gap) return base;
  return Math.max(min, Math.min(base, anchorY - h - sign.y1 - gap));
}

/** Smallest room: the wall furniture (calendar, whiteboard, cabinet, rack) and the executive office in the back corner need about this width. */
export const ROOM_MIN_W = 44;
export const ROOM_MIN_D = 16;

/**
 * Size of the room for the placed zones (`extent` = {width, depth} from layoutZones): zones plus a
 * margin on each side and in front, never smaller than the minimum.
 */
export function roomSize(extent, { minW = ROOM_MIN_W, minD = ROOM_MIN_D, sideMargin = 4, frontMargin = 3 } = {}) {
  return {
    w: Math.max(minW, Math.ceil((extent?.width ?? 0) + sideMargin * 2)),
    d: Math.max(minD, Math.ceil((extent?.depth ?? 0) + frontMargin)),
  };
}

/** The whiteboard keeps the proportions of its header texture, and hangs with its top edge this high (the wall is 8). */
export const BOARD_ASPECT = 4.4;
export const BOARD_TOP = 5.6;

/**
 * Where the things on the back wall go for a room `w` wide, left to right: calendar, whiteboard,
 * filing cabinet and server rack, as one group centred on the wall. The whiteboard takes what is
 * left (up to `maxBoard`); `perRow` is how many post-its (step 1.1) fit in each of its 3 columns
 * (at most 6, so a column holds at most 18). `reserveRight` is the width of the back-right corner kept
 * free (the executive office): the group is laid out for the rest and sits against the left side.
 */
export function wallLayout(w, {
  calendarW = 9, cabinetW = 1.4, rackW = 1.6, gap = 1.2, margin = 0.8, maxBoard = 19, reserveRight = 0,
} = {}) {
  const shift = -reserveRight / 2;
  w -= reserveRight;
  const fixed = margin * 2 + calendarW + cabinetW + rackW + gap * 3;
  const boardW = Math.max(8, Math.min(maxBoard, w - fixed));
  const total = fixed + boardW;
  let x = -total / 2 + margin;
  const calendarX = x + calendarW / 2;
  x += calendarW + gap;
  const boardX = x + boardW / 2;
  x += boardW + gap;
  const cabinetX = x + cabinetW / 2;
  x += cabinetW + gap;
  const rackX = x + rackW / 2;
  const colW = boardW / 3;
  const boardH = boardW / BOARD_ASPECT;
  return {
    calendar: { x: calendarX + shift, w: calendarW },
    board: { x: boardX + shift, w: boardW, h: boardH, y: BOARD_TOP - boardH / 2 },
    cabinet: { x: cabinetX + shift },
    rack: { x: rackX + shift },
    perRow: Math.max(1, Math.min(6, Math.floor((colW - 0.5) / 1.1))),
  };
}

/**
 * A pill (rounded background) around a text that measures `textWidth`: padding on both sides, never
 * narrower than `minWidth`. Returns {width, textX}: the pill width and where the text starts inside it.
 */
export function fitPill(textWidth, { pad = 24, minWidth = 0 } = {}) {
  const width = Math.max(minWidth, Math.ceil(textWidth + pad * 2));
  return { width, textX: Math.round((width - textWidth) / 2) };
}

/**
 * Largest font size from `startPx` down to `minPx` (steps of 2) at which `text` fits `maxWidth`;
 * `measure(text, px)` gives the width. Returns {px, fits}.
 */
export function fitFontSize(measure, text, maxWidth, startPx, minPx) {
  let px = startPx;
  while (px > minPx && measure(text, px) > maxWidth) px -= 2;
  px = Math.max(px, minPx);
  return { px, fits: measure(text, px) <= maxWidth };
}

// ---- The CEOs: main Claude Code sessions with a presence (GET /api/presence) -------------------

/**
 * The executive office: a glass-walled corner of the room (back right), on its own rug, with a big
 * desk. Its size in metres. The zones start in front of it (ZONES_START_Z) so nothing overlaps.
 */
export const SUITE_W = 8;
export const SUITE_D = 7;
export const ZONES_START_Z = SUITE_D + 1.5;
/** How many CEOs the office draws (slots at the big desk); the rest are only counted. */
export const MAX_CEOS = 3;
/** Offsets along the desk (z, from the middle of the suite) of each slot: the first CEO sits in the middle. */
export const CEO_SLOT_Z = [0, 1.7, -1.7];
/** Suite-local x (from its west glass) of the big desk's centre; a seated CEO sits east of it and faces the office (west). */
export const CEO_DESK_X = SUITE_W - 1.9;
export const CEO_JACKETS = ['#1f2937', '#2b3a4d', '#3b2f2f', '#1e3a5f', '#2f3b34', '#43404f'];
export const CEO_TIES = ['#b91c1c', '#1d4ed8', '#7c3aed', '#047857', '#b45309'];

/** "directing 3 agents", "directing 1 agent", "no agents running". */
export function directingText(count) {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (!n) return 'no agents running';
  return `directing ${n} agent${n === 1 ? '' : 's'}`;
}

/**
 * The CEOs to draw from the presences the API gives: [{session, state: 'busy'|'idle', cwd, startedAt,
 * count, agentIds, text}], oldest first (ties by name), at most `max`; `hidden` counts the others.
 * Entries without a session name are ignored, a repeated session counts once, and any state but
 * `busy` is `idle`. `count` is the number of agents the session is directing (agent_count, else its list).
 */
export function selectCeos(presences, { max = MAX_CEOS } = {}) {
  const seen = new Map();
  for (const entry of Array.isArray(presences) ? presences : []) {
    const session = typeof entry?.session === 'string' ? entry.session.trim() : '';
    if (!session || seen.has(session)) continue;
    const agentIds = (Array.isArray(entry.agents) ? entry.agents : []).map((a) => a?.id).filter((id) => id !== undefined && id !== null);
    const count = Number.isFinite(entry.agent_count) ? entry.agent_count : agentIds.length;
    seen.set(session, {
      session,
      label: ceoLabelOf(entry),
      state: entry.state === 'busy' ? 'busy' : 'idle',
      cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
      startedAt: entry.started_at ?? null,
      count,
      agentIds,
      text: directingText(count),
    });
  }
  const sorted = [...seen.values()].sort((a, b) => byStart({ started_at: a.startedAt, id: 0 }, { started_at: b.startedAt, id: 0 })
    || a.session.localeCompare(b.session));
  return { ceos: sorted.slice(0, Math.max(0, max)), hidden: Math.max(0, sorted.length - Math.max(0, max)) };
}

/**
 * Where a CEO is in the suite (suite-local x, z and the rotation that makes them face the office,
 * towards -x): busy, seated at the big desk, active; idle, standing by the glass, still. `slot` picks
 * the place along the desk (CEO_SLOT_Z), so a CEO never moves when another one comes or goes.
 */
export function ceoPlacement(state, slot = 0) {
  const z = SUITE_D / 2 + CEO_SLOT_Z[Math.min(Math.max(Math.floor(slot) || 0, 0), MAX_CEOS - 1)];
  return state === 'busy'
    ? { pose: 'seated', x: CEO_DESK_X + 0.97, z, rotY: Math.PI / 2 }
    : { pose: 'standing', x: 1.1, z, rotY: Math.PI / 2 };
}

/**
 * Look of a CEO: the hair, skin and glasses come from the session name (like any person) but they
 * always wear a white shirt under a jacket and a tie, which no agent does.
 */
export function ceoLook(session) {
  const h = hashOf(`ceo:${session}`);
  return {
    ...appearanceOf({ name: session, kind: 'agent' }, 1, 1),
    accessory: (h >>> 3) % 2 ? 'glasses' : 'none',
    shirt: { h: 0, s: 0, l: 0.96 },
    jacket: CEO_JACKETS[(h >>> 6) % CEO_JACKETS.length],
    tie: CEO_TIES[(h >>> 10) % CEO_TIES.length],
  };
}

/**
 * The box "Whole office" frames for a room: floor and walls (the executive office is inside the room).
 * The zones' minX, minZ, maxZ and height never depend on it.
 */
export function wholeBox(room, { wallH = 8 } = {}) {
  return { minX: -room.w / 2 - 0.4, maxX: room.w / 2 + 0.4, minZ: -0.4, maxZ: room.d, height: wallH };
}

/** z of the windows of one side wall (-1 left, 1 right) of a room `d` deep (the right ones are behind the executive office at the back). */
export function windowZs(side, d) {
  const zs = [];
  for (let z = side < 0 ? 12 : 6; z < d - 2; z += 8) zs.push(z);
  return zs;
}

/** The name a CEO is shown with: its label, never the socket path of its session. */
export function ceoLabelOf(entry) {
  const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
  if (label) return label;
  const session = typeof entry?.session === 'string' ? entry.session.trim() : '';
  if (!session.startsWith('uds:')) return session;
  const id = session.slice(4).split('/').pop().replace(/\.[^.]*$/, '');
  return id ? `session·${id.slice(-6)}` : 'session';
}

/** The HUD line of a CEO: "CEO · Workspace·61164 · busy · directing 2 agents". */
export function ceoHudLine(ceo) {
  return `CEO · ${ceo.label ?? ceo.session} · ${ceo.state} · ${ceo.text}`;
}

/** Run ids of the agents of the CEO named `session` (an empty Set for an unknown one or null). */
export function ceoAgentSet(ceos, session) {
  return new Set(ceos.find((c) => c.session === session)?.agentIds ?? []);
}
