/**
 * The office: foreman's home page, a 3D view of its live state built with Three.js (pinned
 * version, loaded from jsDelivr). One zone per project or repository with desks; agent and
 * routine runs are people at the desks; tasks are post-its on a whiteboard; routines are on a
 * wall calendar under a clock; reports are a filing cabinet, the run history a server rack and
 * the memory a bookshelf. Clicking an object opens its panel (built by app.js) beside the scene;
 * the HUD menu reaches every panel too. The API is polled every few seconds and the scene is
 * updated in place. All text reaches the page as canvas drawings or textContent, never as HTML.
 */
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/+esm';
const ORBIT_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js/+esm';

const POLL_MS = 5000;
const FLOOR_W = 50;
const FLOOR_D = 38;
const WALL_H = 7;
const BACK_Z = -FLOOR_D / 2;
const ZONE_COLS = 4;
const ZONE_ROWS = 3;
const MAX_ZONES = ZONE_COLS * ZONE_ROWS;
const DESK_SPOTS = [[-2.3, -1.5], [2.3, -1.5], [-2.3, 2.2], [2.3, 2.2]];
const BOARD = { x: 2, y: 3.6, w: 22, h: 5 };
const CALENDAR = { x: -17, y: 2.5, w: 9, h: 3.6 };
const POSTIT = 0.9;
const POSTITS_PER_COLUMN = 18;
const COLUMNS = [['open', 'Open'], ['in_progress', 'In progress'], ['done', 'Done']];
const PRIORITY_COLORS = { high: '#ff9eb5', medium: '#ffe680', low: '#c3f0b4' };
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
/** Indicator colours by run status. */
const STATUS_COLORS = { running: '#3b82f6', ok: '#22c55e', issues: '#f59e0b', error: '#ef4444', skipped: '#9ca3af' };
const STATUS_TEXT = { running: 'working', ok: 'done', issues: 'issues', error: 'error', skipped: 'skipped' };

/** A stable small number for a string (colours, rotations). */
function hashOf(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return h >>> 0;
}

function truncate(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** True if WebGL works here; the probe context is released at once. */
function webglAvailable() {
  try {
    if (!window.WebGLRenderingContext) return false;
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/** Wrap text into at most `maxLines` lines that fit `width` on a 2D canvas context. */
function wrapLines(ctx, text, width, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width <= width || !line) {
      line = next;
    } else {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(`${last}…`).width > width) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last}…`;
  }
  return lines.map((l) => {
    let cut = l;
    while (cut.length > 1 && ctx.measureText(cut).width > width) cut = cut.slice(0, -1);
    return cut === l ? l : `${cut.slice(0, -1)}…`;
  });
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Mount the office in `container`. `ui` holds what app.js offers (api, el, toast, showError,
 * Unauthorized, menu, open, closePanel, setHost, onChange, fallback, withTimeout, loadTimeoutMs).
 * Resolves with {ok: true, stop} or, when 3D cannot run here (no WebGL, the CDN fails or does not
 * answer in time, the scene cannot start), {ok: false, reason} so app.js shows the plain page.
 */
export async function mountOffice(container, ui) {
  if (!webglAvailable()) return { ok: false, reason: 'This browser or device cannot use WebGL.' };
  let THREE;
  let OrbitControls;
  try {
    [THREE, { OrbitControls }] = await ui.withTimeout(Promise.all([import(THREE_URL), import(ORBIT_URL)]),
      ui.loadTimeoutMs, 'loading Three.js');
  } catch (err) {
    return { ok: false, reason: `The 3D library did not load from ${THREE_URL} (${err.message}).` };
  }
  const root = ui.el('div', { class: 'office' });
  container.replaceChildren(root);
  try {
    return { ok: true, stop: createOffice(THREE, OrbitControls, root, ui) };
  } catch (err) {
    return { ok: false, reason: `The 3D office could not start (${err.message}).` };
  }
}

/**
 * Build the office and return its stop(). Everything that needs releasing registers a cleanup as
 * soon as it exists, so a failure halfway releases what was already created.
 */
function createOffice(THREE, OrbitControls, root, ui) {
  const cleanups = [];
  const release = () => {
    while (cleanups.length) {
      try {
        cleanups.pop()();
      } catch {
        // keep releasing the rest
      }
    }
  };
  try {
    return buildOffice(THREE, OrbitControls, root, ui, cleanups, release);
  } catch (err) {
    release();
    throw err;
  }
}

function buildOffice(THREE, OrbitControls, root, ui, cleanups, release) {
  const { api, el, showError, Unauthorized } = ui;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  // ---- Renderer, camera, controls -------------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.setAttribute('aria-label', 'Office: 3D view of agents, tasks and routines');
  renderer.domElement.setAttribute('role', 'img');
  cleanups.push(() => {
    renderer.dispose();
    renderer.forceContextLoss();
  });

  const hud = el('div', { class: 'hud' });
  const hudStatus = el('div');
  hud.append(el('h1', { text: 'foreman · office' }), hudStatus, ui.menu());
  const panel = el('aside', { class: 'panel-side', hidden: true, 'aria-labelledby': 'panel-title' });
  root.replaceChildren(renderer.domElement, hud, panel);
  ui.setHost({
    closable: true,
    show: (...content) => {
      panel.replaceChildren(...content);
      panel.hidden = false;
      panel.scrollTop = 0;
    },
    close: () => { panel.hidden = true; },
  });

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#1b2230');
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 300);
  camera.position.set(0, 30, 38);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, -1);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 8;
  controls.maxDistance = 80;
  controls.maxPolarAngle = Math.PI * 0.45;
  controls.screenSpacePanning = false;
  controls.addEventListener('change', () => {
    const t = controls.target;
    t.x = Math.max(-FLOOR_W / 2, Math.min(FLOOR_W / 2, t.x));
    t.z = Math.max(-FLOOR_D / 2, Math.min(FLOOR_D / 2, t.z));
    t.y = Math.max(0, Math.min(6, t.y));
  });
  controls.update();
  cleanups.push(() => controls.dispose());

  // ---- Shared resources (disposed at the end) -------------------------------------------
  const disposables = new Set();
  cleanups.push(() => {
    for (const thing of disposables) {
      thing.map?.dispose();
      thing.dispose();
    }
    disposables.clear();
  });
  const keep = (thing) => {
    disposables.add(thing);
    return thing;
  };
  const freeMaterial = (material) => {
    material.map?.dispose();
    material.dispose();
    disposables.delete(material);
  };
  const std = (color, extra = {}) => keep(new THREE.MeshStandardMaterial({ color, roughness: 0.8, ...extra }));
  const mesh = (geometry, material, { shadow = true } = {}) => {
    const m = new THREE.Mesh(geometry, material);
    m.castShadow = shadow;
    m.receiveShadow = true;
    return m;
  };
  const geo = {
    deskTop: keep(new THREE.BoxGeometry(1.8, 0.08, 0.9)),
    deskLeg: keep(new THREE.BoxGeometry(0.06, 0.75, 0.06)),
    monitor: keep(new THREE.BoxGeometry(0.95, 0.6, 0.05)),
    screen: keep(new THREE.PlaneGeometry(0.86, 0.5)),
    stand: keep(new THREE.CylinderGeometry(0.04, 0.08, 0.3, 8)),
    seat: keep(new THREE.BoxGeometry(0.55, 0.08, 0.55)),
    chairBack: keep(new THREE.BoxGeometry(0.55, 0.6, 0.08)),
    chairLeg: keep(new THREE.CylinderGeometry(0.04, 0.04, 0.45, 6)),
    body: keep(new THREE.CapsuleGeometry(0.28, 0.5, 4, 10)),
    head: keep(new THREE.SphereGeometry(0.22, 16, 12)),
    arm: keep(new THREE.BoxGeometry(0.1, 0.1, 0.5)),
    indicator: keep(new THREE.SphereGeometry(0.13, 12, 8)),
    postit: keep(new THREE.PlaneGeometry(POSTIT, POSTIT)),
    plane: keep(new THREE.PlaneGeometry(1, 1)),
    hand: keep(new THREE.BoxGeometry(1, 1, 1)),
  };
  const mat = {
    desk: std('#b08968'),
    metal: std('#6b7280', { metalness: 0.4 }),
    monitor: std('#111827'),
    chair: std('#374151'),
    skin: std('#f1c9a5'),
    board: std('#fafafa', { roughness: 0.4 }),
    frame: std('#9ca3af'),
    wall: std('#e7e2d8'),
    floor: std('#cbb497'),
  };
  const personaMaterials = new Map();
  const personaMaterial = (name) => {
    if (!personaMaterials.has(name)) {
      const color = new THREE.Color().setHSL((hashOf(name) % 360) / 360, 0.55, 0.5);
      personaMaterials.set(name, std(color));
    }
    return personaMaterials.get(name);
  };

  /** A canvas texture drawn by `draw(ctx, w, h)`; call again to redraw. */
  function canvasTexture(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    return { canvas, ctx: canvas.getContext('2d'), texture };
  }

  /** A floating label (sprite) with one bold line and an optional second line. */
  function makeLabel(width = 3.6) {
    const c = canvasTexture(512, 128);
    const material = keep(new THREE.SpriteMaterial({ map: c.texture, depthWrite: false }));
    const sprite = new THREE.Sprite(material);
    sprite.scale.set(width, width / 4, 1);
    sprite.renderOrder = 10;
    let last = '';
    sprite.userData.setText = (line1, line2 = '', accent = '#3b82f6') => {
      const key = `${line1}\n${line2}\n${accent}`;
      if (key === last) return;
      last = key;
      const { ctx } = c;
      ctx.clearRect(0, 0, 512, 128);
      roundRect(ctx, 4, 4, 504, 120, 18);
      ctx.fillStyle = 'rgba(13,17,23,0.82)';
      ctx.fill();
      ctx.fillStyle = accent;
      ctx.fillRect(4, 22, 8, 84);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 36px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(wrapLines(ctx, line1, 470, 1)[0] ?? '', 26, line2 ? 44 : 64);
      if (line2) {
        ctx.fillStyle = '#9da7b3';
        ctx.font = '28px system-ui, sans-serif';
        ctx.fillText(wrapLines(ctx, line2, 470, 1)[0] ?? '', 26, 90);
      }
      c.texture.needsUpdate = true;
    };
    return sprite;
  }

  // ---- Static room ------------------------------------------------------------------------
  scene.add(new THREE.HemisphereLight('#ffffff', '#4b5563', 0.9));
  const sun = new THREE.DirectionalLight('#ffffff', 1.5);
  sun.position.set(14, 30, 16);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -30, right: 30, top: 25, bottom: -25, near: 1, far: 90 });
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(sun);

  const floor = mesh(keep(new THREE.PlaneGeometry(FLOOR_W, FLOOR_D)), mat.floor, { shadow: false });
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const backWall = mesh(keep(new THREE.BoxGeometry(FLOOR_W, WALL_H, 0.4)), mat.wall, { shadow: false });
  backWall.position.set(0, WALL_H / 2, BACK_Z - 0.2);
  scene.add(backWall);
  const sideWall = mesh(keep(new THREE.BoxGeometry(0.4, WALL_H, FLOOR_D)), mat.wall, { shadow: false });
  sideWall.position.set(-FLOOR_W / 2 - 0.2, WALL_H / 2, 0);
  scene.add(sideWall);

  // Whiteboard: frame, header texture with the columns, post-its in front.
  const boardFrame = mesh(keep(new THREE.BoxGeometry(BOARD.w + 0.3, BOARD.h + 0.3, 0.1)), mat.frame, { shadow: false });
  boardFrame.position.set(BOARD.x, BOARD.y, BACK_Z + 0.05);
  const boardHeader = canvasTexture(1100, 250);
  const boardFace = new THREE.Mesh(geo.plane, keep(new THREE.MeshStandardMaterial({ map: boardHeader.texture, roughness: 0.5 })));
  boardFace.scale.set(BOARD.w, BOARD.h, 1);
  boardFace.position.set(BOARD.x, BOARD.y, BACK_Z + 0.11);
  boardFrame.userData.pick = { type: 'tasks' };
  boardFace.userData.pick = { type: 'tasks' };
  scene.add(boardFrame, boardFace);
  const postits = new Map();

  // Clock and routine calendar.
  const clock = new THREE.Group();
  clock.position.set(CALENDAR.x, CALENDAR.y + CALENDAR.h / 2 + 1.5, BACK_Z + 0.05);
  const clockFace = canvasTexture(256, 256);
  {
    const { ctx } = clockFace;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(128, 128, 124, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 10;
    ctx.strokeStyle = '#1f2937';
    ctx.stroke();
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2;
      ctx.fillStyle = '#1f2937';
      ctx.fillRect(128 + Math.sin(a) * 100 - 4, 128 - Math.cos(a) * 100 - 4, 8, 8);
    }
    clockFace.texture.needsUpdate = true;
  }
  const clockDisc = new THREE.Mesh(keep(new THREE.CircleGeometry(1.1, 32)),
    keep(new THREE.MeshStandardMaterial({ map: clockFace.texture, transparent: true })));
  clockDisc.position.z = 0.06;
  const handMaterial = std('#111827');
  const hourHand = new THREE.Mesh(geo.hand, handMaterial);
  hourHand.scale.set(0.08, 0.55, 0.02);
  const minuteHand = new THREE.Mesh(geo.hand, handMaterial);
  minuteHand.scale.set(0.05, 0.85, 0.02);
  const hourPivot = new THREE.Group();
  const minutePivot = new THREE.Group();
  hourHand.position.y = 0.25;
  minuteHand.position.y = 0.4;
  hourPivot.add(hourHand);
  minutePivot.add(minuteHand);
  hourPivot.position.z = 0.09;
  minutePivot.position.z = 0.1;
  clock.add(clockDisc, hourPivot, minutePivot);
  clock.userData.pick = { type: 'routines' };
  scene.add(clock);

  const calendarTexture = canvasTexture(900, 360);
  const calendar = mesh(geo.plane, keep(new THREE.MeshStandardMaterial({ map: calendarTexture.texture, roughness: 0.6 })), { shadow: false });
  calendar.scale.set(CALENDAR.w, CALENDAR.h, 1);
  calendar.position.set(CALENDAR.x, CALENDAR.y, BACK_Z + 0.06);
  calendar.userData.pick = { type: 'routines' };
  scene.add(calendar);

  /** A piece of furniture against the wall that opens a panel, with a sign above it. */
  function furniture(pick, title, subtitle, x, z, rotationY, build) {
    const group = new THREE.Group();
    build(group);
    group.position.set(x, 0, z);
    group.rotation.y = rotationY;
    group.userData.pick = { type: pick };
    const sign = makeLabel(3.4);
    sign.position.set(0, 3.4, 0);
    sign.userData.setText(title, subtitle, '#f59e0b');
    group.add(sign);
    scene.add(group);
    return group;
  }
  const box = (w, h, d, material, x, y, z) => {
    const m = mesh(keep(new THREE.BoxGeometry(w, h, d)), material);
    m.position.set(x, y, z);
    return m;
  };
  // Reports: a filing cabinet with three drawers.
  furniture('reports', 'Reports', 'filing cabinet', 15, BACK_Z + 0.7, 0, (g) => {
    const steel = std('#64748b', { metalness: 0.3 });
    g.add(box(1.4, 2.4, 1.1, steel, 0, 1.2, 0));
    for (let i = 0; i < 3; i += 1) {
      g.add(box(1.2, 0.62, 0.05, std('#94a3b8', { metalness: 0.3 }), 0, 0.5 + i * 0.75, 0.56));
      g.add(box(0.4, 0.06, 0.08, mat.metal, 0, 0.62 + i * 0.75, 0.62));
    }
  });
  // Run history: a server rack with blinking lights.
  const rackLights = [];
  furniture('runs', 'Runs', 'history of agents and routines', 19.5, BACK_Z + 0.8, 0, (g) => {
    g.add(box(1.6, 3.2, 1.3, std('#111827'), 0, 1.6, 0));
    for (let i = 0; i < 8; i += 1) {
      const light = new THREE.Mesh(geo.indicator, keep(new THREE.MeshBasicMaterial({ color: i % 3 ? '#22c55e' : '#3b82f6' })));
      light.scale.setScalar(0.35);
      light.position.set(-0.5 + (i % 2) * 0.25, 0.5 + Math.floor(i / 2) * 0.7, 0.67);
      rackLights.push(light);
      g.add(light);
      g.add(box(1.3, 0.5, 0.04, std('#1f2937'), 0.1, 0.5 + Math.floor(i / 2) * 0.7, 0.66));
    }
  });
  // Memory: a bookshelf on the side wall.
  furniture('memory', 'Memory', 'notes for the agents', -FLOOR_W / 2 + 0.6, 6, Math.PI / 2, (g) => {
    const wood = std('#8b5e3c');
    g.add(box(3.2, 0.1, 0.8, wood, 0, 0.05, 0), box(3.2, 0.1, 0.8, wood, 0, 2.6, 0));
    g.add(box(0.1, 2.6, 0.8, wood, -1.55, 1.3, 0), box(0.1, 2.6, 0.8, wood, 1.55, 1.3, 0));
    for (let shelf = 0; shelf < 3; shelf += 1) {
      g.add(box(3.1, 0.06, 0.78, wood, 0, 0.85 * shelf + 0.1, 0));
      for (let i = 0; i < 9; i += 1) {
        const color = new THREE.Color().setHSL(((shelf * 9 + i) * 0.13) % 1, 0.5, 0.45);
        const h = 0.5 + ((i * 7 + shelf) % 4) * 0.06;
        g.add(box(0.22, h, 0.55, std(color), -1.3 + i * 0.32, 0.85 * shelf + 0.13 + h / 2, 0));
      }
    }
  });

  // ---- Zones, desks and people ------------------------------------------------------------
  const zones = new Map(); // key -> {key, name, slot, group, sign, desks: [{group, screen, runId}]}
  const people = new Map(); // run id -> {group, body, head, arms, indicator, label, run, zoneKey, desk, phase}

  function zonePosition(slot) {
    const col = slot % ZONE_COLS;
    const row = Math.floor(slot / ZONE_COLS);
    return new THREE.Vector3(-16.5 + col * 11, 0, -8 + row * 9.5);
  }

  function makeDesk() {
    const group = new THREE.Group();
    const top = mesh(geo.deskTop, mat.desk);
    top.position.y = 0.75;
    group.add(top);
    for (const [x, z] of [[-0.82, -0.38], [0.82, -0.38], [-0.82, 0.38], [0.82, 0.38]]) {
      const leg = mesh(geo.deskLeg, mat.metal);
      leg.position.set(x, 0.375, z);
      group.add(leg);
    }
    const stand = mesh(geo.stand, mat.metal);
    stand.position.set(0, 0.94, -0.25);
    const monitor = mesh(geo.monitor, mat.monitor);
    monitor.position.set(0, 1.35, -0.25);
    const screenMaterial = keep(new THREE.MeshStandardMaterial({ color: '#0b1220', emissive: '#000000', roughness: 0.3 }));
    const screen = new THREE.Mesh(geo.screen, screenMaterial);
    screen.position.set(0, 1.35, -0.22);
    const chair = new THREE.Group();
    const seat = mesh(geo.seat, mat.chair);
    seat.position.y = 0.45;
    const back = mesh(geo.chairBack, mat.chair);
    back.position.set(0, 0.8, 0.27);
    const post = mesh(geo.chairLeg, mat.metal);
    post.position.y = 0.22;
    chair.add(seat, back, post);
    chair.position.z = 0.95;
    group.add(stand, monitor, screen, chair);
    return { group, screen, runId: null };
  }

  function makeZone(key, name, slot) {
    const group = new THREE.Group();
    group.position.copy(zonePosition(slot));
    const hue = (hashOf(key) % 360) / 360;
    const rug = mesh(geo.plane, std(new THREE.Color().setHSL(hue, 0.35, 0.55), { transparent: true, opacity: 0.55 }), { shadow: false });
    rug.rotation.x = -Math.PI / 2;
    rug.scale.set(9.6, 7.8, 1);
    rug.position.set(0, 0.01, 0.6);
    group.add(rug);
    const desks = DESK_SPOTS.map(([x, z]) => {
      const desk = makeDesk();
      desk.group.position.set(x, 0, z);
      group.add(desk.group);
      return desk;
    });
    const sign = makeLabel(4.4);
    sign.position.set(0, 3.6, -1.6);
    group.add(sign);
    scene.add(group);
    return { key, name, slot, group, sign, desks, rug };
  }

  function removeZone(zone) {
    for (const desk of zone.desks) if (desk.runId !== null) removePerson(desk.runId);
    zone.group.traverse((obj) => {
      if (obj.material && obj.material !== mat.desk && obj.material !== mat.metal && obj.material !== mat.monitor
        && obj.material !== mat.chair) freeMaterial(obj.material);
    });
    scene.remove(zone.group);
    zones.delete(zone.key);
  }

  function makePerson(run) {
    const group = new THREE.Group();
    const shirt = personaMaterial(run.name);
    const body = mesh(geo.body, shirt);
    body.position.y = 1.03;
    const head = mesh(geo.head, mat.skin);
    head.position.y = 1.78;
    const arms = [-0.33, 0.33].map((x) => {
      const arm = mesh(geo.arm, shirt);
      arm.position.set(x, 1.22, -0.3);
      return arm;
    });
    const indicator = new THREE.Mesh(geo.indicator, keep(new THREE.MeshBasicMaterial({ color: '#ffffff' })));
    indicator.position.y = 2.2;
    const label = makeLabel();
    label.position.y = 2.85;
    group.add(body, head, ...arms, indicator, label);
    group.userData.pick = { type: 'run', id: run.id };
    return { group, body, head, arms, indicator, label, run: null, phase: (hashOf(run.id) % 100) / 16 };
  }

  function removePerson(runId) {
    const person = people.get(runId);
    if (!person) return;
    person.group.parent?.remove(person.group);
    freeMaterial(person.indicator.material);
    freeMaterial(person.label.material);
    if (person.desk) {
      person.desk.runId = null;
      setScreen(person.desk, null);
    }
    people.delete(runId);
  }

  function setScreen(desk, status) {
    const m = desk.screen.material;
    if (status === 'running') {
      m.emissive.set('#60a5fa');
      m.emissiveIntensity = 1;
    } else if (status) {
      m.emissive.set(STATUS_COLORS[status] ?? '#9ca3af');
      m.emissiveIntensity = 0.25;
    } else {
      m.emissive.set('#000000');
      m.emissiveIntensity = 0;
    }
  }

  function updatePerson(person, run, zone) {
    person.run = run;
    person.indicator.material.color.set(STATUS_COLORS[run.status] ?? '#9ca3af');
    const task = run.kind === 'routine' ? `routine ${run.name}` : run.task ? truncate(run.task, 44) : run.name;
    const who = run.kind === 'routine' ? (run.summary ? truncate(run.summary, 30) : 'routine') : run.name;
    const where = `${run.repo || zone.name} · ${who} · ${STATUS_TEXT[run.status] ?? run.status}`;
    person.label.userData.setText(task, where, STATUS_COLORS[run.status] ?? '#9ca3af');
    // People who finished lean back a little; working ones sit at the keyboard.
    person.body.rotation.x = run.status === 'running' ? 0 : -0.12;
    for (const arm of person.arms) arm.rotation.x = run.status === 'running' ? 0 : 0.9;
    if (person.desk) setScreen(person.desk, run.status);
  }

  // ---- Post-its -----------------------------------------------------------------------------
  function drawPostit(postit, task) {
    const { ctx, texture } = postit.canvas;
    ctx.fillStyle = PRIORITY_COLORS[task.priority] ?? PRIORITY_COLORS.medium;
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = 'rgba(0,0,0,0.08)';
    ctx.fillRect(0, 0, 256, 26);
    ctx.fillStyle = '#1f2328';
    ctx.font = 'bold 30px system-ui, sans-serif';
    ctx.textBaseline = 'top';
    wrapLines(ctx, task.title, 228, 5).forEach((line, i) => ctx.fillText(line, 14, 38 + i * 34));
    ctx.font = '22px system-ui, sans-serif';
    ctx.fillStyle = '#4b5563';
    ctx.fillText(wrapLines(ctx, `${task.project}${task.assignee ? ` · ${task.assignee}` : ''}`, 228, 1)[0] ?? '', 14, 222);
    texture.needsUpdate = true;
  }

  function drawBoardHeader(counts) {
    const { ctx, texture } = boardHeader;
    ctx.fillStyle = '#fafafa';
    ctx.fillRect(0, 0, 1100, 250);
    const colW = 1100 / COLUMNS.length;
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 3;
    COLUMNS.forEach(([status, title], i) => {
      if (i) {
        ctx.beginPath();
        ctx.moveTo(i * colW, 8);
        ctx.lineTo(i * colW, 242);
        ctx.stroke();
      }
      ctx.fillStyle = '#1f2937';
      ctx.font = 'bold 22px system-ui, sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText(`${title} (${counts[status] ?? 0})`, i * colW + 14, 10);
    });
    texture.needsUpdate = true;
  }

  function updatePostits(tasks) {
    const byStatus = Object.fromEntries(COLUMNS.map(([s]) => [s, []]));
    for (const task of tasks) (byStatus[task.status] ?? byStatus.open).push(task);
    const counts = Object.fromEntries(Object.entries(byStatus).map(([s, list]) => [s, list.length]));
    drawBoardHeader(counts);
    const shown = new Map();
    const colW = BOARD.w / COLUMNS.length;
    COLUMNS.forEach(([status], col) => {
      const list = byStatus[status].slice().sort((a, b) => (status === 'done'
        ? String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''))
        : (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1)
          || String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''))));
      list.slice(0, POSTITS_PER_COLUMN).forEach((task, i) => {
        const x = BOARD.x - BOARD.w / 2 + col * colW + 0.75 + (i % 6) * 1.1;
        const y = BOARD.y + BOARD.h / 2 - 1.15 - Math.floor(i / 6) * 1.2;
        shown.set(String(task.id), { task, x, y });
      });
    });
    for (const [id, postit] of postits) {
      if (!shown.has(id)) {
        scene.remove(postit.mesh);
        freeMaterial(postit.mesh.material);
        postits.delete(id);
      }
    }
    for (const [id, { task, x, y }] of shown) {
      let postit = postits.get(id);
      if (!postit) {
        const canvas = canvasTexture(256, 256);
        const material = keep(new THREE.MeshStandardMaterial({ map: canvas.texture, roughness: 0.9 }));
        postit = { mesh: new THREE.Mesh(geo.postit, material), canvas, key: '' };
        postit.mesh.rotation.z = (((hashOf(id) % 100) / 100) - 0.5) * 0.12;
        postit.mesh.userData.pick = { type: 'task', id: task.id };
        scene.add(postit.mesh);
        postits.set(id, postit);
      }
      const key = `${task.title}|${task.priority}|${task.project}|${task.assignee}`;
      if (key !== postit.key) {
        postit.key = key;
        drawPostit(postit, task);
      }
      postit.mesh.position.set(x, y, BACK_Z + 0.14);
    }
  }

  // ---- Routines calendar ------------------------------------------------------------------
  let calendarKey = '';
  function updateCalendar(routines) {
    const key = JSON.stringify(routines.map((r) => [r.name, r.enabled, r.running, r.next_run, r.last?.status]));
    if (key === calendarKey) return;
    calendarKey = key;
    const { ctx, texture } = calendarTexture;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 900, 360);
    ctx.fillStyle = '#b91c1c';
    ctx.fillRect(0, 0, 900, 56);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 30px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('Routines · next runs', 20, 28);
    ctx.textBaseline = 'top';
    const sorted = routines.slice().sort((a, b) => String(a.next_run ?? '~').localeCompare(String(b.next_run ?? '~')));
    if (!sorted.length) {
      ctx.fillStyle = '#6b7280';
      ctx.font = '26px system-ui, sans-serif';
      ctx.fillText('No routines in the configuration.', 20, 80);
    }
    sorted.slice(0, 6).forEach((r, i) => {
      const y = 72 + i * 46;
      ctx.fillStyle = r.running ? STATUS_COLORS.running : (STATUS_COLORS[r.last?.status] ?? '#d1d5db');
      ctx.beginPath();
      ctx.arc(30, y + 15, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#111827';
      ctx.font = 'bold 26px system-ui, sans-serif';
      ctx.fillText(wrapLines(ctx, r.name, 380, 1)[0] ?? '', 52, y);
      ctx.font = '24px system-ui, sans-serif';
      ctx.fillStyle = '#374151';
      const when = r.running ? 'running now' : !r.enabled ? 'disabled' : r.next_run ? new Date(r.next_run).toLocaleString([], {
        weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      }) : r.schedule;
      ctx.fillText(wrapLines(ctx, when, 430, 1)[0] ?? '', 450, y + 2);
    });
    if (sorted.length > 6) {
      ctx.fillStyle = '#6b7280';
      ctx.font = '22px system-ui, sans-serif';
      ctx.fillText(`+${sorted.length - 6} more (click)`, 20, 334);
    }
    texture.needsUpdate = true;
  }

  // ---- Applying data -----------------------------------------------------------------------
  const state = { tasks: [], runs: [], routines: [], tasksError: null, updated: null, error: null, hiddenZones: 0 };

  function applyData() {
    const { tasks, runs, routines } = state;
    // Zones: every project with tasks or routines, every repository with agent runs.
    const info = new Map();
    const zoneOf = (name) => {
      const label = String(name || 'workspace');
      const key = label.toLowerCase();
      if (!info.has(key)) info.set(key, { key, name: label, running: 0, open: 0, runs: [] });
      return info.get(key);
    };
    for (const task of tasks) if (task.status !== 'done') zoneOf(task.project).open += 1;
    for (const task of tasks) zoneOf(task.project);
    for (const routine of routines) zoneOf(routine.project);
    const routineProject = new Map(routines.map((r) => [r.name, r.project]));
    for (const run of runs) {
      const z = zoneOf(run.kind === 'routine' ? routineProject.get(run.name) : run.repo);
      z.runs.push(run);
      if (run.status === 'running') z.running += 1;
    }
    const wanted = [...info.values()];
    // Keep zones that already have a place; new ones take free places, busiest first.
    wanted.sort((a, b) => (zones.has(b.key) - zones.has(a.key)) || b.running - a.running || b.open - a.open
      || b.runs.length - a.runs.length || a.key.localeCompare(b.key));
    const kept = wanted.slice(0, MAX_ZONES);
    state.hiddenZones = wanted.length - kept.length;
    const keptKeys = new Set(kept.map((z) => z.key));
    for (const zone of [...zones.values()]) if (!keptKeys.has(zone.key)) removeZone(zone);
    const usedSlots = new Set([...zones.values()].map((z) => z.slot));
    for (const z of kept) {
      if (zones.has(z.key)) continue;
      let slot = 0;
      while (usedSlots.has(slot)) slot += 1;
      usedSlots.add(slot);
      zones.set(z.key, makeZone(z.key, z.name, slot));
    }

    // People: per zone, everyone working plus the latest finished runs, one per desk.
    const shownRuns = new Map();
    for (const z of kept) {
      const ordered = [...z.runs.filter((r) => r.status === 'running'), ...z.runs.filter((r) => r.status !== 'running')];
      for (const run of ordered.slice(0, DESK_SPOTS.length)) shownRuns.set(run.id, { run, zone: zones.get(z.key) });
      const zone = zones.get(z.key);
      const extra = Math.max(0, z.running - DESK_SPOTS.length);
      zone.sign.userData.setText(z.name,
        `${z.running} working${extra ? ` (+${extra} not seated)` : ''} · ${z.open} open task${z.open === 1 ? '' : 's'}`,
        z.running ? STATUS_COLORS.running : '#6b7280');
    }
    for (const id of [...people.keys()]) {
      const target = shownRuns.get(id);
      if (!target || people.get(id).zoneKey !== target.zone.key) removePerson(id);
    }
    for (const [id, { run, zone }] of shownRuns) {
      let person = people.get(id);
      if (!person) {
        const desk = zone.desks.find((d) => d.runId === null);
        if (!desk) continue;
        person = makePerson(run);
        person.zoneKey = zone.key;
        person.desk = desk;
        desk.runId = id;
        person.group.position.set(0, 0, 0.95);
        desk.group.add(person.group);
        people.set(id, person);
      }
      updatePerson(person, run, zone);
    }

    updatePostits(tasks);
    updateCalendar(routines);
    updateHud();
  }

  function updateHud() {
    const running = state.runs.filter((r) => r.status === 'running').length;
    const open = state.tasks.filter((t) => t.status !== 'done').length;
    const legend = Object.entries(STATUS_COLORS).filter(([s]) => s !== 'skipped').map(([status, color]) => {
      const dot = el('span', { class: 'dot', 'aria-hidden': 'true' });
      dot.style.background = color;
      return el('span', {}, dot, STATUS_TEXT[status]);
    });
    hudStatus.replaceChildren(
      el('div', { text: `${running} working · ${open} open task${open === 1 ? '' : 's'} · ${state.routines.length} routine${state.routines.length === 1 ? '' : 's'}` }),
      state.hiddenZones ? el('div', { text: `${state.hiddenZones} more project(s) not shown` }) : null,
      state.tasksError ? el('div', { text: `Tasks: ${state.tasksError}` }) : null,
      el('div', { text: state.error ? `Update failed: ${state.error}` : `Updated ${state.updated ? state.updated.toLocaleTimeString() : '…'}` }),
      el('div', { class: 'legend' }, legend),
      el('div', { class: 'hint', text: 'Drag to orbit, scroll to zoom. Click people, post-its, the whiteboard, calendar, cabinet, rack or bookshelf.' }));
  }

  // ---- Polling -----------------------------------------------------------------------------
  let stopped = false;
  let pollTimer = null;
  let polling = false;
  let again = false;

  async function poll() {
    if (polling) {
      again = true;
      return;
    }
    clearTimeout(pollTimer);
    pollTimer = null;
    if (stopped || document.hidden) return;
    polling = true;
    again = false;
    try {
      const [tasks, runs, routines] = await Promise.all([
        api('GET', '/tasks?status=all').then((list) => {
          state.tasksError = null;
          return list;
        }).catch((err) => {
          if (err instanceof Unauthorized) throw err;
          state.tasksError = err.message;
          return [];
        }),
        api('GET', '/runs?limit=100'),
        api('GET', '/routines'),
      ]);
      if (stopped) return;
      Object.assign(state, { tasks, runs, routines, updated: new Date(), error: null });
      applyData();
    } catch (err) {
      if (err instanceof Unauthorized) {
        stop();
        showError(err);
        return;
      }
      state.error = err.message;
      updateHud();
    } finally {
      polling = false;
    }
    if (stopped || document.hidden) return;
    if (again) poll();
    else pollTimer = setTimeout(poll, POLL_MS);
  }

  // ---- Picking -------------------------------------------------------------------------------
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downAt = null;

  function pickAt(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    for (const hit of raycaster.intersectObjects(scene.children, true)) {
      for (let obj = hit.object; obj; obj = obj.parent) if (obj.userData.pick) return obj.userData.pick;
    }
    return null;
  }

  const onPointerDown = (event) => { downAt = [event.clientX, event.clientY]; };
  const onPointerUp = (event) => {
    if (!downAt || Math.hypot(event.clientX - downAt[0], event.clientY - downAt[1]) > 6) return;
    downAt = null;
    const pick = pickAt(event);
    if (pick) ui.open(pick.type, ...(pick.id === undefined ? [] : [pick.id]));
  };
  let hoverFrame = 0;
  const onPointerMove = (event) => {
    if (event.buttons || hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      renderer.domElement.style.cursor = pickAt(event) ? 'pointer' : 'grab';
    });
  };
  const onKey = (event) => {
    if (event.key !== 'Escape' || panel.hidden) return;
    const target = event.target;
    if (target instanceof Element && (target.closest('input, textarea, select') || target.isContentEditable)) return;
    ui.closePanel();
  };
  renderer.domElement.addEventListener('pointerdown', onPointerDown);
  renderer.domElement.addEventListener('pointerup', onPointerUp);
  renderer.domElement.addEventListener('pointermove', onPointerMove);
  document.addEventListener('keydown', onKey);
  cleanups.push(() => {
    cancelAnimationFrame(hoverFrame);
    document.removeEventListener('keydown', onKey);
  });

  // ---- Size, animation, visibility ------------------------------------------------------------
  function resize() {
    const top = root.getBoundingClientRect().top + window.scrollY;
    root.style.height = `${Math.max(360, window.innerHeight - top)}px`;
    const width = root.clientWidth;
    const height = root.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(root);
  window.addEventListener('resize', resize);
  cleanups.push(() => {
    window.removeEventListener('resize', resize);
    resizeObserver.disconnect();
  });
  resize();

  const timer = new THREE.Clock();
  let frame = 0;
  function animate() {
    frame = requestAnimationFrame(animate);
    const t = timer.getElapsedTime();
    const now = new Date();
    const minutes = now.getMinutes() + now.getSeconds() / 60;
    minutePivot.rotation.z = -(minutes / 60) * Math.PI * 2;
    hourPivot.rotation.z = -(((now.getHours() % 12) + minutes / 60) / 12) * Math.PI * 2;
    if (!reducedMotion) {
      for (const person of people.values()) {
        if (person.run?.status !== 'running') {
          person.body.position.y = 1.03;
          person.head.position.y = 1.78;
          person.indicator.scale.setScalar(1);
          continue;
        }
        const bob = Math.sin(t * 3 + person.phase) * 0.03;
        person.body.position.y = 1.03 + bob;
        person.head.position.y = 1.78 + bob * 1.4;
        person.arms[0].rotation.x = Math.sin(t * 16 + person.phase) * 0.12;
        person.arms[1].rotation.x = Math.sin(t * 16 + person.phase + Math.PI) * 0.12;
        person.indicator.scale.setScalar(1 + Math.sin(t * 4 + person.phase) * 0.18);
        if (person.desk) person.desk.screen.material.emissiveIntensity = 0.85 + Math.sin(t * 9 + person.phase) * 0.08;
      }
    }
    if (!reducedMotion) rackLights.forEach((light, i) => { light.visible = Math.sin(t * (2 + i * 0.7) + i) > -0.6; });
    controls.update();
    renderer.render(scene, camera);
  }

  function startLoop() {
    if (!frame && !stopped) {
      timer.getDelta();
      animate();
    }
  }
  function stopLoop() {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  const onVisibility = () => {
    if (document.hidden) {
      stopLoop();
      clearTimeout(pollTimer);
      pollTimer = null;
    } else {
      startLoop();
      poll();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  cleanups.push(() => {
    stopped = true;
    stopLoop();
    clearTimeout(pollTimer);
    document.removeEventListener('visibilitychange', onVisibility);
  });

  function stop() {
    release();
  }

  // If the GPU drops the context, stop and show the plain page.
  const onContextLost = (event) => {
    event.preventDefault();
    if (stopped) return;
    stop();
    ui.fallback('The 3D view lost its graphics context.');
  };
  renderer.domElement.addEventListener('webglcontextlost', onContextLost);
  // Removed first on stop (cleanups run in reverse), before forceContextLoss fires the event.
  cleanups.push(() => renderer.domElement.removeEventListener('webglcontextlost', onContextLost));

  cleanups.push(ui.onChange(() => poll()));
  drawBoardHeader({});
  updateCalendar([]);
  updateHud();
  if (!document.hidden) startLoop();
  poll();
  return stop;
}
